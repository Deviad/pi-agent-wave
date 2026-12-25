"""One bounded evidence operation; Node fs lacks openat/linkat directory handles."""
import json
import os
import re
import secrets
import stat
import sys

LIMIT = 2 * 1024 * 1024
NOFOLLOW = os.O_NOFOLLOW | os.O_NONBLOCK


def require(ok):
    if not ok:
        raise ValueError('unsafe evidence')


def descend(parent, name, create, private):
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent)
        except FileExistsError:
            pass
    child = os.open(name, os.O_RDONLY | NOFOLLOW | os.O_DIRECTORY, dir_fd=parent)
    info = os.fstat(child)
    if private:
        require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700)
    os.close(parent)
    return child


def read(parent, name):
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= LIMIT)
    with os.fdopen(os.open(name, os.O_RDONLY | NOFOLLOW, dir_fd=parent), 'rb') as stream:
        require(os.path.samestat(info, os.fstat(stream.fileno())))
        data = stream.read(LIMIT + 1)
        require(len(data) == info.st_size)
        return data


def publish(parent, name, data):
    require(len(data) <= LIMIT)
    temp = '.pending-' + secrets.token_hex(16)
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            os.fchmod(fd, 0o600)
            stream.write(data)
            stream.flush()
            os.fsync(fd)
        try:
            os.link(temp, name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        except FileExistsError:
            require(read(parent, name) == data)
    finally:
        os.unlink(temp, dir_fd=parent)
    require(read(parent, name) == data)


def main():
    op, root, path, data = json.load(sys.stdin)
    require(root.startswith('/') and op in ('read', 'publish', 'directory', 'preflight', 'summary'))
    parts = root.split('/')[1:]
    require(all(p not in ('', '.', '..') for p in parts))
    names = path.split('/') if path else []
    require(all(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}', n) for n in names))
    parent = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    for i, part in enumerate(parts):
        parent = descend(parent, part, op not in ('read', 'summary'), i == len(parts) - 1)
    for part in names[:-1]:
        parent = descend(parent, part, op != 'read', True)
    if op == 'preflight':
        require(not os.listdir(parent))
        publish(parent, '.probe', b'')
        os.unlink('.probe', dir_fd=parent)
    elif op == 'summary':
        require('export-failed.json' not in os.listdir(parent))
        require(read(parent, 'summary.md') == data.encode())
    elif op == 'read':
        sys.stdout.buffer.write(read(parent, names[-1]))
    elif op == 'publish':
        publish(parent, names[-1], data.encode())


if __name__ == '__main__':
    main()
