import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const schema = `
  CREATE TABLE web_policy (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema_version INTEGER NOT NULL CHECK(schema_version=1),
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), mode TEXT NOT NULL CHECK(mode IN ('ask_once','allow_all')),
    revision INTEGER NOT NULL CHECK(revision>=0), changed_utc TEXT NOT NULL
  ) STRICT;
  INSERT INTO web_policy VALUES(1,1,0,'ask_once',0,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
  CREATE TABLE approved_hosts (
    host TEXT PRIMARY KEY, approved_utc TEXT NOT NULL, operator_id TEXT NOT NULL, approval_revision INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE domain_prompts (
    id TEXT PRIMARY KEY, host TEXT NOT NULL, revision INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','expired','approved','denied')), expires_ms INTEGER NOT NULL,
    origin_pid INTEGER NOT NULL CHECK(origin_pid>0)
  ) STRICT;
  CREATE UNIQUE INDEX one_pending ON domain_prompts(host,revision) WHERE state='pending';
  CREATE TABLE domain_waiters (
    prompt_id TEXT NOT NULL REFERENCES domain_prompts(id), run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    request_id TEXT NOT NULL, profile TEXT NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY(prompt_id,run_id,attempt_id,request_id)
  ) STRICT;
  CREATE TABLE domain_denials (host TEXT NOT NULL, run_id TEXT NOT NULL, PRIMARY KEY(host,run_id)) STRICT;
  PRAGMA user_version=1;
`;

function privateEntry(path: string, directory = false): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0 ||
      (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1)) {
    throw new Error('unsafe web policy storage');
  }
  return true;
}

/** Only the local startup path may initialize an absent store. Never repair an existing file. */
export function withPolicyStore<T>(dir: string, access: 'startup' | 'write' | 'read',
  work: (db: DatabaseSync) => T): T | undefined {
  if (!isAbsolute(dir) || dir.split('/').includes('..')) throw new Error('absolute agent directory required');
  // Darwin's system temporary directories live beneath these fixed aliases.
  if (process.platform === 'darwin' && /^\/(tmp|var)\//.test(dir)) dir = '/private' + dir;
  if (!privateEntry(dir, true)) {
    if (access === 'read') return undefined;
    if (access !== 'startup') throw new Error('missing agent directory');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    privateEntry(dir, true);
  }
  if (realpathSync(dir) !== resolve(dir)) throw new Error('symlink in agent directory');
  const path = join(dir, 'wave-capabilities.sqlite');
  const exists = privateEntry(path);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (privateEntry(path + suffix) && !exists) throw new Error('orphan web policy journal');
  }
  if (!exists) {
    if (access === 'read') return undefined;
    if (access !== 'startup') throw new Error('missing web policy');
    closeSync(openSync(path, 'wx', 0o600));
  }
  const db = new DatabaseSync(path, { readOnly: access === 'read' });
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
    db.exec(access === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    if (!exists) db.exec(schema);
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
        db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') {
      throw new Error('unsupported or corrupt web policy');
    }
    // quick_check alone accepts a dropped table. Validate even on allow_all paths
    // which otherwise never consult the list or prompt queue.
    db.prepare(`SELECT p.changed_utc, h.host, h.approved_utc, h.operator_id, h.approval_revision,
      q.id, q.host, q.revision, q.state, q.expires_ms, q.origin_pid, w.prompt_id, w.run_id, w.attempt_id,
      w.request_id, w.profile, w.reason, d.host, d.run_id FROM web_policy p, approved_hosts h,
      domain_prompts q INDEXED BY one_pending, domain_waiters w, domain_denials d
      WHERE q.state='pending' LIMIT 0`);
    const result = work(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close(); // rolls back on any failure
  }
}
