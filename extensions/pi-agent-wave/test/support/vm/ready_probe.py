"""Offline private-clone benchmark. No production boot, progress or graph changes."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hmac
import json
from pathlib import Path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic

sys.path.insert(0, str(Path(__file__).parent))
from prepared_probe import prepared, summary, transfer
from vm.allocation import directory_fd

COMMAND = '''import os, pathlib, subprocess, time
assert os.getuid() == 65534
pathlib.Path('/scratch/sentinel').touch(exist_ok=False)
pathlib.Path('/scratch/.npm').mkdir(exist_ok=False)
child = subprocess.Popen(['node', '-e', 'console.log("MARKER")'], stdout=subprocess.PIPE)
peak = 0
while True:
    info = {l.split(':')[0]: int(l.split()[1]) for l in pathlib.Path('/proc/meminfo').read_text().splitlines()}
    peak = max(peak, info['MemTotal'] - info['MemAvailable'])
    if child.poll() is not None:
        break
    time.sleep(.005)
assert child.returncode == 0
print(child.stdout.read().strip().decode(), peak)
'''


def ready_tag(key, request):
    return b'WAVE_READY:' + hmac.digest(key, b'ready\0' + request, 'sha256').hex().encode()


def instrument(ram):
    code = (transfer.HERE / 'guest.py').read_text()
    point = '    child = subprocess.Popen('
    if code.count(point) != 1:
        raise ValueError('guest spawn point changed')
    signal = '''    print('WAVE_READY:' + hmac.digest(key, b'ready\\0' + globals()['request'], 'sha256').hex(), flush=True)
'''
    (ram / 'guest.py').write_text(code.replace(point, signal + point))


def observe(root, key, request):
    expected = ready_tag(key, request)
    stamps, frames = [], []

    def drain(stream):
        for line in stream:
            if hmac.compare_digest(line.rstrip(b'\r\n'), expected):
                stamps.append(monotonic())
            elif line.startswith(b'WAVE_TREE:'):
                frames.append(line)

    with directory_fd(root) as lease, subprocess.Popen([root / 'boot'], cwd=root, pass_fds=(lease,),
            env={'PATH': '/usr/bin:/bin'}, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as boot:
        reader = Thread(target=drain, args=(boot.stderr,))
        reader.start()
        try:
            if boot.wait(timeout=40):
                raise ValueError('benchmark boot failed')
        except subprocess.TimeoutExpired:
            boot.kill()
            raise
        finally:
            reader.join(5)
        if reader.is_alive() or len(stamps) != 1:
            raise ValueError('missing or ambiguous readiness')
        return stamps[0], transfer.decode(boot.stdout.read(), b''.join(frames), key, request)


def cycle(images, pin, queued):
    start = monotonic()
    with prepared.allocate(images / 'generations', pin) as root:
        verified = monotonic()
        ram = root / 'ram'
        # Keep instrumentation outside the strictly allowlisted allocation layout.
        with TemporaryDirectory() as tmp:
            instrument(Path(tmp))
            prepared.pack(Path(tmp), root / 'ram.cpio')
        key = secrets.token_bytes(32)
        marker = secrets.token_hex(16)
        request = json.dumps(dict(kind='check', command=COMMAND.replace('MARKER', marker), source={}, inputs={})).encode()
        for name, value in (('wave-key', key), ('wave-fixture', request)):
            with (ram / name).open('xb') as stream:
                (ram / name).chmod(0o600)
                stream.write(value)
        prepared.pack(ram, root / 'ram.cpio')
        packed = monotonic()
        ready, result = observe(root, key, request)
        stopped = monotonic()
        output = result['output'].split()
        if result['status'] != 0 or result['tree'] or len(output) != 2 or output[0] != marker:
            raise ValueError('guest benchmark mismatch')
    if root.exists():
        raise ValueError('benchmark allocation was not reclaimed')
    return dict(readySeconds=ready-queued, totalSeconds=monotonic()-queued, sampledGuestUsedKiB=int(output[1]),
                queue=start-queued, cloneVerify=verified-start, bootstrap=packed-verified, boot=ready-packed,
                commandAndStop=stopped-ready, dispose=monotonic()-stopped)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('images', type=Path)
    parser.add_argument('pin')
    parser.add_argument('--runs', type=int, choices=range(1, 51), default=3)
    parser.add_argument('--width', type=int, choices=range(1, 5), default=1)
    args = parser.parse_args()
    images = args.images.resolve(strict=True)
    samples = []
    with ThreadPoolExecutor(max_workers=args.width) as pool:
        for _ in range(args.runs):
            jobs = [pool.submit(cycle, images, args.pin, monotonic()) for _ in range(args.width)]
            samples.extend(job.result() for job in jobs)
    print(json.dumps(dict(samples=samples, summary=summary(samples))))
