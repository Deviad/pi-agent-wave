"""Attempt-local journal. Only the broker launches; only collection resolves."""
import fcntl
import hashlib
import json
import sqlite3
from contextlib import closing


def digest(binding, payload):
    return hashlib.sha256((binding + '\0' + payload).encode()).hexdigest()


def recover(path, request, launch, verify, cancelled=lambda: False):
    binding = digest('vm-v3-authenticated', json.dumps(request, sort_keys=True))
    with path.with_suffix('.lock').open('a') as lock, closing(sqlite3.connect(path)) as db:
        fcntl.flock(lock, fcntl.LOCK_EX)
        db.execute('PRAGMA synchronous=FULL')
        db.execute('CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT, '
                   'phase TEXT, tree TEXT, checksum TEXT, tries INTEGER, result TEXT, proof TEXT)')
        row = db.execute('SELECT binding, phase, tree, checksum, tries, result, proof FROM fixture').fetchone()
        if row and row[0] != binding:
            raise ValueError('request binding changed')
        if cancelled() or (row and row[1] == 'cancelled'):
            with db:
                db.execute("INSERT INTO fixture(id,binding,phase) VALUES(1,?,'cancelled') "
                           "ON CONFLICT(id) DO UPDATE SET phase='cancelled' WHERE phase!='resolved'", (binding,))
            raise ValueError('cancelled')
        if row is None:
            if launch is None:
                raise ValueError('no stopped inventory')
            with db:
                db.execute("INSERT INTO fixture(id,binding,phase,tries) VALUES(1,?,'claimed',0)", (binding,))
            tree = json.dumps(launch(), sort_keys=True)
            checksum = digest(binding, tree)
            with db:
                db.execute("UPDATE fixture SET phase='stopped',tree=?,checksum=?", (tree, checksum))
            tries = 0
        else:
            _, phase, tree, checksum, tries, result, proof = row
            if phase not in ('stopped', 'resolved'):
                raise ValueError('ambiguous worker launch')
            if phase == 'resolved':
                if proof != digest(binding + checksum, result):
                    raise ValueError('invalid result digest')
                return json.loads(result)
            if checksum != digest(binding, tree):
                raise ValueError('invalid tree digest')
        if verify is None:
            return None
        while tries < 2:
            if cancelled():
                with db:
                    db.execute("UPDATE fixture SET phase='cancelled'")
                raise ValueError('cancelled')
            tries += 1
            with db:
                db.execute('UPDATE fixture SET tries=?', (tries,))
            try:
                result = json.dumps(verify(json.loads(tree)), sort_keys=True)
            except TimeoutError:
                continue
            if cancelled():
                with db:
                    db.execute("UPDATE fixture SET phase='cancelled'")
                raise ValueError('cancelled')
            with db:
                db.execute("UPDATE fixture SET phase='resolved',result=?,proof=?,tree=NULL",
                           (result, digest(binding + checksum, result)))
            return json.loads(result)
        raise ValueError('verifier retry exhausted')
