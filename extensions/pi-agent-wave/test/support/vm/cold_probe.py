"""Offline cold-start experiment. Never reads a previously published launcher or touches production generations."""
import base64
import json
import os
import secrets
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import monotonic

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'lib'))
from vm import transfer
from vm.prepared import clone, digest, pack


def generation(root):
    return {name: digest(root / name) for name in ('Image', 'boot', 'base.cpio')}


def check(result, marker):
    if result['status'] != 0 or result['output'].strip() != marker or result['tree']:
        raise ValueError('unexpected guest result')


def cold(base, manifest, request, marker):
    start = monotonic()
    with tempfile.TemporaryDirectory(dir=base.parent) as tmp:
        root = Path(tmp)
        for name in manifest:
            clone(base / name, root / name)
        if generation(root) != manifest:
            raise ValueError('private clone diverged from verified base')
        verified = monotonic()
        ram = root / 'ram'
        ram.mkdir()
        key = secrets.token_bytes(32)
        data = json.dumps(request).encode()
        (ram / 'wave-key').write_bytes(key)
        (ram / 'wave-fixture').write_bytes(data)
        for item in ram.iterdir():
            item.chmod(0o600)
        archive = root / 'ram.cpio'
        (root / 'base.cpio').rename(archive)
        pack(ram, archive)
        assigned = monotonic()
        result = subprocess.run([root / 'boot'], cwd=root, capture_output=True, timeout=40, check=True)
        check(transfer.decode(result.stdout, result.stderr, key, data), marker)
        stopped = monotonic()
    return dict(cloneVerify=verified-start, input=assigned-verified, bootCommandStop=stopped-assigned,
                dispose=monotonic()-stopped, total=monotonic()-start)


def main(images):
    with tempfile.TemporaryDirectory(prefix='wave-cold-') as tmp:
        base = Path(tmp) / 'generation'
        base.mkdir()
        marker = secrets.token_hex(16)
        command = ("import os,subprocess,pathlib; assert os.getuid()==65534; "
                   "pathlib.Path('/scratch/sentinel').touch(exist_ok=False); "
                   "subprocess.run(['node','-e','console.log(process.argv[1])',open('/inputs/marker').read()],check=True)")
        request = dict(kind='check', command=command, source={}, inputs={'marker': base64.b64encode(marker.encode()).decode()})
        start = monotonic()
        transfer.prepare(base, images, transfer.node_runtime(images))
        prepared = monotonic()
        ram = base / 'ram'
        # Pack before any assignment, never from a used guest's bootstrap.
        if any((ram / name).exists() for name in ('wave-key', 'wave-fixture')):
            raise ValueError('populated bootstrap')
        pack(ram, base / 'base.cpio')
        manifest = generation(base)
        packed = monotonic()
        check(transfer.boot(base, **request), marker)
        print(json.dumps(dict(preparation=prepared-start, packVerify=packed-prepared, baselineBootCommandStop=monotonic()-packed,
                              baseBytes=(base / 'base.cpio').stat().st_size)), flush=True)
        print(json.dumps(cold(base, manifest, request, marker)), flush=True)
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(cold, base, manifest, request, marker) for _ in range(2)]
            print(json.dumps([job.result() for job in jobs]), flush=True)
        if generation(base) != manifest:
            raise ValueError('shared base changed')


if __name__ == '__main__':
    main(Path(os.environ['WAVE_TEST_IMAGE_DIR']).resolve(strict=True))
