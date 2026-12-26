"""Trusted broker only. Create once in private run storage; replacements must reopen."""
import json
import os
import re
import secrets
import sqlite3
import stat
from contextlib import contextmanager
from pathlib import Path


def _limits(values):
    if not isinstance(values, dict) or not values or not all(
            isinstance(key, str) and key and type(n) is int and 0 <= n < 2**63
            for key, n in values.items()):
        raise ValueError('invalid budget limits')
    return json.dumps(values, sort_keys=True)


def _private(path, directory=False):
    try:
        info = path.lstat()
    except FileNotFoundError as exc:
        raise ValueError('missing budget storage') from exc
    expected = stat.S_IFDIR | 0o700 if directory else stat.S_IFREG | 0o600
    if info.st_uid != os.getuid() or info.st_mode != expected or (not directory and info.st_nlink != 1):
        raise ValueError('unsafe budget storage')


class BudgetLedger:
    def __init__(self, path, run, attempt, run_limits, attempt_limits, *, create=False):
        self._path = Path(path).absolute()
        if not all(isinstance(s, str) and s.strip() for s in (run, attempt)):
            raise ValueError('invalid budget identity')
        self._run = run
        self._attempt = attempt
        self._run_limits = _limits(run_limits)
        self._attempt_limits = _limits(attempt_limits)
        if run_limits.keys() != attempt_limits.keys():
            raise ValueError('budget kinds mismatch')
        _private(self._path.parent, directory=True)
        if create:
            os.close(os.open(self._path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        with self._transaction(create=create) as db:
            if 'service' in attempt_limits:
                first = db.execute('SELECT ceilings FROM attempts LIMIT 1').fetchone()
                if first and json.loads(first[0])['service'] != attempt_limits['service']:
                    raise ValueError('service budget mismatch')
            db.execute('INSERT OR IGNORE INTO attempts VALUES (?, ?)', (attempt, self._attempt_limits))
            self._check_attempt(db)

    @property
    def run(self):
        return self._run

    @property
    def attempt(self):
        return self._attempt

    def bind_service(self, operation, epoch, binding, replaces):
        """Append only; latest registration for each operation owns its service."""
        with self._transaction() as db:
            self._check_attempt(db)
            current = db.execute('SELECT attempt, binding FROM sessions WHERE operation=? ORDER BY rowid DESC LIMIT 1',
                                 (operation,)).fetchone()
            if current == (self.attempt, binding) and replaces is None:
                return
            if (current[0] if current else None) != replaces:
                raise ValueError('service replacement mismatch')
            try:
                db.execute('INSERT INTO sessions VALUES (?, ?, ?, ?)', (operation, self.attempt, epoch, binding))
            except sqlite3.IntegrityError as exc:
                raise ValueError('service identity already bound') from exc

    def require_current(self):
        with self._transaction() as db:
            self._check_attempt(db)

    def _check_attempt(self, db):
        if db.execute('''SELECT 1 FROM sessions old JOIN sessions newer ON old.operation=newer.operation
                         WHERE old.attempt=? AND old.rowid<newer.rowid''', (self.attempt,)).fetchone():
            raise ValueError('retired service attempt')
        if db.execute('SELECT ceilings FROM attempts WHERE attempt=?', (self.attempt,)).fetchone() != (self._attempt_limits,):
            raise ValueError('attempt budget mismatch')

    @contextmanager
    def _transaction(self, *, create=False):
        _private(self._path.parent, directory=True)
        _private(self._path)
        db = sqlite3.connect(self._path.as_uri() + '?mode=rw', uri=True, isolation_level=None)
        try:
            db.execute('PRAGMA synchronous=FULL')
            db.execute('BEGIN IMMEDIATE')
            if create:
                db.execute('CREATE TABLE binding(run TEXT PRIMARY KEY, ceilings TEXT NOT NULL)')
                db.execute('INSERT INTO binding VALUES (?, ?)', (self.run, self._run_limits))
                db.execute('CREATE TABLE attempts(attempt TEXT PRIMARY KEY, ceilings TEXT NOT NULL)')
                db.execute('''CREATE TABLE sessions(operation TEXT, attempt TEXT PRIMARY KEY,
                              epoch TEXT UNIQUE, binding TEXT NOT NULL)''')
                db.execute('''CREATE TABLE claims(
                    attempt TEXT, id TEXT, kind TEXT, maximum INTEGER, digest TEXT,
                    token TEXT UNIQUE, actual INTEGER, reply TEXT, PRIMARY KEY(attempt, id))''')
            if db.execute('SELECT * FROM binding').fetchall() != [(self.run, self._run_limits)]:
                raise ValueError('run budget mismatch')
            yield db
            db.commit()
        finally:
            db.close()

    def _remaining(self, db):
        self._check_attempt(db)
        run = json.loads(self._run_limits)
        attempt = json.loads(self._attempt_limits)
        if 'service' in attempt:
            attempt['service'] = min(32, attempt['service'])
        for kind, total, local in db.execute('''SELECT kind, SUM(COALESCE(actual, maximum)),
                SUM(CASE WHEN attempt=? THEN COALESCE(actual, maximum) ELSE 0 END)
                FROM claims GROUP BY kind''', (self.attempt,)):
            run[kind] -= total
            attempt[kind] -= local
        return {key: min(n, attempt[key]) for key, n in run.items()}

    def remaining(self):
        with self._transaction() as db:
            return self._remaining(db)

    def reserve(self, request_id, kind, maximum):
        token, _ = self.claim(request_id, kind, maximum, '')
        return token

    def claim(self, request_id, kind, maximum, digest):
        """Return (new token, None) or (None, committed reply); never reissue a token."""
        if (not isinstance(request_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', request_id)
                or not isinstance(kind, str) or type(maximum) is not int or maximum <= 0
                or not isinstance(digest, str)):
            raise ValueError('invalid budget request')
        with self._transaction() as db:
            remaining = self._remaining(db)
            row = db.execute('SELECT kind, maximum, digest, reply FROM claims WHERE attempt=? AND id=?',
                             (self.attempt, request_id)).fetchone()
            if row:
                if row[:3] != (kind, maximum, digest):
                    raise ValueError('request_conflict')
                if row[3] is None:
                    raise ValueError('outcome_unknown')
                return None, row[3]
            if maximum > remaining.get(kind, 0):
                raise ValueError('budget_exhausted')
            token = secrets.token_hex(32)
            db.execute('INSERT INTO claims VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)',
                       (self.attempt, request_id, kind, maximum, digest, token))
            return token, None

    def finish(self, reservation, actual, *, reply=None):
        with self._transaction() as db:
            self._check_attempt(db)
            row = db.execute('SELECT maximum, actual, reply FROM claims WHERE attempt=? AND token=?',
                             (self.attempt, reservation)).fetchone()
            if not row or type(actual) is not int or not 0 <= actual <= row[0]:
                raise ValueError('invalid budget settlement')
            if row[1] is not None and row[1:] != (actual, reply):
                raise ValueError('request_conflict')
            db.execute('UPDATE claims SET actual=?, reply=? WHERE token=?', (actual, reply, reservation))
