"""Offline synthetic rehearsal, not a dispatch backend. No host paths from guest output."""
import base64
from contextlib import contextmanager
import hashlib
import hmac
import json
import secrets
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / 'scripts'))
from stopped_tree import POLICY, derive_delta, valid
KERNEL = 'ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f'
ROOTFS = 'b68ef0444ca56ce4f00ae7e8ccfb0c553ffbc92e4a1b14ed7dd8aa18c6d68652'
INIT = b'''#!/busybox sh
set -eu
[ "$$" = 1 ] && [ ! -e /proc/sysrq-trigger ] || exit 1
/busybox mount -t devtmpfs devtmpfs /dev
/busybox mount -t proc proc /proc
exec </dev/hvc0 >/dev/hvc0 2>&1
/busybox chmod 600 /dev/hvc0 /dev/console
/busybox chmod 1777 /tmp
exec /usr/bin/python3.12 -I -S -B /guest.py
'''


def checked(path, expected):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError('image digest mismatch')
    return data


def include_worker(ram, runtime):
    import shutil
    node = checked(runtime / 'node', '0f8949d1028f6d61506b2d5bc57e7e6fe893d7b1997509b7847294fc9c616584')
    (ram / 'usr/bin/node').write_bytes(node)
    (ram / 'usr/bin/node').chmod(0o755)
    modules = shutil.copytree(runtime / 'runtime/node_modules', ram / 'node_modules', symlinks=True)
    rows = [(str(p.relative_to(modules)), 'link:' + str(p.readlink()) if p.is_symlink()
             else hashlib.sha256(p.read_bytes()).hexdigest())
            for p in sorted(modules.rglob('*')) if p.is_symlink() or p.is_file()]
    if hashlib.sha256(json.dumps(rows).encode()).hexdigest() != '8536da1ac93d0bccb48f31132d3ea681ab2567141de0c6d2812339b0bb95bf85':
        raise ValueError('unexpected Linux worker dependencies')
    (ram / 'acpx').write_text('#!/busybox sh\nexec /usr/bin/node /node_modules/acpx/dist/cli.js "$@"\n')
    (ram / 'acpx').chmod(0o755)
    for name in ['worker.py', 'responder.mjs']:
        shutil.copyfile(HERE / name, ram / name)
    package = HERE.parents[2]
    for name in ['scripts/acpx-worker.ts', 'package.json', *[f'lib/{n}.ts' for n in (
            'acpx-types', 'acpx-select', 'acpx-permissions', 'acpx-events', 'acpx-render',
            'runtime-results', 'runtime-process', 'runtime-output', 'runtime-capture', 'worker-transport')]]:
        target = ram / 'wave' / name
        target.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(package / name, target)


def prepare(root, images, runtime):
    import io
    (root / 'Image').write_bytes(checked(images / 'Image', KERNEL))
    archive = checked(images / 'noble-server-cloudimg-arm64-root.tar.xz', ROOTFS)
    ram = root / 'ram'
    ram.mkdir()
    for folder in ('dev', 'proc', 'tmp'):
        (ram / folder).mkdir()
    libs = ['ld-linux-aarch64.so.1', 'libc.so.6', 'libm.so.6', 'libexpat.so.1.9.1', 'libz.so.1.3', 'libcrypto.so.3']
    if runtime:
        libs.extend(['libdl.so.2', 'libpthread.so.0', 'libgcc_s.so.1', 'libstdc++.so.6.0.33'])
    names = {'usr/lib/aarch64-linux-gnu/' + lib: 'lib/' + lib for lib in libs}
    names.update({'usr/bin/python3.12': 'usr/bin/python3.12', 'usr/lib/initramfs-tools/bin/busybox': 'busybox'})
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r|xz') as bundle:
        for entry in bundle:
            if not entry.isfile() or '..' in PurePosixPath(entry.name).parts:
                continue
            name = names.get(entry.name)
            if entry.name.startswith('usr/lib/python3.12/') and entry.name.endswith(('.py', '.so')):
                name = entry.name
            if name:
                dest = ram / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(bundle.extractfile(entry).read())
                dest.chmod(0o755)
    for lib, target in [('libexpat.so.1', 'libexpat.so.1.9.1'), ('libz.so.1', 'libz.so.1.3')]:
        (ram / 'lib' / lib).symlink_to(target)
    if runtime:
        (ram / 'lib/libstdc++.so.6').symlink_to('libstdc++.so.6.0.33')
        include_worker(ram, runtime)
    (ram / 'guest.py').write_bytes((HERE / 'guest.py').read_bytes())
    (ram / 'bytecode_proof.py').write_bytes((HERE.parents[2] / 'scripts/bytecode_proof.py').read_bytes())
    (ram / 'init').write_bytes(INIT)
    (ram / 'init').chmod(0o755)
    subprocess.run(['swiftc', '-module-cache-path', root / 'modules', '-target', 'arm64-apple-macosx13.0',
                    HERE / 'OfflineLinux.swift', HERE / 'boot/main.swift', '-o', root / 'boot'], check=True)
    subprocess.run(['codesign', '-f', '-s', '-', '--entitlements', HERE / 'validation.plist', root / 'boot'], check=True)


