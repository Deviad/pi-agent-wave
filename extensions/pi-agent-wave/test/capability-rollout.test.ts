import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ActionStore } from '../lib/action-store.ts';
import { CapabilityRollout, rolloutCapabilities } from '../lib/capability-rollout.ts';
import { readWebPolicy, WebPolicyWriter } from '../lib/web-policy.ts';

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wave-rollout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  CapabilityRollout.setup(dir);
  return dir;
}

const noop = () => {};

test('M29: restart never replaces lost inventory, even if web policy was recreated', t => {
  const dir = home(t);
  const host = new CapabilityRollout(dir, noop);
  host.enable('actions');
  host.activate('run', 'actions', 2);
  assert.throws(() => CapabilityRollout.setup(dir), /already exists/);
  assert.throws(() => host.assertCompatible(1), /incompatible/);
  const path = join(dir, 'wave-capabilities.sqlite');
  rmSync(path);
  assert.throws(() => new CapabilityRollout(dir, noop), /missing rollout state/);
  assert.equal(existsSync(path), false);
  new WebPolicyWriter(dir).change(0, { kind: 'enable' });
  assert.throws(() => new CapabilityRollout(dir, noop), /no such table: rollout_switches/);
});

test('M29: existing web consent is not rollout consent; switches persist only in this home', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policy = new WebPolicyWriter(dir).change(0, { kind: 'enable' });
  CapabilityRollout.setup(dir);
  const host = new CapabilityRollout(dir, noop);
  for (const key of rolloutCapabilities) assert.equal(host.enabled(key), false);
  host.enable('gateway');
  const restart = new CapabilityRollout(dir, noop);
  assert.equal(restart.enabled('gateway'), true);
  assert.equal(restart.enabled('actions'), false);
  assert.equal(new CapabilityRollout(home(t), noop).enabled('gateway'), false);
  assert.deepEqual(readWebPolicy(dir), policy);
  assert.equal(statSync(join(dir, 'wave-capabilities.sqlite')).mode & 0o077, 0);
});

test('M29: disable commits before revocation, never resurrects old sessions or clears format pins', t => {
  const dir = home(t);
  const reader = new CapabilityRollout(dir, noop);
  const closed: string[] = [];
  const host = new CapabilityRollout(dir, key => {
    assert.equal(reader.enabled(key), false);
    closed.push(key);
  });
  assert.throws(() => host.activate('run1', 'actions', 2), /disabled/);
  host.enable('actions');
  host.enable('browser');
  host.activate('run1', 'actions', 2);
  host.activate('run2', 'browser', 1);
  reader.activate('run2', 'browser', 1); // same pin is idempotent
  assert.equal(reader.active('run1', 'actions'), true);
  assert.throws(() => host.activate('run1', 'actions', 1), /conflict/);
  host.disable('actions');
  assert.deepEqual(closed, ['actions']);
  assert.equal(reader.active('run2', 'browser'), true);
  const restart = new CapabilityRollout(dir, noop);
  assert.equal(restart.enabled('actions'), false);
  assert.throws(() => restart.assertCompatible(1), /incompatible/);
  restart.assertCompatible(2);
  restart.enable('actions');
  assert.equal(reader.active('run1', 'actions'), false);
  assert.throws(() => restart.activate('run1', 'actions', 2), /conflict/);
  restart.cleanup('run1');
  restart.assertCompatible(1);
  assert.throws(() => restart.assertCompatible(0), /incompatible/);
  restart.cleanup('run2');
  restart.assertCompatible(0);
});

test('M29: old runs have no implicit access; cleanup preserves ambiguous receipts and replay guard', t => {
  const dir = home(t);
  const path = join(dir, 'receipts.sqlite');
  const actions = new ActionStore(path);
  const digest = 'a'.repeat(64);
  actions.prepare({ id: 'old', intentId: 'original', digest, expires: 100 }, 1);
  actions.approve('old', digest, 2);
  actions.claim('old', digest, 3);
  actions.close();
  const host = new CapabilityRollout(dir, noop);
  host.enable('actions');
  assert.equal(host.active('old', 'actions'), false);
  host.disable('actions');
  host.cleanup('old');
  const replay = new ActionStore(path);
  try {
    assert.equal(replay.status('old'), 'unknown');
    assert.throws(() => replay.claim('old', digest, 4), /refused/);
  } finally { replay.close(); }
});

test('M29: malformed inputs, unsafe storage and missing active inventory fail closed', t => {
  const dir = home(t);
  const host = new CapabilityRollout(dir, noop);
  host.enable('workspace');
  assert.throws(() => host.activate('', 'workspace', 1));
  assert.throws(() => host.activate('run', 'workspace', 0));
  assert.throws(() => host.assertCompatible(NaN));
  const path = join(dir, 'wave-capabilities.sqlite');
  chmodSync(path, 0o644);
  assert.throws(() => host.enabled('workspace'));
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try { db.exec('DROP TABLE rollout_active'); } finally { db.close(); }
  assert.throws(() => new CapabilityRollout(dir, noop));
  assert.throws(() => host.assertCompatible(1));
});

test('M29: revocation failure cannot roll back disable; newer or absent state blocks use', t => {
  const dir = home(t);
  const host = new CapabilityRollout(dir, () => { throw new Error('close failed'); });
  host.enable('gateway');
  host.activate('run', 'gateway', 1);
  assert.throws(() => host.disable('gateway'), /close failed/);
  assert.equal(host.active('run', 'gateway'), false);
  const path = join(dir, 'wave-capabilities.sqlite');
  const db = new DatabaseSync(path);
  try { db.exec("INSERT INTO rollout_switches VALUES ('future',1,0,0)"); } finally { db.close(); }
  assert.throws(() => new CapabilityRollout(dir, noop), /unsupported/);
  rmSync(path);
  assert.throws(() => host.assertCompatible(0), /missing/);
});
