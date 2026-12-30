"""One attempt's authenticated, single-use source validations."""
import hashlib
import os
import time


class Preflight:
    def __init__(self, path, attempt, boot, guard):
        self.path = path
        self.attempt = attempt
        self.boot = boot
        self.guard = guard
        self.permits = {}

    def require_unclaimed(self):
        for suffix in ('.execution', '.db'):
            try:
                self.path.with_suffix(suffix).lstat()
            except FileNotFoundError:
                continue
            except OSError:
                raise ValueError('source assignment changed') from None
            raise ValueError('source assignment changed')

    def debit(self, reason):
        self.require_unclaimed()
        try:
            with self.path.with_suffix('.correction').open('xb') as out:
                os.fchmod(out.fileno(), 0o600)
                out.write(reason.encode('ascii'))
                out.flush()
                os.fsync(out.fileno())
            directory = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        except OSError:
            raise ValueError('source correction unavailable') from None

    def validate(self, field, text, deadline):
        if self.guard:
            self.guard()
        self.require_unclaimed()
        if time.monotonic() >= deadline:
            raise ValueError('source validator unavailable')
        try:
            frame = self.boot(dict(kind='validate', text=text, field=field, attempt=self.attempt,
                                   work_deadline=int(deadline * 1e9)))
        except Exception:
            raise ValueError('source validator unavailable') from None
        if self.guard:
            self.guard()
        self.require_unclaimed()
        if (time.monotonic() >= deadline or not isinstance(frame, list) or len(frame) != 3
                or not all(type(n) is int and 0 <= n <= 16777216 for n in frame[1:])):
            raise ValueError('source validator unavailable')
        if frame == ['valid', 0, 0]:
            self.permits['check' if field == 'runCheck' else field] = hashlib.sha256(text.encode()).digest()
            return None
        if frame[0] != 'syntax':
            raise ValueError('source validator unavailable')
        return f'Python syntax error at line {frame[1]}, column {frame[2]}'

    def consume(self, field, text, attempt):
        self.require_unclaimed()
        if attempt != self.attempt or self.permits.pop(field, None) != hashlib.sha256(text.encode()).digest():
            raise ValueError('source assignment changed')
