"""Experimental cold generation. Only an independently pinned digest authorizes reuse."""
import argparse
import ctypes
import hashlib
import json
import os
import platform
import re
import secrets
import stat
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from vm import profiles, transfer
from vm.profiles import pack
from vm.allocation import directory_fd, private_directory, reap

FILES = ('Image', 'boot', 'base.cpio')


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def identity():
    sources = [HERE / name for name in ('transfer.py', 'prepared.py', 'allocation.py', 'profiles.py', 'guest.py', 'OfflineLinux.swift',
                                         'boot/main.swift', 'validation.plist')]
    sources.append(HERE.parents[1] / 'scripts/bytecode_proof.py')
    return dict(protocol=1, host=[platform.system(), platform.machine(), platform.release()],
                kernel=transfer.KERNEL, rootfs=transfer.ROOTFS, node=transfer.NODE,
                pip=transfer.PIP, npm=transfer.NODE_ARCHIVE,
                sources={p.name: digest(p) for p in sources})


def manifest(root, composition=None):
    data = dict(identity=identity(), files={name: digest(root / name) for name in FILES})
    if composition is not None:
        data.update(composition)
    return json.dumps(data, sort_keys=True, separators=(',', ':')).encode()


def seal(root, composition=None):
    data = manifest(root, composition)
    (root / 'manifest.json').write_bytes(data)
    for name in (*FILES, 'manifest.json'):
        (root / name).chmod(0o500 if name == 'boot' else 0o400)
    return hashlib.sha256(data).hexdigest()


def clone(source, target):
    if not stat.S_ISREG(source.lstat().st_mode):
        raise ValueError('invalid generation entry')
    # Never silently fall back to copying the full archive on an unsupported volume.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.clonefile(os.fsencode(source), os.fsencode(target), 1):  # CLONE_NOFOLLOW
        raise OSError(ctypes.get_errno(), 'clonefile failed')
    if not stat.S_ISREG(target.lstat().st_mode):
        raise ValueError('invalid private image')


@contextmanager
def allocate(directory, pin):
    if not re.fullmatch('[a-f0-9]{64}', pin):
        raise ValueError('expected a trusted generation digest')
    base = directory / pin
    if not stat.S_ISDIR(base.lstat().st_mode):
        raise ValueError('invalid generation')
    with private_directory(directory) as root:
        for name in (*FILES, 'manifest.json'):
            clone(base / name, root / name)
        record = root / 'manifest.json'
        if record.stat().st_size > 65536 or digest(record) != pin:
            raise ValueError('changed or incompatible VM generation')
        data = json.loads(record.read_bytes())
        composition = None
        if 'profiles' in data:
            composition = dict(core=data['core'], profiles=data['profiles'])
        if hashlib.sha256(manifest(root, composition)).hexdigest() != pin:
            raise ValueError('changed or incompatible VM generation')
        (root / 'base.cpio').rename(root / 'ram.cpio')
        (root / 'ram.cpio').chmod(0o600)
        (root / 'ram').mkdir(mode=0o700)
        yield root


def boot_generation(images, pin, **request):
    with allocate(images / 'generations', pin) as root:
        return transfer.boot(root, prepared_base=True, **request)


def retire(directory, pin):
    """Explicit removal only. Link first, then check .retiring on the acquiring side."""
    if not re.fullmatch('[a-f0-9]{64}', pin) or not stat.S_ISDIR(directory.lstat().st_mode):
        raise ValueError('invalid generation')
    base = directory / pin
    if not stat.S_ISDIR(base.lstat().st_mode):
        raise ValueError('invalid generation')
    guard = base / '.retiring'
    guard.mkdir(mode=0o700)
    try:
        record = base / 'manifest.json'
        if record.lstat().st_nlink != 1:
            raise ValueError('generation still leased; prune settled runs first')
        if (set(p.name for p in base.iterdir()) != {*FILES, 'manifest.json', '.retiring'}
                or not stat.S_ISREG(record.lstat().st_mode) or digest(record) != pin):
            raise ValueError('unexpected generation contents')
        hashes = json.loads(record.read_bytes())['files']
        for name in FILES:
            file = base / name
            if not stat.S_ISREG(file.lstat().st_mode) or digest(file) != hashes[name]:
                raise ValueError('generation file mismatch')
        record.unlink()
        for name in FILES:
            (base / name).unlink()
    finally:
        guard.rmdir()
    base.rmdir()


