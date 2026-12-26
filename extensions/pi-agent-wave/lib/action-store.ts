import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type ActionOutcome = 'confirmed' | 'rejected_by_recipient' | 'not_sent' | 'unknown';
export type ActionStatus = 'prepared' | 'approved' | 'claimed' | 'denied' | 'expired' | 'revoked' | ActionOutcome;
type Binding = { id: string; intentId: string; digest: string; expires: number };

function privateEntry(path: string, directory = false): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0 ||
      (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1)) {
    throw new Error('unsafe action storage');
  }
  return true;
}

function openPrivate(path: string) {
  if (process.platform === 'darwin' && /^\/(tmp|var)\//.test(path)) path = '/private' + path;
  const dir = dirname(path);
  if (!isAbsolute(path) || path !== resolve(path) || !privateEntry(dir, true) || realpathSync(dir) !== dir) {
    throw new Error('private absolute action directory required');
  }
  const exists = privateEntry(path);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (privateEntry(path + suffix) && !exists) throw new Error('orphan action journal');
  }
  if (!exists) closeSync(openSync(path, 'wx', 0o600));
  return new DatabaseSync(path);
}

function timestamp(ms: number) {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error('invalid action time');
  return ms;
}

/** Host only. One unresolved send blocks all intents, even across graph attempts. */
export class ActionStore {
  private readonly db: DatabaseSync;
  private readonly owner = randomUUID();
  private closed = false;

  constructor(path: string) {
    this.db = openPrivate(path);
    try {
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS actions (
          id TEXT PRIMARY KEY, intent TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, expires INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('prepared','approved','claimed','denied','revoked','expired',
            'confirmed','rejected_by_recipient','not_sent','unknown')),
          owner TEXT, pid INTEGER, reconciled INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS unresolved_send ON actions((1))
          WHERE state='claimed' OR (state='unknown' AND reconciled=0);`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  // Opening a second connection is not proof of a crash. Uncertain liveness keeps the guard locked.
  private recover() {
    const row = this.db.prepare("SELECT pid FROM actions WHERE state='claimed'").get();
    if (!row || typeof row.pid !== 'number' || row.pid === process.pid) return;
    try {
      process.kill(row.pid, 0);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
        this.db.exec("UPDATE actions SET state='unknown', owner=NULL, pid=NULL WHERE state='claimed'");
      }
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.recover();
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private mutate(change: () => number | bigint) {
    // Commit expiration or crash recovery even when the requested transition lost the CAS.
    if (this.transaction(change) !== 1) throw new Error('action transition refused');
  }

  prepare({ id, intentId, digest, expires }: Binding, now: number) {
    if (![id, intentId].every(value => typeof value === 'string' && /^[\w.:-]{1,256}$/.test(value)) ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || timestamp(expires) <= timestamp(now) ||
        expires - now > 300_000) throw new Error('invalid action binding');
    this.mutate(() => this.db.prepare(`INSERT INTO actions(id,intent,digest,expires,state)
      SELECT ?,?,?,?,'prepared' WHERE NOT EXISTS (SELECT 1 FROM actions
        WHERE state='claimed' OR (state='unknown' AND reconciled=0))`).run(id, intentId, digest, expires).changes);
  }

  private advance(id: string, digest: string, now: number, claim: boolean) {
    this.mutate(() => {
      this.db.prepare(`UPDATE actions SET state='expired' WHERE id=? AND state IN ('prepared','approved')
        AND expires<=?`).run(id, timestamp(now));
      return this.db.prepare(`UPDATE actions SET state=?, owner=?, pid=? WHERE id=? AND digest=? AND state=?
        AND expires>? AND NOT EXISTS (SELECT 1 FROM actions WHERE state='claimed' OR (state='unknown' AND reconciled=0))`)
        .run(claim ? 'claimed' : 'approved', claim ? this.owner : null, claim ? process.pid : null,
          id, digest, claim ? 'approved' : 'prepared', now).changes;
    });
  }

  approve(id: string, digest: string, now: number) { this.advance(id, digest, now, false); }
  claim(id: string, digest: string, now: number) { this.advance(id, digest, now, true); }

  deny(id: string) {
    this.mutate(() => this.db.prepare(`UPDATE actions SET state=CASE state WHEN 'prepared' THEN 'denied' ELSE 'revoked' END
      WHERE id=? AND state IN ('prepared','approved')`).run(id).changes);
  }

  finish(id: string, outcome: ActionOutcome) {
    if (!['confirmed', 'rejected_by_recipient', 'not_sent', 'unknown'].includes(outcome)) throw new Error('invalid action outcome');
    this.mutate(() => this.db.prepare(`UPDATE actions SET state=?, owner=NULL, pid=NULL
      WHERE id=? AND state='claimed' AND owner=?`).run(outcome, id, this.owner).changes);
  }

  expire(id: string, now: number) {
    if (!this.closed) this.db.prepare(`UPDATE actions SET state='expired' WHERE id=? AND state IN ('prepared','approved')
      AND expires<=?`).run(id, timestamp(now));
  }

  status(id: string, now = Date.now()): ActionStatus | undefined {
    const state = this.transaction(() => {
      this.expire(id, now);
      return this.db.prepare('SELECT state FROM actions WHERE id=?').get(id)?.state;
    });
    switch (state) {
      case undefined: case 'prepared': case 'approved': case 'claimed': case 'denied': case 'revoked': case 'expired':
      case 'confirmed': case 'rejected_by_recipient': case 'not_sent': case 'unknown': return state;
      default: throw new Error('invalid action state');
    }
  }

  /** Operator acknowledgement releases the guard, never changes the receipt or re-arms this intent. */
  reconcile(id: string) {
    this.mutate(() => this.db.prepare(`UPDATE actions SET reconciled=1
      WHERE id=? AND state='unknown' AND reconciled=0`).run(id).changes);
  }

  close() {
    if (this.closed) return;
    this.transaction(() => this.db.prepare(`UPDATE actions SET state='unknown', owner=NULL, pid=NULL
      WHERE state='claimed' AND owner=?`).run(this.owner));
    this.db.close();
    this.closed = true;
  }
}
