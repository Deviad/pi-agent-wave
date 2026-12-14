"""Diskless Linux transport. No host paths from guest output."""
import base64
import hashlib
import hmac
import json
import secrets
import subprocess
import sys
import tarfile
import tempfile
from contextlib import contextmanager, nullcontext
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'scripts'))
from stopped_tree import POLICY, derive_delta, valid

KERNEL = 'ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f'
ROOTFS = 'b68ef0444ca56ce4f00ae7e8ccfb0c553ffbc92e4a1b14ed7dd8aa18c6d68652'
NODE = '0f8949d1028f6d61506b2d5bc57e7e6fe893d7b1997509b7847294fc9c616584'


def node_runtime(images):
    def install(ram):
        target = ram / 'usr/bin/node'
        target.write_bytes(checked(images / 'node', NODE))
        target.chmod(0o755)
    return install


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


PIP = '8128bd946c871c9e7bc3855b370ca17fb1c0155242a9800e38ea634a063046eb'
NODE_ARCHIVE = '6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2'


def package_tools(ram, images):
    import io
    wheel = images / 'pip.whl'
    if wheel.exists():
        (ram / 'pip.whl').write_bytes(checked(wheel, PIP))
        (ram / 'pip.whl').chmod(0o644)
    archive = images / 'node-v24.21.0-linux-arm64.tar.xz'
    if archive.exists() and (ram / 'usr/bin/node').exists():
        prefix = 'node-v24.21.0-linux-arm64/lib/node_modules/npm/'
        with tarfile.open(fileobj=io.BytesIO(checked(archive, NODE_ARCHIVE)), mode='r|xz') as bundle:
            for entry in bundle:
                if entry.isfile() and entry.name.startswith(prefix):
                    name = PurePosixPath(entry.name.removeprefix(prefix))
                    if name.is_absolute() or '..' in name.parts:
                        raise ValueError('invalid npm path')
                    dest = ram / 'npm' / name
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(bundle.extractfile(entry).read())
                    dest.chmod(0o644)
    (ram / 'bin/sh').symlink_to('/busybox')
    (ram / 'usr/bin/python3').symlink_to('python3.12')
    (ram / 'dhcp').write_text('''#!/busybox sh
set -eu
[ "$1" = bound ] || exit 0
/bin/busybox ifconfig "$interface" "$ip" netmask "$subnet" up
/bin/busybox route add default gw "${router%% *}"
printf 'nameserver %s\\n' "${dns%% *}" > /etc/resolv.conf
''')
    (ram / 'dhcp').chmod(0o755)


def prepare(root, images, runtime=None):
    import io
    (root / 'Image').write_bytes(checked(images / 'Image', KERNEL))
    archive = checked(images / 'noble-server-cloudimg-arm64-root.tar.xz', ROOTFS)
    ram = root / 'ram'
    ram.mkdir()
    for folder in ('dev', 'proc', 'tmp'):
        (ram / folder).mkdir()
    libs = ['ld-linux-aarch64.so.1', 'libc.so.6', 'libm.so.6', 'libexpat.so.1.9.1', 'libz.so.1.3', 'libcrypto.so.3', 'libssl.so.3', 'libzstd.so.1.5.5', 'libbz2.so.1.0.4', 'liblzma.so.5.4.5']
    if runtime:
        libs.extend(['libdl.so.2', 'libpthread.so.0', 'libgcc_s.so.1', 'libstdc++.so.6.0.33'])
    names = {'usr/lib/aarch64-linux-gnu/' + lib: 'lib/' + lib for lib in libs}
    names.update({'usr/bin/busybox': 'bin/busybox', 'etc/ssl/certs/ca-certificates.crt': 'etc/ssl/certs/ca-certificates.crt'})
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
        runtime(ram)
    for link, lib in [('libbz2.so.1.0', 'libbz2.so.1.0.4'), ('liblzma.so.5', 'liblzma.so.5.4.5'), ('libzstd.so.1', 'libzstd.so.1.5.5')]:
        (ram / 'lib' / link).symlink_to(lib)
    package_tools(ram, images)
    (ram / 'guest.py').write_bytes((HERE / 'guest.py').read_bytes())
    (ram / 'bytecode_proof.py').write_bytes((HERE.parents[1] / 'scripts/bytecode_proof.py').read_bytes())
    (ram / 'init').write_bytes(INIT)
    (ram / 'init').chmod(0o755)
    # The host launcher uses umask 077. Inside the image the unprivileged
    # worker needs traversal of the interpreter and library directories.
    for entry in ram.rglob('*'):
        if not entry.is_symlink() and entry.is_dir():
            entry.chmod(0o755)
    subprocess.run(['swiftc', '-module-cache-path', root / 'modules', '-target', 'arm64-apple-macosx13.0',
                    HERE / 'OfflineLinux.swift', HERE / 'boot/main.swift', '-o', root / 'boot'], check=True)
    subprocess.run(['codesign', '-f', '-s', '-', '--entitlements', HERE / 'validation.plist', root / 'boot'], check=True)


