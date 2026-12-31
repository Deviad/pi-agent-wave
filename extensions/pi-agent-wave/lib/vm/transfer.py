"""Diskless Linux transport. No host paths from guest output."""
import base64
import errno
import hashlib
import hmac
import json
import os
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'scripts'))
sys.path.insert(0, str(HERE.parent))
from stopped_tree import MAX_VM_FIXTURE, POLICY, derive_delta, valid
from vm.bootcache import cache_directory, compiled_boot
from vm.guest import ERROR_DOMAIN, ERROR_LIMIT, program_bytes, valid_guest_detail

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


def _extract_npm(ram, images):
    import io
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


def package_tools(ram, images, include_npm=True):
    wheel = images / 'pip.whl'
    if wheel.exists():
        (ram / 'pip.whl').write_bytes(checked(wheel, PIP))
        (ram / 'pip.whl').chmod(0o644)
    if include_npm:
        _extract_npm(ram, images)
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


def _template_key(with_node):
    material = f'{ROOTFS}:{NODE if with_node else "none"}:{NODE_ARCHIVE if with_node else "none"}'
    return hashlib.sha256(material.encode()).hexdigest()


def _build_ram_base(ram_base, images, with_node, archive_bytes):
    import io
    libs = ['ld-linux-aarch64.so.1', 'libc.so.6', 'libm.so.6', 'libexpat.so.1.9.1', 'libz.so.1.3', 'libcrypto.so.3', 'libssl.so.3', 'libzstd.so.1.5.5', 'libbz2.so.1.0.4', 'liblzma.so.5.4.5']
    if with_node:
        libs.extend(['libdl.so.2', 'libpthread.so.0', 'libgcc_s.so.1', 'libstdc++.so.6.0.33'])
    names = {'usr/lib/aarch64-linux-gnu/' + lib: 'lib/' + lib for lib in libs}
    names.update({'usr/bin/busybox': 'bin/busybox', 'etc/ssl/certs/ca-certificates.crt': 'etc/ssl/certs/ca-certificates.crt'})
    names.update({'usr/bin/python3.12': 'usr/bin/python3.12', 'usr/lib/initramfs-tools/bin/busybox': 'busybox'})
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode='r|xz') as bundle:
        for entry in bundle:
            if not entry.isfile() or '..' in PurePosixPath(entry.name).parts:
                continue
            name = names.get(entry.name)
            if entry.name.startswith('usr/lib/python3.12/') and entry.name.endswith(('.py', '.so')):
                name = entry.name
            if name:
                dest = ram_base / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(bundle.extractfile(entry).read())
                dest.chmod(0o755)
    for lib, target in [('libexpat.so.1', 'libexpat.so.1.9.1'), ('libz.so.1', 'libz.so.1.3')]:
        (ram_base / 'lib' / lib).symlink_to(target)
    if with_node:
        (ram_base / 'lib/libstdc++.so.6').symlink_to('libstdc++.so.6.0.33')
        node_target = ram_base / 'usr/bin/node'
        node_target.write_bytes(checked(images / 'node', NODE))
        node_target.chmod(0o755)
    for link, lib in [('libbz2.so.1.0', 'libbz2.so.1.0.4'), ('liblzma.so.5', 'liblzma.so.5.4.5'), ('libzstd.so.1', 'libzstd.so.1.5.5')]:
        (ram_base / 'lib' / link).symlink_to(lib)
    if with_node:
        _extract_npm(ram_base, images)
    for entry in ram_base.rglob('*'):
        if not entry.is_symlink() and entry.is_dir():
            entry.chmod(0o755)
    ram_base.chmod(0o755)


def _template_manifest(ram_base):
    files = {}
    links = {}
    for entry in sorted(ram_base.rglob('*')):
        rel = entry.relative_to(ram_base).as_posix()
        if entry.is_symlink():
            links[rel] = os.readlink(entry)
        elif entry.is_file():
            files[rel] = hashlib.sha256(entry.read_bytes()).hexdigest()
        elif not entry.is_dir():
            raise ValueError('unexpected non-regular entry in template')
    return {'version': 1, 'files': files, 'links': links}


