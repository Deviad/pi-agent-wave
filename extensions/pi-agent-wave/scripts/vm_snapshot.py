"""Read a bounded UTF-8 snapshot of an explicit local commit, never the worktree."""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from stopped_tree import check_paths, encode_file, parents, source_bytes

MAX_SOURCE = 16 * 1024 * 1024
MAX_LISTING = 2 * 1024 * 1024


def git(repo: Path, limit: int, *args: str) -> bytes:
    env = {'PATH': os.environ['PATH'], 'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1',
           'GIT_NO_LAZY_FETCH': '1', 'GIT_TERMINAL_PROMPT': '0', 'GIT_ALLOW_PROTOCOL': ''}
    with subprocess.Popen(['git', '--no-replace-objects', '--git-dir=.git', '-c', 'core.fsmonitor=false', *args], cwd=repo,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env=env) as proc:
        assert proc.stdout is not None
        data = proc.stdout.read(limit + 1)
        if len(data) > limit:
            proc.kill()
            raise ValueError('snapshot input exceeds resource limit')
        if proc.wait():
            raise ValueError('cannot read local Git object')
        return data


def matches_checkout(repo: Path, name: str, expected: bytes, executable: bool) -> bool:
    directory = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    parent = os.open(repo, directory)
    try:
        *parts, leaf = name.split('/')
        for part in parts:
            child = os.open(part, directory, dir_fd=parent)
            os.close(parent)
            parent = child
        info = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or (info.st_mode & 0o111) != (0o111 if executable else 0) or info.st_size != len(expected):
            return False
        fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, 'rb') as stream:
            return os.path.samestat(info, os.fstat(fd)) and stream.read(len(expected) + 1) == expected
    finally:
        os.close(parent)


def snapshot(repo: Path, revision: str, *, clean: bool = False,
             applied: list[dict[str, str]] | None = None, protected: list[str] | None = None) -> dict[str, str]:
    metadata = repo / '.git'
    if metadata.is_symlink() or not metadata.is_dir() or not re.fullmatch(r'[0-9a-f]{40}(?:[0-9a-f]{24})?', revision):
        raise ValueError('expected a local repository and full revision')

    def check_head() -> None:
        if git(repo, 65, 'rev-parse', '--verify', 'HEAD^{commit}').strip() != revision.encode():
            raise ValueError('snapshot revision changed')

    check_head()
    listing = git(repo, MAX_LISTING, 'ls-tree', '-rltz', revision)
    entries = listing.split(b'\0')
    if entries.pop() or not 0 < len(entries) <= 4096:
        raise ValueError('invalid snapshot inventory')
    source: dict[str, str] = {}
    directories: set[str] = set()
    executables: set[str] = set()
    index: list[bytes] = []
    total = 0
    for entry in entries:
        header, raw_name = entry.split(b'\t', 1)
        mode, kind, oid, size = header.split()
        name = raw_name.decode('ascii')
        if name in source or name in directories:
            raise ValueError('duplicate entry')
        if (mode, kind) == (b'040000', b'tree'):
            directories.add(name)
            continue
        if mode == b'100755' and protected is not None:
            executables.add(name)
        elif mode != b'100644':
            raise ValueError('unsupported snapshot entry')
        if kind != b'blob' or not re.fullmatch(rb'[0-9a-f]+', oid) or len(oid) != len(revision):
            raise ValueError('unsupported snapshot entry')
        if not size.isdigit() or int(size) > 4 * 1024 * 1024 or total + int(size) > MAX_SOURCE:
            raise ValueError('oversize snapshot')
        blob = git(repo, int(size), 'cat-file', 'blob', oid.decode('ascii'))
        digest = hashlib.new('sha1' if len(oid) == 40 else 'sha256', b'blob ' + size + b'\0' + blob)
        if len(blob) != int(size) or digest.hexdigest().encode() != oid:
            raise ValueError('unsupported or corrupt blob')
        index.append(mode + b' ' + oid + b' 0\t' + raw_name + b'\0')
        source[name] = encode_file(blob)
        if protected is None and (source[name].startswith('\0') or len(blob) > 256 * 1024):
            raise ValueError('expanded snapshot requires explicit mode tracking')
        total += len(blob)
    check_paths(set(source) | directories)
    if parents(set(source)) != directories or len(json.dumps(source)) > MAX_SOURCE:
        raise ValueError('unsupported snapshot layout or encoding size')
    additions: set[bytes] = set()
    if applied:
        if not clean:
            raise ValueError('integration projection requires checkout validation')
        tracked = set(source)
        seen: set[str] = set()
        for item in applied:
            if item['revision'] != revision:
                continue
            name, text = item['path'], item['text']
            data = source_bytes(text)
            if name in executables or name in seen or encode_file(data) != text or len(data) > 4 * 1024 * 1024:
                raise ValueError('invalid integration projection')
            seen.add(name)
            source[name] = text
        names = set(source)
        dirs = parents(names)
        check_paths(names | dirs)
        if names & dirs or len(names | dirs) > 4096 or len(json.dumps(source)) > MAX_SOURCE:
            raise ValueError('unsupported projected snapshot')
        additions = {name.encode() for name in names - tracked}
    if clean and (git(repo, MAX_LISTING, 'ls-files', '--stage', '-z') != b''.join(index)
                  or set(git(repo, MAX_LISTING, 'ls-files', '--others', '--exclude-standard', '-z').split(b'\0')) - additions - {b''}
                  or not all(matches_checkout(repo, name, source_bytes(text), name in executables) for name, text in source.items())):
        raise ValueError('VM requires a clean repository')
    check_head()
    if protected is not None:
        protected.extend(sorted(executables))
    return source


if __name__ == '__main__':
    print(json.dumps(snapshot(Path.cwd(), sys.argv[1], clean=sys.argv[2:] == ['--clean'])))
