"""Diskless guest init only. The child never inherits a serial or supervisor descriptor."""
import base64
import codecs
import errno
import hmac
import json
import os
import signal
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path('/workspace')
STAMP = 1700000000


TREE_LIMIT = 20 * 1024 * 1024
FILE_LIMIT = 4 * 1024 * 1024
ERROR_DOMAIN = b'\0WAVE_ERROR:v1\0'
ERROR_LIMIT = 2048
EXCEPTIONS = (ValueError, TypeError, KeyError, subprocess.TimeoutExpired, OSError, subprocess.SubprocessError)
REASONS = {
    'setup': ('setup.failed',),
    'spawn': ('spawn.argument-too-long', 'spawn.failed'),
    'wait': ('wait.timeout', 'wait.failed'),
    'cleanup': ('cleanup.failed',),
    'inventory': ('inventory.metadata', 'inventory.entry-count', 'inventory.path-length',
                  'inventory.file-size', 'inventory.tree-size', 'inventory.file-type',
                  'inventory.link-count', 'inventory.failed'),
    'verify': ('verify.failed',),
    'encode': ('encode.failed',),
}
COUNTERS = ('elapsedMs', 'programBytes', 'timeoutMs', 'entriesVisited', 'observedBytes', 'limitBytes')


def valid_guest_detail(detail):
    if type(detail) is not dict or detail.keys() != {'kind', 'phase', 'reason', 'exception', *COUNTERS}:
        return False
    kind, phase, reason, exception = (detail[k] for k in ('kind', 'phase', 'reason', 'exception'))
    if (kind not in ('execute', 'check', 'verify') or not isinstance(phase, str)
            or reason not in REASONS.get(phase, ())
            or exception not in ('other', *(cls.__name__ for cls in EXCEPTIONS))):
        return False
    if phase != 'encode' and (phase == 'verify') != (kind == 'verify'):
        return False
    if reason == 'spawn.argument-too-long' and exception != 'OSError':
        return False
    if reason == 'wait.timeout' and exception != 'TimeoutExpired':
        return False
    overflow = reason in ('inventory.file-size', 'inventory.tree-size')
    present = (True, kind != 'verify', reason == 'wait.timeout', phase == 'inventory', overflow, overflow)
    for key, required in zip(COUNTERS, present):
        value = detail[key]
        if required:
            if type(value) is not int or not 0 <= value <= 9007199254740991:
                return False
        elif value is not None:
            return False
    return not overflow or detail['observedBytes'] > detail['limitBytes']


def program_bytes(request):
    return None if request['kind'] == 'verify' else len(request['command'].encode('utf-8'))


class Tracker:
    def __init__(self, request):
        self.start = time.monotonic_ns()
        self.request = request
        self.phase = 'setup'
        self.reason = None
        self.entries = 0
        self.timeout = self.observed = self.limit = None
        self.first = None

    def failure(self, error):
        if self.first is None:
            exception = next((cls.__name__ for cls in EXCEPTIONS if isinstance(error, cls)), 'other')
            self.first = dict(kind=self.request['kind'], phase=self.phase, reason=self.reason or self.phase + '.failed',
                              exception=exception, elapsedMs=(time.monotonic_ns() - self.start) // 1000000,
                              programBytes=program_bytes(self.request), timeoutMs=self.timeout,
                              entriesVisited=self.entries if self.phase == 'inventory' else None,
                              observedBytes=self.observed, limitBytes=self.limit)
        return self.first

    def reject(self, reason, message='unsupported file', observed=None, limit=None):
        self.reason = 'inventory.' + reason
        self.observed, self.limit = observed, limit
        raise ValueError(message)


def error_frame(key, request, track, error):
    try:
        detail = track.failure(error)
        if valid_guest_detail(detail):
            body = json.dumps({'version': 1, 'guest': detail}, separators=(',', ':')).encode('ascii')
            if len(body) <= ERROR_LIMIT:
                tag = hmac.digest(key, request + ERROR_DOMAIN + body, 'sha256').hex()
                return 'WAVE_ERROR:v1:' + tag + ':' + body.decode('ascii')
    except Exception:
        pass  # Diagnostics must not prevent coarse rejection or shutdown.
    return 'WAVE_ERROR:other'


