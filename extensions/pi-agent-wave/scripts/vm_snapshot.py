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
from stopped_tree import MAX_SERIALIZED_SOURCE, check_paths, encode_file, parents, source_bytes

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


def validate_build(repo, roots, source, executables, index, stages, removed):
    """Only compare checkout bytes inside ownership. Never follow a local alias."""
    if any(row.split(b'\t', 1)[0].split()[-1] != b'0' for row in stages.split(b'\0') if row):
        raise ValueError('resolve the unmerged index before VM dispatch')
    directories = parents(set(source))
    optional = parents(removed) - directories
    ancestors = parents(roots)
    check_paths(set(source) | directories | roots | ancestors)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

    def conflict(name):
        raise ValueError(f'VM local conflict at {name}: preserve local work or choose disjoint ownership')

    def visit(fd, prefix, include_all):
        expected = {p[len(prefix):].split('/', 1)[0] for p in source if p.startswith(prefix)}
        targets = expected if include_all else {p[len(prefix):].split('/', 1)[0] for p in roots if p.startswith(prefix)}
        actual = set(os.listdir(fd))
        if include_all:
            # Git does not track the empty parent left behind by a move.
            if expected - actual or any(prefix + leaf not in optional for leaf in actual - expected):
                conflict(prefix.rstrip('/'))
            targets = actual
        for leaf in targets:
            name = prefix + leaf
            if leaf not in actual:
                if leaf in expected or any(entry.casefold() == leaf.casefold() for entry in actual):
                    conflict(name)
                continue
            if name in source:
                if name in ancestors or not matches_checkout(repo, name, source_bytes(source[name]), name in executables):
                    conflict(name)
                continue
            if name not in directories and name not in optional and (name in roots or include_all):
                conflict(name)
            try:
                child = os.open(leaf, flags, dir_fd=fd)
            except OSError:
                conflict(name)
            try:
                if '.git' in os.listdir(child):
                    conflict(name)
                visit(child, name + '/', include_all or name in roots)
            finally:
                os.close(child)

    baseline = set(b''.join(index).split(b'\0'))
    for row in baseline.symmetric_difference(stages.split(b'\0')):
        name = os.fsdecode(row.split(b'\t', 1)[1]).casefold()
        for root in roots:
            key = root.casefold()
            if key == name or name.startswith(key + '/') or key.startswith(name + '/'):
                conflict(root)
    if roots:
        fd = os.open(repo, flags)
        try:
            visit(fd, '', False)
        finally:
            os.close(fd)


def linked_build(repo: Path) -> bool:
    link = repo / '.git'
    if not link.is_file() or link.stat().st_size > 4096 or repo.parent.name != 'build-worktrees':
        return False
    admin = Path(link.read_text().strip().removeprefix('gitdir: '))
    return (admin.is_absolute() and admin.resolve() == admin and admin.parent.name == 'worktrees'
            and admin.parent.parent.name == '.git' and (admin / 'commondir').read_text().strip() == '../..'
            and (admin / 'gitdir').read_text().strip() == str(link))


