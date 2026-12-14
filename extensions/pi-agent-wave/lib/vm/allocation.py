"""Private prepared allocations. A launcher inherits a shared directory lock."""
from contextlib import contextmanager, ExitStack
import fcntl
import os
from pathlib import Path
import re
import secrets
import stat

FLAGS = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
FILES = {'Image', 'boot', 'manifest.json', 'base.cpio', 'ram.cpio'}


@contextmanager
def directory_fd(path, *, parent=None, exclusive=False):
    fd = os.open(path, FLAGS, dir_fd=parent)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError('expected a private VM directory')
        lock = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        fcntl.flock(fd, lock | fcntl.LOCK_NB)
        yield fd
    finally:
        os.close(fd)


def marker(fd):
    return '.wave-allocation-' + str(os.fstat(fd).st_ino)


def known_files(fd, entries, allowed):
    if not entries <= allowed:
        return False
    for name in entries:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            return False
    return True


def remove_idle(parent, name):
    if not re.fullmatch(r'\.private-[0-9a-f]{32}', name):
        return False
    with ExitStack() as stack:
        # Do not contend with a new owner between mkdir and first lock.
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode):
            return False
        probe = os.open(name, FLAGS, dir_fd=parent)
        try:
            os.stat(marker(probe), dir_fd=probe, follow_symlinks=False)
        finally:
            os.close(probe)
        root = stack.enter_context(directory_fd(name, parent=parent, exclusive=True))
        tag = marker(root)
        files = set(os.listdir(root))
        if tag not in files or not known_files(root, files - {'ram'}, FILES | {tag}):
            return False
        if 'ram' in files:
            ram = stack.enter_context(directory_fd('ram', parent=root, exclusive=True))
            payload = set(os.listdir(ram))
            if not known_files(ram, payload, {'wave-key', 'wave-fixture'}):
                return False
            for entry in payload:
                os.unlink(entry, dir_fd=ram)
            os.rmdir('ram', dir_fd=root)
        for entry in files - {'ram', tag}:
            os.unlink(entry, dir_fd=root)
        if not os.path.samestat(os.fstat(root), os.stat(name, dir_fd=parent, follow_symlinks=False)):
            return False
        os.unlink(tag, dir_fd=root)
        os.rmdir(name, dir_fd=parent)
        return True


def reap(directory):
    removed = 0
    with directory_fd(directory) as parent:
        for entry in os.listdir(parent):
            try:
                removed += int(remove_idle(parent, entry))
            except OSError:
                # Busy, concurrently removed, or not a safe allocation. Never force it.
                continue
    return removed


@contextmanager
def private_directory(directory):
    reap(directory)
    name = '.private-' + secrets.token_hex(16)
    with directory_fd(directory) as parent:
        os.mkdir(name, 0o700, dir_fd=parent)
        try:
            with directory_fd(name, parent=parent) as fd:
                os.close(os.open(marker(fd), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=fd))
                yield Path(directory) / name
        finally:
            try:
                remove_idle(parent, name)
            except (FileNotFoundError, BlockingIOError):
                pass