def _valid_template(template_dir):
    try:
        manifest_path = template_dir / 'manifest.json'
        ram_base = template_dir / 'ram-base'
        if template_dir.is_symlink() or not template_dir.is_dir() or manifest_path.is_symlink() or not manifest_path.is_file():
            return False
        if ram_base.is_symlink() or not ram_base.is_dir():
            return False
        manifest = json.loads(manifest_path.read_text())
        if not isinstance(manifest, dict) or manifest.get('version') != 1:
            return False
        if not isinstance(manifest.get('files'), dict) or not isinstance(manifest.get('links'), dict):
            return False
        return manifest == _template_manifest(ram_base)
    except (OSError, ValueError, TypeError):
        return False


def _rootfs_template(images, with_node, archive_bytes):
    templates_root = cache_directory() / 'rootfs-templates'
    templates_root.mkdir(parents=True, exist_ok=True)
    templates_root.chmod(0o700)
    final = templates_root / _template_key(with_node)
    if _valid_template(final):
        return final / 'ram-base'
    staging = Path(tempfile.mkdtemp(prefix='.build-', dir=templates_root))
    try:
        ram_base = staging / 'ram-base'
        ram_base.mkdir()
        _build_ram_base(ram_base, images, with_node, archive_bytes)
        (staging / 'manifest.json').write_text(json.dumps(_template_manifest(ram_base), sort_keys=True))
        if _valid_template(final):
            return final / 'ram-base'
        aside = templates_root / f'.stale-{secrets.token_hex(8)}'
        if final.exists() or final.is_symlink():
            try:
                os.rename(final, aside)
            except OSError:
                pass
        try:
            os.rename(staging, final)
        except OSError as exc:
            if exc.errno not in (errno.EEXIST, errno.ENOTEMPTY):
                raise
        shutil.rmtree(aside, ignore_errors=True)
        if not _valid_template(final):
            raise ValueError('rootfs template verification failed')
        return final / 'ram-base'
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def prepare(root, images, runtime=None):
    (root / 'Image').write_bytes(checked(images / 'Image', KERNEL))
    archive = checked(images / 'noble-server-cloudimg-arm64-root.tar.xz', ROOTFS)
    with_node = bool(runtime)
    if with_node:
        checked(images / 'node', NODE)
        npm_archive = images / 'node-v24.21.0-linux-arm64.tar.xz'
        if npm_archive.exists():
            checked(npm_archive, NODE_ARCHIVE)
    template_ram = _rootfs_template(images, with_node, archive)
    ram = root / 'ram'
    subprocess.run(['/bin/cp', '-cR', str(template_ram), str(ram)], check=True)
    ram.chmod(0o755)
    for folder in ('dev', 'proc', 'tmp'):
        (ram / folder).mkdir()
    package_tools(ram, images, include_npm=not (ram / 'npm').is_dir())
    (ram / 'guest.py').write_bytes((HERE / 'guest.py').read_bytes())
    (ram / 'bytecode_proof.py').write_bytes((HERE.parents[1] / 'scripts/bytecode_proof.py').read_bytes())
    (ram / 'init').write_bytes(INIT)
    (ram / 'init').chmod(0o755)
    # The host launcher uses umask 077. Inside the image the unprivileged
    # worker needs traversal of the interpreter and library directories.
    for entry in ram.rglob('*'):
        if not entry.is_symlink() and entry.is_dir():
            entry.chmod(0o755)
    compiled_boot(root, HERE)


