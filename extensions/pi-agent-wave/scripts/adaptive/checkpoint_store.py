"""Attempt-local commit log. Any unpublished record blocks automatic continuation."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
import re
import stat


_LIMIT = 65536


def _encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(_encode(value)).hexdigest()


def _read(root, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > _LIMIT:
            raise ValueError('adaptive_unsafe_record')
        data = stream.read(_LIMIT + 1)
        value = json.loads(data)
        if len(data) > _LIMIT or data != _encode(value):
            raise ValueError('adaptive_invalid_record')
        return value


def _write(root, name, value):
    data = _encode(value)
    if len(data) > _LIMIT:
        raise ValueError('adaptive_record_overflow')
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=root)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(fd)
    os.fsync(root)


class CheckpointStore:
    def __init__(self, path, binding, *, exclusive=False):
        self.path = path
        self.binding = digest({'version': 1, 'binding': binding})
        try:
            path.mkdir(mode=0o700)
        except FileExistsError:
            if exclusive:
                raise ValueError('adaptive_recovery_required') from None
            return
        with self._lock() as root:
            _write(root, 'head', self.binding)

    @contextmanager
    def _lock(self):
        root = os.open(self.path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
        try:
            fcntl.flock(root, fcntl.LOCK_EX)
            if os.fstat(root).st_mode & 0o077:
                raise ValueError('adaptive_unsafe_root')
            yield root
        finally:
            os.close(root)

    def _load(self, root, pinned=None):
        files = set(os.listdir(root)) - {'head'}
        head = cursor = _read(root, 'head')
        items = []
        while cursor != self.binding:
            if (not isinstance(cursor, str) or not re.fullmatch('[a-f0-9]{64}', cursor)
                    or cursor not in files or len(items) >= 1024):
                raise ValueError('adaptive_chain_mismatch')
            files.remove(cursor)
            item = _read(root, cursor)
            if digest(item) != cursor or item['binding'] != self.binding:
                raise ValueError('adaptive_digest_mismatch')
            items.append(item)
            cursor = item['previous']
        if pinned is not None and pinned != head:
            raise ValueError('adaptive_archive_head_mismatch')
        if files and (pinned is None or any(name != 'pending' and not re.fullmatch('[a-f0-9]{64}', name)
                                           for name in files)):
            raise ValueError('adaptive_ambiguous_checkpoint')
        items.reverse()
        return head, items

    def committed(self, pinned):
        """Only a fenced, externally pinned archive may ignore unpublished successors."""
        with self._lock() as root:
            _, items = self._load(root, pinned)
            return [item['record'] for item in items]

    def load(self):
        with self._lock() as root:
            head, items = self._load(root)
            return head, [item['record'] for item in items]

    def append(self, expected_head, record):
        item = dict(binding=self.binding, previous=expected_head, record=record)
        successor = digest(item)
        with self._lock() as root:
            head, items = self._load(root)
            if head != expected_head:
                if head == successor:
                    return head
                raise ValueError('adaptive_stale_writer')
            if len(items) >= 1024:
                raise ValueError('adaptive_ledger_full')
            _write(root, successor, item)
            _write(root, 'pending', successor)
            os.replace('pending', 'head', src_dir_fd=root, dst_dir_fd=root)
            os.fsync(root)
            return successor