def checked_metadata(path, track):
    info = path.lstat()
    mode = 0o755 if stat.S_ISDIR(info.st_mode) else 0o644
    if (info.st_uid != 65534 or info.st_gid != 65534 or stat.S_IMODE(info.st_mode) != mode
            or os.listxattr(path, follow_symlinks=False)):
        track.reject('metadata', 'unexpected workspace metadata')
    return info


def inventory(folder, tree, remaining, track):
    track.phase = 'inventory'
    track.entries = len(tree)
    checked_metadata(folder, track)
    for path in folder.iterdir():
        track.entries += 1
        info = checked_metadata(path, track)
        name = path.relative_to(ROOT).as_posix()
        if len(tree) >= 8192:
            track.reject('entry-count', 'oversize tree')
        if len(name) > 256:
            track.reject('path-length', 'oversize tree')
        if stat.S_ISDIR(info.st_mode):
            tree[name] = None
            remaining = inventory(path, tree, remaining, track)
            continue
        if not stat.S_ISREG(info.st_mode):
            track.reject('file-type')
        if info.st_nlink != 1:
            track.reject('link-count')
        if info.st_size > FILE_LIMIT:
            track.reject('file-size', observed=info.st_size, limit=FILE_LIMIT)
        if info.st_size > remaining:
            track.reject('tree-size', observed=TREE_LIMIT - remaining + info.st_size, limit=TREE_LIMIT)
        remaining -= info.st_size
        tree[name] = base64.b64encode(path.read_bytes()).decode('ascii')
    return remaining


def drain(stream, output, limit):
    with stream:
        while chunk := stream.read(8192):
            output.extend(chunk[:limit - len(output)])


STREAM_HALF = 32 * 1024


def capture_stream(stream, streams, name):
    head, tail = bytearray(), bytearray()
    total = 0
    decoder = codecs.getincrementaldecoder('utf-8')()
    binary = False
    with stream:
        while chunk := stream.read(8192):
            total += len(chunk)
            if not binary:
                try:
                    binary = b'\0' in chunk
                    decoder.decode(chunk)
                except UnicodeDecodeError:
                    binary = True
            take = min(STREAM_HALF - len(head), len(chunk))
            head.extend(chunk[:take])
            tail.extend(chunk[take:])
            del tail[:-STREAM_HALF]
    # A pending prefix at EOF is malformed, not a retention boundary.
    binary = binary or bool(decoder.getstate()[0])
    if not binary:
        _, end = codecs.utf_8_decode(head, 'strict', False)
        if total == len(head) + len(tail) and total - end <= STREAM_HALF:
            tail[:0] = head[end:]
        del head[end:]
        while tail and tail[0] & 0xc0 == 0x80:
            del tail[0]
    streams[name] = dict(head=base64.b64encode(head).decode('ascii'),
                         tail=base64.b64encode(tail).decode('ascii'),
                         omitted=total - len(head) - len(tail), binary=binary)