def decode(stopped, stream, key, request):
    frames = [line[10:] for line in stream.splitlines() if line.startswith(b'WAVE_TREE:')]
    if stopped != b'VZ_STOPPED true\n' or len(frames) != 1 or len(frames[0]) > 65536 + 65:
        raise ValueError('missing shutdown or complete unique frame')
    tag, separator, body = frames[0].partition(b':')
    expected = hmac.digest(key, request + b'\0' + body, 'sha256').hex().encode()
    if not separator or not hmac.compare_digest(tag, expected):
        raise ValueError('unauthenticated guest frame')
    return json.loads(body)


def boot(root, **request):
    key = secrets.token_bytes(32)
    secret = root / 'ram/wave-key'
    with secret.open('xb') as fd:
        secret.chmod(0o600)
        fd.write(key)
    try:
        return launch(root, key, request)
    finally:
        secret.unlink()
        (root / 'ram.cpio').unlink(missing_ok=True)


def launch(root, key, request):
    ram = root / 'ram'
    encoded = json.dumps(request).encode()
    if len(encoded) > 65536:
        raise ValueError('oversize fixture')
    (ram / 'wave-fixture').write_bytes(encoded)
    paths = b''.join(str(p.relative_to(ram)).encode() + b'\0' for p in sorted(ram.rglob('*')))
    with (root / 'ram.cpio').open('wb') as out:
        subprocess.run(['cpio', '-0', '-o', '-H', 'newc', '-R', '0:0'], input=paths, cwd=ram, stdout=out, check=True)
    result = subprocess.run([root / 'boot'], cwd=root, capture_output=True, timeout=40, check=True)
    for line in result.stderr.splitlines():
        if line.startswith(b'WAVE_DIAGNOSTIC:'):
            raise ValueError(repr(base64.b64decode(line.split(b':', 1)[1])))
    return decode(result.stdout, result.stderr, key, encoded)


def audit(root, source, command, journal=None, owned=('screen.py',)):
    from replay import recover
    if not all(valid(name) for name in source):
        raise ValueError('unsafe source path')
    request = dict(kind='execute', source=source, command=command, owned=owned, policy=POLICY)
    if journal is None:
        return derive(root, source, boot(root, **request), owned)
    return recover(journal, request, lambda: boot(root, **request), lambda tree: derive(root, source, tree, owned))


def derive(root, source, tree, owned=('screen.py',)):
    def verify(name, text, path, payload):
        return boot(root, kind='verify', name=name, source=text, cache=path, payload=payload)
    return derive_delta(source, owned, tree, verify)


@contextmanager
def rehearsal(images, runtime=None):
    with tempfile.TemporaryDirectory(prefix='wave-offline-') as tmp:
        root = Path(tmp)
        prepare(root, images, runtime)
        yield lambda source, command, journal=None, **options: audit(root, source, command, journal, **options)