def decode(stopped, stream, key, request):
    frames = [line[10:] for line in stream.splitlines() if line.startswith(b'WAVE_TREE:')]
    if stopped != b'VZ_STOPPED true\n' or len(frames) != 1 or len(frames[0]) > 32 * 1024 * 1024 + 65:
        raise ValueError('missing shutdown or complete unique frame')
    tag, separator, body = frames[0].partition(b':')
    expected = hmac.digest(key, request + b'\0' + body, 'sha256').hex().encode()
    if not separator or not hmac.compare_digest(tag, expected):
        raise ValueError('unauthenticated guest frame')
    return json.loads(body)


def work_timeout(limit, deadline):
    if deadline is None:
        return limit
    remaining = (deadline - time.monotonic_ns()) / 1e9
    if remaining <= 0:
        raise ValueError('adaptive_parent_time')
    return min(limit, remaining)


def boot(root, *, prepared_base=False, work_deadline=None, **request):
    key = secrets.token_bytes(32)
    secret = root / 'ram/wave-key'
    with secret.open('xb') as fd:
        secret.chmod(0o600)
        fd.write(key)
    try:
        return launch(root, key, request, prepared_base=prepared_base, work_deadline=work_deadline)
    finally:
        secret.unlink()
        (root / 'ram.cpio').unlink(missing_ok=True)


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('duplicate guest field')
    return obj


def verified_error(line, key, encoded, request):
    prefix = b'WAVE_ERROR:v1:'
    if not line.startswith(prefix) or len(line) > len(prefix) + 65 + ERROR_LIMIT:
        return None
    tag, separator, body = line[len(prefix):].partition(b':')
    if not separator or len(tag) != 64 or not body.isascii():
        return None
    expected = hmac.digest(key, encoded + ERROR_DOMAIN + body, 'sha256').hex().encode()
    if not hmac.compare_digest(tag, expected):
        return None
    try:
        record = json.loads(body.decode('ascii'), object_pairs_hook=unique_object)
        if (type(record) is not dict or record.keys() != {'version', 'guest'}
                or type(record['version']) is not int or record['version'] != 1):
            return None
        detail = record['guest']
        if (valid_guest_detail(detail) and detail['kind'] == request['kind']
                and detail['programBytes'] == program_bytes(request)):
            return detail
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        pass
    return None


def launch(root, key, request, *, prepared_base=False, work_deadline=None):
    ram = root / 'ram'
    if request.get('network') is True and request.get('kind') in ('execute', 'check'):
        request = dict(request, bootTime=int(time.time()))
    encoded = json.dumps(request).encode()
    if len(encoded) > MAX_VM_FIXTURE:
        raise ValueError('oversize fixture')
    fixture = ram / 'wave-fixture'
    fixture.write_bytes(encoded)
    fixture.chmod(0o600)
    paths = b''.join(str(p.relative_to(ram)).encode() + b'\0' for p in sorted(ram.rglob('*')))
    with (root / 'ram.cpio').open('ab' if prepared_base else 'wb') as out:
        subprocess.run(['/usr/bin/cpio', '-0', '-o', '-H', 'newc', '-R', '0:0'], input=paths, cwd=ram, stdout=out, check=True,
                       timeout=work_timeout(40, work_deadline) if work_deadline is not None else None)
    online = request.get('network') is True and request.get('kind') in ('execute', 'check')
    if prepared_base:
        from .allocation import directory_fd
    with directory_fd(root) if prepared_base else nullcontext() as lease:
        inherited = () if lease is None else (lease,)
        result = subprocess.run([root / 'boot', *(['--nat'] if online else [])], cwd=root,
                                capture_output=True, timeout=work_timeout(160 if online else 40, work_deadline),
                                check=True, pass_fds=inherited)
    markers = [line for line in result.stderr.splitlines() if line.startswith((b'WAVE_ERROR:', b'WAVE_TREE:'))]
    if any(line.startswith(b'WAVE_ERROR:') for line in markers):
        error = ValueError('guest supervisor rejected execution')
        if len(markers) == 1 and result.stdout == b'VZ_STOPPED true\n':
            detail = verified_error(markers[0], key, encoded, request)
            if detail is not None:
                setattr(error, 'vm_guest_detail', detail)
        raise error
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