def install_wheels(inputs, destination):
    import zipfile
    remaining = 8 * 1024 * 1024
    count = 0
    destination.mkdir()
    for wheel in sorted(inputs.glob('*.whl')):
        if not wheel.name.endswith('-py3-none-any.whl'):
            raise ValueError('unsupported wheel')
        with zipfile.ZipFile(wheel) as archive:
            metadata = []
            for entry in archive.infolist():
                count += 1
                name = entry.filename
                parts = name.rstrip('/').split('/')
                if (count > 1024 or len(name) > 240 or entry.file_size > remaining
                        or any(part in ('', '.', '..') for part in parts) or '\\' in name
                        or stat.S_ISLNK(entry.external_attr >> 16) or parts[0].endswith('.data')
                        or name.lower().endswith(('.pth', '.so', '.pyd', '.pyc', '.dll', '.dylib'))
                        or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                    raise ValueError('unsupported wheel member')
                if entry.is_dir():
                    continue
                target = destination.joinpath(*parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                data = archive.read(entry)
                remaining -= len(data)
                if name.endswith('.dist-info/WHEEL'):
                    metadata.append(data.decode().splitlines())
                with target.open('xb') as out:
                    out.write(data)
            if len(metadata) != 1 or not {'Root-Is-Purelib: true', 'Tag: py3-none-any'} <= set(metadata[0]):
                raise ValueError('missing pure wheel metadata')


def setup(request):
    os.umask(0o022)
    ROOT.mkdir()
    inputs = Path('/inputs')
    inputs.mkdir()
    for name, encoded in request.get('inputs', {}).items():
        if not name or Path(name).name != name or name in ('.', '..'):
            raise ValueError('invalid input')
        target = inputs / name
        target.write_bytes(base64.b64decode(encoded, validate=True))
        target.chmod(0o444)
    install_wheels(inputs, Path('/dependencies'))
    Path('/scratch').mkdir()
    os.chown('/scratch', 65534, 65534)
    for name, text in request['source'].items():
        path = ROOT / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(base64.b64decode(text[1:], validate=True) if text.startswith('\0') else text.encode())
        os.utime(path, (STAMP, STAMP))
    for path in [ROOT, *ROOT.rglob('*')]:
        os.chown(path, 65534, 65534)
    online = request.get('network') is True
    if online:
        time.clock_settime(time.CLOCK_REALTIME, request['bootTime'])
        subprocess.run(['/bin/busybox', 'ifconfig', 'eth0', 'up'], check=True, timeout=3)
        subprocess.run(['/bin/busybox', 'udhcpc', '-i', 'eth0', '-n', '-q', '-s', '/dhcp'], check=True, timeout=12)
        if not Path('/etc/resolv.conf').is_file():
            raise ValueError('network initialization failed')
        if request.get('resolver'):
            from ipaddress import IPv4Address
            Path('/etc/resolv.conf').write_text(f"nameserver {IPv4Address(request['resolver'])}\n")


def cleanup_children():
    # Only PID 1 inside the diskless guest reaches this point.
    while True:
        children = Path('/proc/1/task/1/children').read_text().split()
        if not children:
            break
        for pid in children:
            os.kill(int(pid), signal.SIGKILL)
            os.waitpid(int(pid), 0)


def execute(request, track, cleanup):
    setup(request)
    checking = request['kind'] == 'check'
    separate = checking and bool(request.get('readableInputs'))
    debugging = not checking and request.get('diagnostics') is True
    capture = subprocess.PIPE if checking or debugging else subprocess.DEVNULL
    track.phase = 'spawn'
    try:
        child = subprocess.Popen([sys.executable, '-B', '-S', '-c', request['command']], cwd=ROOT,
                                 env={'HOME': '/scratch', 'PATH': '/usr/bin:/bin:/opt/wave/bin', 'PYTHONPATH': '/dependencies:/pip.whl',
                                      'SSL_CERT_FILE': '/etc/ssl/certs/ca-certificates.crt', 'PYTHONDONTWRITEBYTECODE': '1'}, user=65534, group=65534, extra_groups=[],
                                 stdin=subprocess.DEVNULL, stdout=capture, stderr=subprocess.PIPE if separate else subprocess.STDOUT,
                                 start_new_session=True, close_fds=True)
    except OSError as error:
        if error.errno == errno.E2BIG:
            track.reason = 'spawn.argument-too-long'
        raise
    output = bytearray()
    readers = []
    if separate:
        streams = {}
        for name in ('stdout', 'stderr'):
            readers.append(threading.Thread(target=capture_stream, args=(getattr(child, name), streams, name), daemon=True))
    elif checking or debugging:
        readers.append(threading.Thread(target=drain, args=(child.stdout, output, 4096 if checking else 65537), daemon=True))
    for reader in readers:
        reader.start()
    budget = 120 if request.get('network') is True else 20
    track.phase = 'wait'
    try:
        status = child.wait(timeout=budget)
    except EXCEPTIONS as error:
        if isinstance(error, subprocess.TimeoutExpired):
            track.reason = 'wait.timeout'
            track.timeout = budget * 1000
        try:
            track.failure(error)
        except Exception:
            track.first = {}  # Never substitute a later cleanup failure for a lost snapshot.
        raise
    finally:
        track.phase = 'cleanup'
        cleanup()
    if status and not (checking or debugging):
        track.phase = 'wait'
        raise ValueError('child failed')
    tree = {}
    for reader in readers:
        reader.join()
    if separate:
        for name in ('stdout', 'stderr'):
            if not streams[name]['binary']:
                output.extend(base64.b64decode(streams[name]['head'])[:4096 - len(output)])
    try:
        inventory(ROOT, tree, TREE_LIMIT, track)
    except (ValueError, OSError):
        if not debugging or not status:
            raise
        track.reason = track.limit = track.observed = None
        tree = {}
    if debugging:
        return [status, output.decode(errors='replace'), tree]
    if checking:
        if separate:
            return {'tree': tree, 'status': status, 'output': output.decode(errors='ignore'), 'streams': streams}
        return {'tree': tree, 'status': status, 'output': output.decode(errors='replace')}
    return tree


NODE_PARSE = '''
const dialect = process.argv[1];
let text = require('node:fs').readFileSync(0, 'utf8');
const vm = require('node:vm');
try {
    if (dialect.endsWith('-typescript')) {
        text = require('node:module').stripTypeScriptTypes(text, {mode: 'transform'});
    }
    if (dialect.startsWith('module')) new vm.SourceTextModule(text);
    else vm.compileFunction(text);
} catch (error) {
    process.exit(error instanceof SyntaxError || error.code === 'ERR_INVALID_TYPESCRIPT_SYNTAX' ? 42 : 43);
}
'''


def check_file(dialect, text):
    if dialect == 'python312':
        status, line, column = validate_source(text)
        return ['invalid' if status == 'syntax' else status, line, column]
    if dialect == 'ash':
        argv = ['/busybox', 'sh', '-n', '-s']
    elif dialect in ('module', 'commonjs', 'module-typescript', 'commonjs-typescript'):
        argv = ['/usr/bin/node', '--experimental-vm-modules', '-e', NODE_PARSE, dialect]
    else:
        return ['unavailable', 0, 0]
    result = subprocess.run(argv, input=text.encode(), env={}, cwd='/', timeout=4,
                            user=65534, group=65534, extra_groups=[], stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE)
    if not result.returncode:
        return ['valid', 0, 0]
    if ((dialect == 'ash' and result.returncode == 2 and b'syntax error' in result.stderr)
            or (dialect != 'ash' and result.returncode == 42)):
        return ['invalid', 0, 0]
    return ['unavailable', 0, 0]


def validate_source(text):
    # This boot has no workspace, inputs or command. Never evaluate the code object.
    if sys.version_info[:2] != (3, 12) or sys.implementation.name != 'cpython':
        raise ValueError('incompatible compiler')
    try:
        compile(text, '<submission>', 'exec', dont_inherit=True)
    except SyntaxError as error:
        if 'too many nested parentheses' in error.msg:
            raise ValueError('compiler capacity') from None
        return ['syntax', max(0, error.lineno or 0), max(0, error.offset or 0)]
    return ['valid', 0, 0]


def verify(request):
    sys.path.insert(0, '/')
    from bytecode_proof import reproduce
    name = request['name']
    return reproduce(name, '/workspace/' + name, STAMP, request['source'].encode(),
                     request['cache'], base64.b64decode(request['payload'], validate=True))


if __name__ == '__main__':
    if os.getpid() != 1 or not Path('/wave-fixture').is_file():
        raise SystemExit('guest PID 1 only')
    track = None
    try:
        # The kernel can leave the initramfs root world-writable.
        os.chown('/', 0, 0)
        os.chmod('/', 0o755)
        secret = Path('/wave-key')
        key = secret.read_bytes()
        secret.unlink()
        if len(key) != 32:
            raise ValueError('invalid boot key')
        request = Path('/wave-fixture').read_bytes()
        data = json.loads(request)
        track = Tracker(data)
        if data['kind'] == 'validate':
            result = validate_source(data['text'])
        elif data['kind'] == 'sourceChecks':
            result = [check_file(dialect, text) for dialect, text in data['files']]
        elif data['kind'] == 'verify':
            track.phase = 'verify'
            result = verify(data)
        else:
            result = execute(data, track, cleanup_children)
        track.phase = 'encode'
        frame = json.dumps(result, separators=(',', ':'))
        if len(frame) <= 32 * 1024 * 1024:
            tag = hmac.digest(key, request + b'\0' + frame.encode(), 'sha256').hex()
            print('WAVE_TREE:' + tag + ':' + frame, flush=True)
    except EXCEPTIONS as error:
        marker = error_frame(key, request, track, error) if track else 'WAVE_ERROR:' + type(error).__name__
        print(marker, flush=True)
    finally:
        Path('/proc/sysrq-trigger').write_text('o')
        signal.pause()
