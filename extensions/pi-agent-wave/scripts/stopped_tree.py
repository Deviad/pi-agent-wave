"""Derive a delta only from a complete, authenticated, stopped guest inventory.

The caller authenticates the inventory, enforces metadata and size limits and
supplies the frozen baseline. Never open a path from the tree on this host.
"""
import base64
import unicodedata
from collections.abc import Callable, Mapping, Sequence
from hashlib import sha256
from pathlib import PurePosixPath

POLICY = 'stopped-tree-v1'
# Binary blobs expand in JSON. Bound each envelope independently of raw files.
MAX_SERIALIZED_SOURCE = 24 * 1024 * 1024
MAX_DISPATCH_SPEC = MAX_SERIALIZED_SOURCE + 1024 * 1024
MAX_VM_FIXTURE = MAX_DISPATCH_SPEC + 1024 * 1024
Verifier = Callable[[str, str, str, str], object]


def valid(name: str) -> bool:
    return (isinstance(name, str) and len(name) <= 256 and unicodedata.is_normalized('NFC', name)
            and all(c.isalpha() or c.isdecimal() or c in '_./-' for c in name)
            and len(name.encode()) <= 256 and all(
                part.lower() not in ('', '.', '..', '.git') and len(part.encode()) <= 255
                for part in name.split('/')))


def parents(names: set[str]) -> set[str]:
    return {str(p) for name in names for p in PurePosixPath(name).parents if p != PurePosixPath('.')}


def encode_file(data: bytes) -> str:
    try:
        text = data.decode()
        if '\0' not in text:
            return text
    except UnicodeDecodeError:
        pass
    return '\0' + base64.b64encode(data).decode('ascii')


def source_bytes(value: str) -> bytes:
    return base64.b64decode(value[1:], validate=True) if value.startswith('\0') else value.encode()


def check_paths(names: set[str]) -> None:
    if not all(valid(name) for name in names) or len({name.casefold() for name in names}) != len(names):
        raise ValueError('unsafe or ambiguous path')


def rename_pairs(source: Mapping[str, str], owned: Sequence[str], protected: Sequence[str],
                 renames: object) -> dict[str, str]:
    if not isinstance(renames, list) or not 1 <= len(renames) <= 64:
        raise ValueError('invalid rename assignment')
    pairs: dict[str, str] = {}
    for pair in renames:
        if not isinstance(pair, dict) or set(pair) != {'from', 'to'}:
            raise ValueError('invalid rename assignment')
        old, new = pair['from'], pair['to']
        for path in (old, new):
            if (not valid(path) or path in protected or '__pycache__' in path.lower().split('/')
                    or path.lower().endswith(('.pyc', '.pyo'))
                    or not any(path == root or path.startswith(root + '/') for root in owned)):
                raise ValueError('invalid rename assignment')
        if old not in source or new in source or old in pairs or new in pairs.values():
            raise ValueError('invalid rename assignment')
        pairs[old] = new
    names = set(source) | set(pairs.values())
    directories = parents(names)
    check_paths(names | directories)
    if directories & names:
        raise ValueError('invalid rename assignment')
    return pairs


def derive_delta(source: Mapping[str, str], owned: Sequence[str], tree: dict[str, str | None],
                 verify: Verifier, *, protected: Sequence[str] = (), renames: object = None) -> dict[str, object]:
    if not isinstance(tree, dict) or not owned or isinstance(owned, str):
        raise ValueError('missing inventory or ownership')
    roots = set(owned)
    check_paths(set(source) | set(tree) | roots)
    check_paths(parents(roots) | roots | set(tree))
    files = {path: base64.b64decode(value, validate=True) for path, value in tree.items() if value is not None}
    moves = {} if renames is None else rename_pairs(source, owned, protected, renames)
    required = parents(set(files))
    directories = tree.keys() - files.keys()
    # Moving the last file may leave its original parent empty in the guest.
    if (source.keys() - files.keys() != moves.keys() or not set(moves.values()) <= files.keys()
            or not required <= directories <= required | parents(set(moves))
            or not parents(directories) <= directories):
        raise ValueError('missing baseline entry or unexpected directories')
    changed = {path for path, content in files.items() if path not in source or content != source_bytes(source[path])}
    if changed.intersection(protected):
        raise ValueError('protected asset changed')
    caches = {str(PurePosixPath(name).parent / '__pycache__' / (PurePosixPath(name).stem + '.cpython-312.pyc')): name
              for name in source if not source[name].startswith('\0') and name.endswith('.py') and name not in changed and name not in moves and '__pycache__' not in name.lower().split('/')}
    edits: dict[str, str] = {}
    pending: dict[str, str] = {}
    for path in sorted(changed):
        if '__pycache__' in path.lower().split('/') or path.lower().endswith(('.pyc', '.pyo')):
            if path in source or path not in caches:
                raise ValueError('unsupported cache change')
            pending[path] = caches[path]
        elif any(path == root or path.startswith(root + '/') for root in roots):
            if len(files[path]) > 4 * 1024 * 1024:
                raise ValueError('unsupported candidate bytes')
            edits[path] = encode_file(files[path])
        else:
            raise ValueError('unowned change')
    if not edits:
        raise ValueError('missing owned edit')
    excluded = []
    for path, name in pending.items():
        expected = {'path': path, 'sha256': sha256(files[path]).hexdigest(), 'source': name,
                    'sourceSha256': sha256(source[name].encode()).hexdigest(), 'reason': 'exact-cpython-timestamp'}
        payload = base64.b64encode(files[path]).decode('ascii')
        if verify(name, source[name], path, payload) != expected:
            raise ValueError('unverified cache')
        excluded.append(expected)
    return {'owned': edits, 'excluded': excluded}
