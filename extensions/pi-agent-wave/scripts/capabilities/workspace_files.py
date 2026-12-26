"""Attempt-local virtual files. The supervisor serializes access."""
import json
from hashlib import sha256

from stopped_tree import (
    MAX_SERIALIZED_SOURCE,
    check_paths,
    parents,
    source_bytes,
    valid,
)
from vm_snapshot import MAX_SOURCE

FILE_LIMIT = 4 * 1024 * 1024
PAGE_BYTES = 8192


def _validate(files: dict[str, str], roots: set[str]) -> None:
    names = set(files)
    check_paths(names | roots)
    directories = parents(names)
    ancestors = parents(roots)
    check_paths(names | directories | roots | ancestors)
    if names & (directories | ancestors) or len(names | directories) > 4096:
        raise ValueError('conflicting or excessive workspace entries')
    total = 0
    for value in files.values():
        if not isinstance(value, str) or '\0' in value[1:]:
            raise ValueError('invalid VM file')
        size = len(source_bytes(value))
        total += size
        if size > FILE_LIMIT or total > MAX_SOURCE:
            raise ValueError('workspace size limit exceeded')
    if len(json.dumps(files)) > MAX_SERIALIZED_SOURCE:
        raise ValueError('serialized workspace limit exceeded')


def _replace(text: str, creating: bool, replacements: list[dict[str, str]]) -> str:
    """Resolve every anchor against the same preimage, including overlapping matches."""
    if not isinstance(replacements, list) or not replacements or (creating and len(replacements) != 1):
        raise ValueError('invalid replacement list')
    spans = []
    for item in replacements:
        if not isinstance(item, dict) or set(item) != {'old', 'new'}:
            raise ValueError('expected old and new')
        old, new = item['old'], item['new']
        if not isinstance(old, str) or not isinstance(new, str) or '\0' in new or (old == '') != creating:
            raise ValueError('invalid text replacement')
        start = text.find(old)
        if start < 0 or text.find(old, start + 1) != -1:
            raise ValueError('replacement must match exactly once')
        spans.append((start, start + len(old), new))
    parts = []
    cursor = 0
    size = 0
    for start, end, new in sorted(spans):
        if start < cursor:
            raise ValueError('overlapping replacements')
        size += start - cursor + len(new)
        if size > FILE_LIMIT:
            raise ValueError('workspace file too large')
        parts.extend((text[cursor:start], new))
        cursor = end
    parts.append(text[cursor:])
    return ''.join(parts)


class WorkspaceFiles:
    def __init__(self, source: dict[str, str], owned: list[str]):
        if not isinstance(owned, list) or not all(valid(root) for root in owned):
            raise ValueError('invalid workspace ownership')
        self._source = source.copy()
        self._roots = set(owned)
        _validate(self._source, self._roots)
        self._delta: dict[str, str] = {}

    def _text(self, path: str) -> str | None:
        if not valid(path):
            raise ValueError('invalid workspace path')
        text = self._delta.get(path, self._source.get(path))
        if text is not None and text.startswith('\0'):
            raise ValueError('binary workspace file')
        return text

    def read(self, path: str, offset: int = 0) -> dict[str, object]:
        text = self._text(path)
        if text is None or type(offset) is not int or not 0 <= offset <= len(text):
            raise ValueError('invalid workspace read')
        page = text[offset:offset + PAGE_BYTES].encode()[:PAGE_BYTES].decode(errors='ignore')
        end = offset + len(page)
        return {'text': page, 'digest': sha256(text.encode()).hexdigest(), 'nextOffset': end if end < len(text) else None}

    def edit(self, path: str, expected_digest: str, replacements: list[dict[str, str]]) -> str:
        text = self._text(path)
        if not any(path == root or path.startswith(root + '/') for root in self._roots):
            raise ValueError('unowned change')
        if '__pycache__' in path.lower().split('/') or path.lower().endswith(('.pyc', '.pyo')):
            raise ValueError('unsupported cache change')
        expected = 'absent' if text is None else sha256(text.encode()).hexdigest()
        if expected_digest != expected:
            raise ValueError('workspace precondition failed')
        updated = _replace(text or '', text is None, replacements)
        candidate = self.snapshot()
        candidate[path] = updated
        _validate(candidate, self._roots)
        if updated == self._source.get(path):
            self._delta.pop(path, None)
        else:
            self._delta[path] = updated
        return sha256(updated.encode()).hexdigest()

    def snapshot(self) -> dict[str, str]:
        return self._source | self._delta

    def delta(self) -> dict[str, str]:
        return self._delta.copy()