def snapshot(repo: Path, revision: str, *, clean: bool = False, build_owned: list[str] | None = None,
             applied: list[dict[str, str]] | None = None, protected: list[str] | None = None,
             allow_ancestor: bool = False) -> dict[str, str]:
    metadata = repo / '.git'
    if metadata.is_symlink() or not (metadata.is_dir() or linked_build(repo)) or not re.fullmatch(r'[0-9a-f]{40}(?:[0-9a-f]{24})?', revision):
        raise ValueError('expected a local repository and full revision')

    def check_head() -> None:
        head = git(repo, 65, 'rev-parse', '--verify', 'HEAD^{commit}').strip()
        if head == revision.encode():
            return
        # Branch-model parallel writers examine an earlier tip; the moved tip must descend from it.
        if allow_ancestor:
            try:
                git(repo, 65, 'merge-base', '--is-ancestor', revision, head.decode('ascii'))
                return
            except ValueError:
                pass
        raise ValueError('snapshot revision changed')

    check_head()
    listing = git(repo, MAX_LISTING, 'ls-tree', '-rltz', revision)
    entries = listing.split(b'\0')
    if entries.pop() or len(entries) > 4096 or (not entries and not linked_build(repo)):
        raise ValueError('invalid snapshot inventory')
    source: dict[str, str] = {}
    directories: set[str] = set()
    executables: set[str] = set()
    index: list[bytes] = []
    total = 0
    for entry in entries:
        header, raw_name = entry.split(b'\t', 1)
        mode, kind, oid, size = header.split()
        name = raw_name.decode('utf-8')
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
    if parents(set(source)) != directories or len(json.dumps(source)) > MAX_SERIALIZED_SOURCE:
        raise ValueError('unsupported snapshot layout or encoding size')
    additions: set[bytes] = set()
    removed: set[str] = set()
    if applied:
        if not clean:
            raise ValueError('integration projection requires checkout validation')
        tracked = set(source)
        seen: set[str] = set()
        for item in applied:
            if item['revision'] != revision:
                continue
            name, text = item['path'], item['text']
            if text == '\0!removed':
                if build_owned is None or name not in source or name in executables or name in seen:
                    raise ValueError('invalid integration projection')
                seen.add(name)
                removed.add(name)
                total -= len(source_bytes(source.pop(name)))
                continue
            data = source_bytes(text)
            if name in executables or name in seen or encode_file(data) != text or len(data) > 4 * 1024 * 1024:
                raise ValueError('invalid integration projection')
            total += len(data) - len(source_bytes(source.get(name, '')))
            seen.add(name)
            source[name] = text
        names = set(source)
        dirs = parents(names)
        check_paths(names | dirs)
        if names & dirs or len(names | dirs) > 4096 or total > MAX_SOURCE or len(json.dumps(source)) > MAX_SERIALIZED_SOURCE:
            raise ValueError('unsupported projected snapshot')
        additions = {name.encode() for name in names - tracked}
    if build_owned is not None:
        if not clean or not isinstance(build_owned, list):
            raise ValueError('invalid build admission')
        projected = {item['path'] for item in applied or [] if item['revision'] == revision}
        admission = index
        if allow_ancestor:
            head = git(repo, 65, 'rev-parse', '--verify', 'HEAD^{commit}').strip().decode('ascii')
            if head != revision:
                # A moved tip carries committed acceptances; the clean checkout's index must match the tip, not the examined base.
                admission = []
                for entry in git(repo, MAX_LISTING, 'ls-tree', '-rltz', head).split(b'\0'):
                    if not entry:
                        continue
                    header, raw_name = entry.split(b'\t', 1)
                    mode, kind, oid, size = header.split()
                    if kind != b'tree':
                        admission.append(mode + b' ' + oid + b' 0\t' + raw_name + b'\0')
        validate_build(repo, set(build_owned) | projected, source, executables, admission,
                       git(repo, MAX_LISTING, 'ls-files', '--stage', '-z'), removed)
    elif clean and (git(repo, MAX_LISTING, 'ls-files', '--stage', '-z') != b''.join(index)
                  or set(git(repo, MAX_LISTING, 'ls-files', '--others', '--exclude-standard', '-z').split(b'\0')) - additions - {b''}
                  or not all(matches_checkout(repo, name, source_bytes(text), name in executables) for name, text in source.items())):
        raise ValueError('VM requires a clean repository')
    check_head()
    if protected is not None:
        protected.extend(sorted(executables))
    return source


def projected_create_only(applied: list[dict[str, str]], revision: str) -> dict[str, str]:
    """Project accepted home postimages into an otherwise empty create-only workspace."""
    if not isinstance(applied, list):
        raise ValueError('invalid integration projection')
    source: dict[str, str] = {}
    total = 0
    for item in applied:
        if item['revision'] != revision:
            continue
        name, text = item['path'], item['text']
        data = source_bytes(text)
        if name in source or encode_file(data) != text or len(data) > 4 * 1024 * 1024:
            raise ValueError('invalid integration projection')
        source[name] = text
        total += len(data)
    names = set(source)
    dirs = parents(names)
    check_paths(names | dirs)
    if names & dirs or len(names | dirs) > 4096 or total > MAX_SOURCE or len(json.dumps(source)) > MAX_SERIALIZED_SOURCE:
        raise ValueError('unsupported projected snapshot')
    return source


if __name__ == '__main__':
    if sys.argv[2:] == ['--materialize-build']:
        root = Path.cwd()
        if not linked_build(root) or set(root.iterdir()) != {root / '.git'}:
            raise ValueError('expected empty linked build worktree')
        protected_files: list[str] = []
        for path, encoded in snapshot(root, sys.argv[1], protected=protected_files).items():
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as output:
                output.write(source_bytes(encoded))
                os.fchmod(output.fileno(), 0o755 if path in protected_files else 0o644)
    elif sys.argv[2:] == ['--owned']:
        payload = json.load(sys.stdin)
        owned, applied = (payload, []) if isinstance(payload, list) else (payload['owned'], payload.get('applied', []))
        allow_ancestor = isinstance(payload, dict) and payload.get('allowAncestor') is True
        print(json.dumps(snapshot(Path.cwd(), sys.argv[1], clean=True, build_owned=owned, applied=applied or None, protected=[], allow_ancestor=allow_ancestor)))
    else:
        print(json.dumps(snapshot(Path.cwd(), sys.argv[1], clean=sys.argv[2:] == ['--clean'])))
