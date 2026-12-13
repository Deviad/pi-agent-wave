"""Synthetic VM init only. The child never inherits a serial or supervisor descriptor."""
import base64
import hmac
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys

ROOT = Path('/workspace')
STAMP = 1700000000


def checked_metadata(path):
    info = path.lstat()
    mode = 0o755 if stat.S_ISDIR(info.st_mode) else 0o644
    if (info.st_uid != 65534 or info.st_gid != 65534 or stat.S_IMODE(info.st_mode) != mode
            or os.listxattr(path, follow_symlinks=False)):
        raise ValueError('unexpected workspace metadata')
    return info


def inventory(folder, tree):
    checked_metadata(folder)
    for path in folder.iterdir():
        info = checked_metadata(path)
        name = path.relative_to(ROOT).as_posix()
        if len(tree) >= 128 or len(name) > 256:
            raise ValueError('oversize tree')
        if stat.S_ISDIR(info.st_mode):
            tree[name] = None
            inventory(path, tree)
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 32768:
            tree[name] = base64.b64encode(path.read_bytes()).decode('ascii')
        else:
            raise ValueError('unsupported file')
    return tree


def execute(request):
    os.umask(0o022)
    ROOT.mkdir()
    Path('/scratch').mkdir()
    os.chown('/scratch', 65534, 65534)
    for name, text in request['source'].items():
        path = ROOT / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode())
        os.utime(path, (STAMP, STAMP))
    for path in [ROOT, *ROOT.rglob('*')]:
        os.chown(path, 65534, 65534)
    child = subprocess.Popen([sys.executable, '-S', '-c', request['command']], cwd=ROOT,
                             env={'HOME': '/workspace'}, user=65534, group=65534, extra_groups=[],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, close_fds=True)
    try:
        status = child.wait(timeout=20)
    finally:
        # Only PID 1 inside the diskless test guest reaches this point.
        while True:
            children = Path('/proc/1/task/1/children').read_text().split()
            if not children:
                break
            for pid in children:
                os.kill(int(pid), signal.SIGKILL)
                os.waitpid(int(pid), 0)
    if status:
        diagnostic = Path('/scratch/diagnostic')
        if diagnostic.is_file() and not diagnostic.is_symlink():
            with diagnostic.open('rb') as stream:
                print('WAVE_DIAGNOSTIC:' + base64.b64encode(stream.read(800)).decode(), flush=True)
        raise ValueError('child failed')
    return inventory(ROOT, {})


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
        secret = Path('/wave-key')
        key = secret.read_bytes()
        secret.unlink()
        if len(key) != 32:
            raise ValueError('invalid boot key')
        request = Path('/wave-fixture').read_bytes()
        data = json.loads(request)
        result = verify(data) if data['kind'] == 'verify' else execute(data)
        frame = json.dumps(result, separators=(',', ':'))
        if len(frame) <= 65536:
            tag = hmac.digest(key, request + b'\0' + frame.encode(), 'sha256').hex()
            print('WAVE_TREE:' + tag + ':' + frame, flush=True)
    except Exception as error:
        print('WAVE_ERROR:' + type(error).__name__, flush=True)
    finally:
        Path('/proc/sysrq-trigger').write_text('o')
        signal.pause()
