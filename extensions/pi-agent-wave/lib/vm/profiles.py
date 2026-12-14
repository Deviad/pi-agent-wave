"""Offline composition helpers. Never import or execute a tool pack on the host."""
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path
import zipfile

MAX_BYTES = 512 * 1024 * 1024
MAX_FILES = 16384
NAME = r'[a-z][a-z0-9-]{0,47}'
DIGEST = r'[0-9a-f]{64}'


def pack(ram, output):
    # newc fields include host inode, device and timestamp by default. Give each
    # independent entry a stable inode; this tree has no hardlink semantics.
    with output.open('ab') as stream:
        def align(boundary):
            stream.write(b'\0' * (-stream.tell() % boundary))

        def header(index, name, mode, size):
            fields = (index, mode, 0, 0, 1, 0, size, 0, 0, 0, 0, len(name) + 1, 0)
            stream.write(b'070701' + ''.join(f'{v:08x}' for v in fields).encode() + name + b'\0')
            align(4)

        for index, path in enumerate(sorted(ram.rglob('*')), 1):
            name = os.fsencode(path.relative_to(ram))
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode):
                header(index, name, stat.S_IFDIR | 0o755, 0)
            elif stat.S_ISLNK(info.st_mode):
                target = os.fsencode(os.readlink(path))
                header(index, name, stat.S_IFLNK | 0o777, len(target))
                stream.write(target)
            elif stat.S_ISREG(info.st_mode) and info.st_size <= MAX_BYTES:
                header(index, name, info.st_mode, info.st_size)
                with path.open('rb') as source:
                    shutil.copyfileobj(source, stream)
            else:
                raise ValueError('unsupported VM image entry')
            align(4)
        header(0, b'TRAILER!!!', 0, 0)
        align(512)


def append_profile(ram, output, threshold=384 << 20):
    if sum(p.stat().st_size for p in ram.rglob('*') if p.is_file()) < threshold:
        pack(ram, output)
        return
    # The kernel can unpack concatenated newc and gzip archives. Keep the
    # assignment overlay aligned and out of this immutable profile stream.
    with tempfile.TemporaryDirectory(dir=ram.parent) as tmp:
        raw = Path(tmp) / 'profile.cpio'
        pack(ram, raw)
        with raw.open('rb') as source, output.open('ab') as stream:
            with gzip.GzipFile(filename='', mode='wb', fileobj=stream, compresslevel=1, mtime=0) as compressed:
                shutil.copyfileobj(source, compressed)
            stream.write(b'\0' * (-stream.tell() % 512))


def validate(metadata):
    if (type(metadata) is not dict or set(metadata) != {'name', 'version'}
            or not isinstance(metadata['name'], str) or not re.fullmatch(NAME, metadata['name'])
            or metadata['name'] == 'bin' or not isinstance(metadata['version'], str)
            or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}', metadata['version'])):
        raise ValueError('invalid toolchain profile metadata')


def install(images, ram, pins):
    if not 1 <= len(pins) <= 8 or len(set(pins)) != len(pins):
        raise ValueError('expected one to eight distinct toolchain profiles')
    remaining, entries = MAX_BYTES, MAX_FILES
    names, destinations, records = set(), set(), []
    for pin in pins:
        if not re.fullmatch(DIGEST, pin):
            raise ValueError('invalid profile digest')
        file = images / 'profiles' / (pin + '.zip')
        if not stat.S_ISREG(file.lstat().st_mode) or file.stat().st_size > MAX_BYTES:
            raise ValueError('invalid profile archive')
        data = file.read_bytes()
        if hashlib.sha256(data).hexdigest() != pin:
            raise ValueError('profile digest mismatch')
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            members = archive.infolist()
            entries -= len(members)
            remaining -= sum(item.file_size for item in members)
            if (entries < 0 or remaining < 0 or archive.namelist().count('profile.json') != 1
                    or 'smoke.py' not in archive.namelist() or archive.getinfo('profile.json').file_size > 1024
                    or not 0 < archive.getinfo('smoke.py').file_size <= 65536):
                raise ValueError('invalid profile inventory or size')
            metadata = json.loads(archive.read('profile.json'))
            validate(metadata)
            name = metadata['name']
            if name in names:
                raise ValueError('duplicate profile name')
            names.add(name)
            records.append(dict(metadata, sha256=pin))
            for item in members:
                parts = item.filename.split('/')
                if (item.orig_filename != item.filename or len(item.filename) > 512 or len(parts) > 32
                        or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFREG)
                        or any(not re.fullmatch(r'[A-Za-z0-9_+@.-]{1,160}', s) or s in ('.', '..') for s in parts)):
                    raise ValueError('invalid profile path or type')
                command = parts[0] == 'bin'
                if command and (len(parts) != 2 or parts[1] in {'node', 'python3', 'python3.12', 'busybox', 'sh'}):
                    raise ValueError('invalid or reserved profile command')
                path = ram / 'opt/wave' / ('' if command else name) / item.filename
                if str(path).lower() in destinations or path.exists():
                    raise ValueError('duplicate toolchain entry')
                destinations.add(str(path).lower())
                path.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(item) as source, path.open('xb') as dest:
                    shutil.copyfileobj(source, dest)
                path.chmod(0o755 if command or item.external_attr >> 16 & 0o111 else 0o644)
    return sorted(records, key=lambda item: item['name'])
