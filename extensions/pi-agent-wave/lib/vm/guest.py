"""Diskless guest init only. The child never inherits a serial or supervisor descriptor."""
import base64
import hmac
import json
import os
import signal
import stat
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path('/workspace')
STAMP = 1700000000


def checked_metadata(path):
    info = path.lstat()
    mode = 0o755 if stat.S_ISDIR(info.st_mode) else 0o644
    if (info.st_uid != 65534 or info.st_gid != 65534 or stat.S_IMODE(info.st_mode) != mode
            or os.listxattr(path, follow_symlinks=False)):
        raise ValueError('unexpected workspace metadata')
    return info


def inventory(folder, tree, remaining):
    checked_metadata(folder)
    for path in folder.iterdir():
        info = checked_metadata(path)
        name = path.relative_to(ROOT).as_posix()
        if len(tree) >= 8192 or len(name) > 256:
            raise ValueError('oversize tree')
        if stat.S_ISDIR(info.st_mode):
            tree[name] = None
            remaining = inventory(path, tree, remaining)
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= min(remaining, 4 * 1024 * 1024):
            remaining -= info.st_size
            tree[name] = base64.b64encode(path.read_bytes()).decode('ascii')
        else:
            raise ValueError('unsupported file')
    return remaining


def drain(stream, output, limit):
    with stream:
        while chunk := stream.read(8192):
            output.extend(chunk[:limit - len(output)])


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


def execute(request):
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
        import time
        time.clock_settime(time.CLOCK_REALTIME, request['bootTime'])
        subprocess.run(['/bin/busybox', 'ifconfig', 'eth0', 'up'], check=True, timeout=3)
        subprocess.run(['/bin/busybox', 'udhcpc', '-i', 'eth0', '-n', '-q', '-s', '/dhcp'], check=True, timeout=12)
        if not Path('/etc/resolv.conf').is_file():
            raise ValueError('network initialization failed')
        if request.get('resolver'):
            from ipaddress import IPv4Address
            Path('/etc/resolv.conf').write_text(f"nameserver {IPv4Address(request['resolver'])}\n")
    checking = request['kind'] == 'check'
    debugging = not checking and request.get('diagnostics') is True
    capture = subprocess.PIPE if checking or debugging else subprocess.DEVNULL
    child = subprocess.Popen([sys.executable, '-B', '-S', '-c', request['command']], cwd=ROOT,
                             env={'HOME': '/scratch', 'PATH': '/usr/bin:/bin:/opt/wave/bin', 'PYTHONPATH': '/dependencies:/pip.whl',
                                  'SSL_CERT_FILE': '/etc/ssl/certs/ca-certificates.crt', 'PYTHONDONTWRITEBYTECODE': '1'}, user=65534, group=65534, extra_groups=[],
                             stdin=subprocess.DEVNULL, stdout=capture, stderr=subprocess.STDOUT,
                             start_new_session=True, close_fds=True)
    output = bytearray()
    if checking or debugging:
        reader = threading.Thread(target=drain, args=(child.stdout, output, 4096 if checking else 65537), daemon=True)
        reader.start()
    try:
        status = child.wait(timeout=120 if online else 20)
    finally:
        # Only PID 1 inside the diskless guest reaches this point.
        while True:
            children = Path('/proc/1/task/1/children').read_text().split()
            if not children:
                break
            for pid in children:
                os.kill(int(pid), signal.SIGKILL)
                os.waitpid(int(pid), 0)
    if status and not (checking or debugging):
        raise ValueError('child failed')
    tree = {}
    if checking or debugging:
        reader.join()
    try:
        inventory(ROOT, tree, 20 * 1024 * 1024)
    except (ValueError, OSError):
        if not debugging or not status:
            raise
        tree = {}
    if debugging:
        return [status, output.decode(errors='replace'), tree]
    if checking:
        return {'tree': tree, 'status': status, 'output': output.decode(errors='replace')}
    return tree


def verify(request):
    sys.path.insert(0, '/')
    from bytecode_proof import reproduce
    name = request['name']
    return reproduce(name, '/workspace/' + name, STAMP, request['source'].encode(),
                     request['cache'], base64.b64decode(request['payload'], validate=True))


if __name__ == '__main__':
    if os.getpid() != 1 or not Path('/wave-fixture').is_file():
        raise SystemExit('guest PID 1 only')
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
        result = verify(data) if data['kind'] == 'verify' else execute(data)
        frame = json.dumps(result, separators=(',', ':'))
        if len(frame) <= 32 * 1024 * 1024:
            tag = hmac.digest(key, request + b'\0' + frame.encode(), 'sha256').hex()
            print('WAVE_TREE:' + tag + ':' + frame, flush=True)
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as error:
        print('WAVE_ERROR:' + type(error).__name__, flush=True)
    finally:
        Path('/proc/sysrq-trigger').write_text('o')
        signal.pause()