def decode(stopped, stream, key, request):
    frames = [line[10:] for line in stream.splitlines() if line.startswith(b'WAVE_TREE:')]
    if stopped != b'VZ_STOPPED true\n' or len(frames) != 1 or len(frames[0]) > 32 * 1024 * 1024 + 65:
        raise ValueError('missing shutdown or complete unique frame')
    tag, separator, body = frames[0].partition(b':')
    expected = hmac.digest(key, request + b'\0' + body, 'sha256').hex().encode()
    if not separator or not hmac.compare_digest(tag, expected):
        raise ValueError('unauthenticated guest frame')
    return json.loads(body)


def boot(root, *, prepared_base=False, **request):
    key = secrets.token_bytes(32)
    secret = root / 'ram/wave-key'
    with secret.open('xb') as fd:
        secret.chmod(0o600)
        fd.write(key)
    try:
        return launch(root, key, request, prepared_base=prepared_base)
    finally:
        secret.unlink()
        (root / 'ram.cpio').unlink(missing_ok=True)


def launch(root, key, request, *, prepared_base=False):
    ram = root / 'ram'
    if request.get('network') is True and request.get('kind') in ('execute', 'check'):
        import time
        request = dict(request, bootTime=int(time.time()))
    encoded = json.dumps(request).encode()
    if len(encoded) > 18 * 1024 * 1024:
        raise ValueError('oversize fixture')
    fixture = ram / 'wave-fixture'
    fixture.write_bytes(encoded)
    fixture.chmod(0o600)
    paths = b''.join(str(p.relative_to(ram)).encode() + b'\0' for p in sorted(ram.rglob('*')))
    with (root / 'ram.cpio').open('ab' if prepared_base else 'wb') as out:
        subprocess.run(['/usr/bin/cpio', '-0', '-o', '-H', 'newc', '-R', '0:0'], input=paths, cwd=ram, stdout=out, check=True)
    online = request.get('network') is True and request.get('kind') in ('execute', 'check')
    if prepared_base:
        from .allocation import directory_fd
    with directory_fd(root) if prepared_base else nullcontext() as lease:
        inherited = () if lease is None else (lease,)
        result = subprocess.run([root / 'boot', *(['--nat'] if online else [])], cwd=root,
                                capture_output=True, timeout=160 if online else 40, check=True, pass_fds=inherited)
    if any(line.startswith(b'WAVE_ERROR:') for line in result.stderr.splitlines()):
        raise ValueError('guest supervisor rejected execution')
    return decode(result.stdout, result.stderr, key, encoded)


def audit(root, source, command, journal=None, owned=('screen.py',)):
    from .replay import recover
    if not all(valid(name) for name in source):
        raise ValueError('unsafe source path')
    request = {'kind': 'execute', 'source': source, 'command': command, 'owned': owned, 'policy': POLICY}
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
