import type { DatabaseSync } from 'node:sqlite';
import { withPolicyStore } from './web-policy-store.ts';

export const rolloutCapabilities = Object.freeze([
  'readableInputs', 'workspace', 'policyUI', 'gateway', 'browser', 'actions', 'mcp', 'sharing',
] as const);
type Capability = typeof rolloutCapabilities[number];

function initialize(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'rollout_*'").get()) {
    throw new Error('rollout state already exists');
  }
  db.exec(`CREATE TABLE rollout_switches (
    capability TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version=1),
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), epoch INTEGER NOT NULL CHECK(epoch>=0)
  ) STRICT;
  CREATE TABLE rollout_active (
    run TEXT NOT NULL, capability TEXT NOT NULL REFERENCES rollout_switches(capability),
    format INTEGER NOT NULL CHECK(format>0), epoch INTEGER NOT NULL CHECK(epoch>=0),
    PRIMARY KEY(run,capability)
  ) STRICT;`);
  const insert = db.prepare('INSERT INTO rollout_switches VALUES (?,1,0,0)');
  for (const key of rolloutCapabilities) insert.run(key);
}

function checkRun(run: string) {
  if (typeof run !== 'string' || !/^[\w.:-]{1,256}$/.test(run)) throw new Error('invalid rollout run');
}

/** Trusted local host only. Availability is never an attachment, approval or action grant.
 * The host must recheck active at use and revoke sessions/close connections on disable. */
export class CapabilityRollout {
  private readonly dir: string;
  private readonly revoke: (key: Capability) => void;

  /** First installation only. Never use as a fallback for a failed restart. */
  static setup(dir: string) {
    withPolicyStore(dir, 'startup', initialize);
  }

  constructor(dir: string, revoke: (key: Capability) => void) {
    this.dir = dir;
    this.revoke = revoke;
    this.transaction('read', () => undefined);
  }

  private transaction<T>(access: 'read' | 'write', work: (db: DatabaseSync) => T): T {
    const result = withPolicyStore(this.dir, access, db => {
      const rows = db.prepare('SELECT capability, version FROM rollout_switches').all();
      if (rows.length !== rolloutCapabilities.length || !rolloutCapabilities.every(key =>
        rows.some(row => row.capability === key && row.version === 1))) {
        throw new Error('unsupported rollout state');
      }
      db.prepare('SELECT run, capability, format, epoch FROM rollout_active LIMIT 0');
      return { value: work(db) };
    });
    if (!result) throw new Error('missing rollout state');
    return result.value;
  }

  enabled(key: Capability) {
    return this.transaction('read', db =>
      db.prepare('SELECT enabled FROM rollout_switches WHERE capability=?').get(key)?.enabled === 1);
  }

  enable(key: Capability) {
    this.transaction('write', db => {
      if (!db.prepare('UPDATE rollout_switches SET enabled=1 WHERE capability=?').run(key).changes) {
        throw new Error('unknown capability');
      }
    });
  }

  disable(key: Capability) {
    this.transaction('write', db => {
      if (!db.prepare('UPDATE rollout_switches SET enabled=0, epoch=epoch+1 WHERE capability=?').run(key).changes) {
        throw new Error('unknown capability');
      }
    });
    this.revoke(key);
  }

  activate(run: string, key: Capability, format: number) {
    checkRun(run);
    if (!Number.isSafeInteger(format) || format < 1) throw new Error('invalid rollout format');
    this.transaction('write', db => {
      const row = db.prepare('SELECT epoch FROM rollout_switches WHERE capability=? AND enabled=1').get(key);
      if (!row) throw new Error('capability disabled');
      const pin = db.prepare('SELECT format, epoch FROM rollout_active WHERE run=? AND capability=?').get(run, key);
      if (pin) {
        if (pin.format !== format || pin.epoch !== row.epoch) throw new Error('rollout pin conflict');
        return;
      }
      db.prepare('INSERT INTO rollout_active VALUES (?,?,?,?)').run(run, key, format, row.epoch);
    });
  }

  active(run: string, key: Capability) {
    checkRun(run);
    return this.transaction('read', db => !!db.prepare(`SELECT 1 FROM rollout_active
      JOIN rollout_switches USING(capability,epoch) WHERE run=? AND capability=? AND enabled=1`).get(run, key));
  }

  /** Check before restart or downgrade, even for disabled capabilities. Zero means legacy. */
  assertCompatible(maxFormat: number) {
    if (!Number.isSafeInteger(maxFormat) || maxFormat < 0) throw new Error('invalid rollout format');
    this.transaction('read', db => {
      if (db.prepare('SELECT 1 FROM rollout_active WHERE format>? LIMIT 1').get(maxFormat)) {
        throw new Error('incompatible active rollout format');
      }
    });
  }

  /** Only after the host has disposed the run's transient resources. */
  cleanup(run: string) {
    checkRun(run);
    this.transaction('write', db => db.prepare('DELETE FROM rollout_active WHERE run=?').run(run));
  }
}
