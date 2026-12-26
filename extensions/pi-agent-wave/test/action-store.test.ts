import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ActionStore } from '../lib/action-store.ts';

const plan = { id: 'a', intentId: 'intent', digest: 'a'.repeat(64), expires: 100 };
const next = { ...plan, id: 'b', intentId: 'fresh' };
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wave-actions-'));
  const path = join(dir, 'actions.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function open() {
    const store = new ActionStore(path);
    t.after(() => store.close());
    return store;
  }
  return { path, open };
}

test('M25: only the claiming connection can finish; competing attempts and replay lose', t => {
  const { open, path } = fixture(t);
  const first = open();
  const input = { ...plan, payload: 'not-for-disk' };
  first.prepare(input, 1);
  assert.throws(() => first.claim('a', plan.digest, 2));
  first.approve('a', plan.digest, 2);
  first.claim('a', plan.digest, 3);
  const second = open();
  assert.equal(second.status('a'), 'claimed');
  assert.throws(() => second.claim('a', plan.digest, 3));
  assert.throws(() => second.finish('a', 'confirmed'));
  assert.throws(() => second.reconcile('a'));
  assert.throws(() => second.prepare(next, 4));
  assert.throws(() => first.deny('a'));
  first.finish('a', 'confirmed');
  assert.equal(second.status('a'), 'confirmed');
  assert.throws(() => first.finish('a', 'unknown'));
  assert.throws(() => second.prepare({ ...plan, id: 'retry' }, 5));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!readFileSync(path).includes('not-for-disk'));
  symlinkSync(path, path + '.link');
  assert.throws(() => new ActionStore(path + '.link'));
});

test('two processes racing for approval obtain one send permission', async t => {
  const { open, path } = fixture(t);
  const db = open();
  db.prepare(plan, 1);
  db.approve('a', plan.digest, 2);
  const module = new URL('../lib/action-store.ts', import.meta.url).href;
  function compete() {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
      `import { ActionStore } from ${JSON.stringify(module)};
       const db = new ActionStore(process.argv[1]);
       process.stdin.once('data', () => {
         try { db.claim('a', process.argv[2], 3); }
         catch (error) { if (error.message !== 'action transition refused') throw error; process.exit(2); }
         db.finish('a', 'confirmed'); db.close();
       }); console.log('ready');`, path, plan.digest]);
    const done = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    const ready = new Promise<void>(resolve => child.stdout.once('data', () => resolve()));
    return { child, done, ready: Promise.race([ready, done]) };
  }
  const attempts = [compete(), compete()];
  await Promise.all(attempts.map(a => a.ready));
  for (const attempt of attempts) attempt.child.stdin.end('go');
  assert.deepEqual((await Promise.all(attempts.map(a => a.done))).sort(), [0, 2]);
  assert.equal(db.status('a'), 'confirmed');
});

test('revocation and definite failure never re-arm old approval', t => {
  const db = fixture(t).open();
  assert.equal(db.status('a'), undefined);
  db.prepare(plan, 0);
  db.approve('a', plan.digest, 1);
  db.deny('a');
  assert.equal(db.status('a'), 'revoked');
  assert.throws(() => db.claim('a', plan.digest, 2));
  for (const outcome of ['not_sent', 'rejected_by_recipient'] as const) {
    db.prepare({ ...plan, id: outcome, intentId: outcome }, 1);
    db.approve(outcome, plan.digest, 2);
    db.claim(outcome, plan.digest, 3);
    db.finish(outcome, outcome);
    assert.equal(db.status(outcome), outcome);
    assert.throws(() => db.claim(outcome, plan.digest, 4));
  }
});

test('digest, decision and millisecond expiry are checked on both transitions', t => {
  const db = fixture(t).open();
  assert.throws(() => db.prepare(plan, 100));
  db.prepare(plan, 0);
  assert.throws(() => db.approve('a', 'b'.repeat(64), 1));
  db.deny('a');
  assert.equal(db.status('a'), 'denied');
  assert.throws(() => db.approve('a', plan.digest, 2));
  db.prepare(next, 1);
  db.approve('b', plan.digest, 2);
  assert.throws(() => db.claim('b', 'b'.repeat(64), 3));
  assert.throws(() => db.claim('b', plan.digest, 100));
  assert.equal(db.status('b'), 'expired');
  assert.throws(() => db.claim('b', plan.digest, 4));
  db.prepare({ ...plan, id: 'c', intentId: 'third' }, 0);
  assert.throws(() => db.approve('c', plan.digest, 100));
  assert.equal(db.status('c'), 'expired');
});

test('M26: process exit without finish requires manual reconciliation even on an already-open connection', t => {
  const { path, open } = fixture(t);
  const db = open();
  db.prepare(plan, 1);
  db.approve('a', plan.digest, 2);
  const module = new URL('../lib/action-store.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    `import { ActionStore } from ${JSON.stringify(module)};
     new ActionStore(process.argv[1]).claim('a', process.argv[2], 3); process.exit(0)`, path, plan.digest]);
  assert.equal(child.status, 0, child.stderr.toString());
  assert.equal(db.status('a'), 'unknown');
  assert.throws(() => open().prepare(next, 4));
  db.reconcile('a');
  assert.throws(() => db.reconcile('a'));
  assert.throws(() => db.claim('a', plan.digest, 5));
  db.prepare(next, 5);
});

test('unknown and abandoned claims also block previously approved attempts', t => {
  const { open } = fixture(t);
  const db = open();
  for (const p of [plan, next]) {
    db.prepare(p, 1);
    db.approve(p.id, p.digest, 2);
  }
  db.claim('a', plan.digest, 3);
  db.finish('a', 'unknown');
  assert.throws(() => db.claim('b', plan.digest, 4));
  db.reconcile('a');
  db.claim('b', plan.digest, 5);
  db.close();
  assert.equal(open().status('b'), 'unknown');
});