def smoke(directory, pin):
    with allocate(directory, pin) as root:
        key = secrets.token_bytes(32)
        marker = secrets.token_hex(16)
        command = ("import os,subprocess,pathlib; assert os.getuid()==65534; "
                   "pathlib.Path('/scratch/sentinel').touch(exist_ok=False); "
                   "subprocess.run(['node','-e','console.log(process.argv[1])',open('/inputs/marker').read()],check=True)")
        request = json.dumps(dict(kind='check', command=command, source={},
                                  inputs={'marker': transfer.base64.b64encode(marker.encode()).decode()})).encode()
        ram = root / 'ram'
        for name, value in [('wave-key', key), ('wave-fixture', request)]:
            with (ram / name).open('xb') as stream:
                (ram / name).chmod(0o600)
                stream.write(value)
        pack(ram, root / 'ram.cpio')
        with directory_fd(root) as lease:
            output = subprocess.run([root / 'boot'], cwd=root, env={'PATH': '/usr/bin:/bin'},
                                    capture_output=True, timeout=40, check=True, pass_fds=(lease,))
        result = transfer.decode(output.stdout, output.stderr, key, request)
        if result != dict(status=0, output=marker + '\n', tree={}):
            raise ValueError('offline generation smoke failed')
        records = json.loads((root / 'manifest.json').read_bytes()).get('profiles', [])
    for item in records:
        profiles.validate(dict(name=item['name'], version=item['version']))
        script = '/opt/wave/' + item['name'] + '/smoke.py'
        command = ("import os,subprocess,sys; assert os.getuid()==65534; "
                   f"subprocess.run([sys.executable,'-IB',{script!r}],check=True)")
        with allocate(directory, pin) as root:
            result = transfer.boot(root, prepared_base=True, kind='check', command=command, source={}, inputs={})
        if result['status'] != 0:
            raise ValueError('offline toolchain smoke failed: ' + item['name'])


def publish(directory, stage, base, composition=None):
    pin = seal(base, composition)
    base.rename(stage / pin)
    smoke(stage, pin)
    try:
        (stage / pin).rename(directory / pin)
    except OSError:
        if not (directory / pin).is_dir():
            raise
        with allocate(directory, pin):
            pass
    return pin


def compose(images, core, pins):
    directory = generation_directory(images)
    with tempfile.TemporaryDirectory(dir=directory, prefix='.stage-') as tmp:
        stage = Path(tmp)
        ram = stage / 'profiles'
        ram.mkdir()
        records = profiles.install(images, ram, pins)
        with allocate(directory, core) as private:
            if 'profiles' in json.loads((private / 'manifest.json').read_bytes()):
                raise ValueError('composition requires a bare core')
            base = stage / 'bundle'
            base.mkdir()
            for name in ('Image', 'boot'):
                (private / name).rename(base / name)
            (private / 'ram.cpio').rename(base / 'base.cpio')
        profiles.append_profile(ram, base / 'base.cpio')
        return publish(directory, stage, base, dict(core=core, profiles=records))


def generation_directory(images):
    if not images.is_absolute() or platform.system() != 'Darwin' or platform.machine() != 'arm64':
        raise ValueError('requires an absolute image directory on Darwin arm64')
    directory = images / 'generations'
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('expected a private generations directory')
    return directory


def prepare(images, reuse=None):
    directory = generation_directory(images)
    if reuse is not None:
        smoke(directory, reuse)
        return reuse
    with tempfile.TemporaryDirectory(dir=directory, prefix='.stage-') as tmp:
        stage = Path(tmp)
        work = stage / 'work'
        work.mkdir()
        transfer.prepare(work, images, transfer.node_runtime(images))
        ram = work / 'ram'
        if any((ram / name).exists() for name in ('wave-key', 'wave-fixture')) or not (ram / 'pip.whl').is_file() or not (ram / 'npm').is_dir():
            raise ValueError('expected an empty bootstrap with pinned pip and npm')
        base = stage / 'bundle'
        base.mkdir()
        for name in ('Image', 'boot'):
            (work / name).rename(base / name)
        pack(ram, base / 'base.cpio')
        return publish(directory, stage, base)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--reap', action='store_true', help='remove idle marked private VM allocations')
    action.add_argument('--reuse', help='previously trusted manifest digest')
    action.add_argument('--retire', help='remove a verified, unleased generation by digest')
    action.add_argument('--compose', help='trusted bare core generation digest')
    parser.add_argument('--profile', action='append', help='pinned offline toolchain archive digest')
    args = parser.parse_args()
    os.umask(0o077)
    images = Path(os.environ.get('PI_WAVE_VM_IMAGES', Path.home() / '.cache/pi-agent-wave'))
    if not images.is_absolute():
        parser.error('expected an absolute image directory')
    if (args.compose is None) != (args.profile is None):
        parser.error('use --compose with at least one --profile')
    if args.reap:
        print(reap(generation_directory(images)))
    elif args.compose is not None:
        print(compose(images, args.compose, args.profile))
    elif args.retire is not None:
        retire(images / 'generations', args.retire)
    else:
        print(prepare(images, args.reuse))
