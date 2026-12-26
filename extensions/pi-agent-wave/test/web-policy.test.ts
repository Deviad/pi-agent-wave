import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { canonicalWebHost, readWebPolicy, WebPolicyWriter } from '../lib/web-policy.ts';

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wave-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'wave-capabilities.sqlite') };
}
const request = { runId: 'run1', attemptId: 'a', requestId: 'q', profile: 'docs', reason: 'lookup' };
const host = 'docs.example.org';

test('strict exact IDNA host only', () => {
  assert.equal(canonicalWebHost('BÜCHER.Example.org.'), 'xn--bcher-kva.example.org');
  for (const bad of ['*.org', 'localhost', 'x.localhost', 'x.local', 'a.internal', '127.1', '0x7f.1',
    '[::1]', '123.456', 'a..org', 'a.org..', 'a.org:443', 'a.org/', 'a.org\\x', 'x@a.org',
    'a.org\n', 'a%2eorg', 'a。org', 'ａ.org', 'a\u200b.org', '-x.org', 'x-.org', 'xn--.org', 'xn--a.org', 'xn--ls8h.org', 'a.org.\u200d']) {
    assert.throws(() => canonicalWebHost(bad), bad);
  }
});

test('read-only first use, CAS, mode confirmation, persisted exact list and emergency disable', t => {
  const { dir, file } = home(t);
  assert.equal(readWebPolicy(dir).enabled, false);
  assert.equal(existsSync(file), false);
  const w = new WebPolicyWriter(dir);
  assert.equal(w.check(host, request, 0).decision, 'web_disabled');
  assert.equal(w.change(0, { kind: 'enable' }).mode, 'ask_once');
  assert.throws(() => w.change(0, { kind: 'disable' }), /stale/);
  w.change(1, { kind: 'add', host });
  assert.throws(() => w.change(2, { kind: 'mode', mode: 'allow_all' }), /confirm/);
  w.change(2, { kind: 'mode', mode: 'allow_all', confirmed: true });
  assert.equal(w.check('news.example.org', request, 3).decision, 'policy_allows');
  assert.deepEqual(readWebPolicy(dir).hosts, [host]);
  const restarted = new WebPolicyWriter(dir);
  assert.equal(readWebPolicy(dir).mode, 'allow_all');
  restarted.change(3, { kind: 'mode', mode: 'ask_once' });
  assert.equal(w.check(host, request, 4).decision, 'policy_allows');
  restarted.change(4, { kind: 'remove', host });
  assert.throws(() => w.check(host, request, 4), /stale/);
  assert.equal(w.check(host, request, 5).decision, 'domain_approval_required');
  restarted.change(5, { kind: 'disable' });
  assert.equal(w.check(host, request, 6).decision, 'web_disabled');
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('coalesced waiters, durable approval before notification and stale response rejection', t => {
  const { dir } = home(t);
  const w = new WebPolicyWriter(dir);
  w.change(0, { kind: 'enable' });
  const first = w.check(host, request, 1);
  assert.ok(first.promptId);
  const second = w.check('DOCS.example.org.', { ...request, runId: 'run2', attemptId: 'b' }, 1);
  assert.equal(first.promptId, second.promptId);
  w.check(host, request, 1);
  assert.equal(readWebPolicy(dir).pending[0]?.waiters.length, 2);
  let observed = false;
  w.subscribe(() => { observed = readWebPolicy(dir).hosts.includes(host); });
  assert.equal(w.resolve(1, first.promptId, 'approve').length, 2);
  assert.ok(observed);
  assert.throws(() => w.resolve(1, first.promptId, 'deny'), /stale/);
  assert.equal(new WebPolicyWriter(dir).check(host, request, 2).decision, 'policy_allows');
});

test('denial suppresses automatic repeats per run, operator retry, restart and deadline expire prompts', t => {
  const { dir } = home(t);
  let now = Date.now();
  const w = new WebPolicyWriter(dir, () => now);
  w.change(0, { kind: 'enable' });
  const p = w.check(host, request, 1);
  assert.ok(p.promptId);
  w.resolve(1, p.promptId, 'deny');
  assert.equal(w.check(host, { ...request, attemptId: 'b' }, 1).decision, 'domain_denied');
  assert.equal(w.check('sub.' + host, { ...request, requestId: 'other' }, 1).decision, 'domain_approval_required');
  w.retry(1, host, request.runId);
  const next = w.check(host, request, 1);
  assert.ok(next.promptId && next.promptId !== p.promptId);
  now += 3600_000;
  assert.throws(() => w.resolve(1, next.promptId, 'approve'), /expired|stale/);
  assert.equal(w.check('reset.example.org', request, 1).decision, 'domain_approval_required');
  w.change(1, { kind: 'enable' });
  now = Date.now();
  const source = new URL('../lib/web-policy.ts', import.meta.url).href;
  const fresh = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { WebPolicyWriter } from ${JSON.stringify(source)};
    const writer = new WebPolicyWriter(process.argv[1]);
    console.log(JSON.stringify(writer.check(${JSON.stringify(host)}, ${JSON.stringify(request)}, 2)));
  `, dir], { encoding: 'utf8' }));
  assert.ok(fresh.promptId);
  assert.throws(() => w.resolve(2, fresh.promptId, 'approve'), /stale/);
  const restarted = new WebPolicyWriter(dir);
  assert.deepEqual(readWebPolicy(dir).pending, []);
  assert.throws(() => restarted.resolve(2, fresh.promptId, 'approve'), /stale/);
  assert.deepEqual(readWebPolicy(dir).hosts, []);
});

test('a different policy mutation invalidates pending replies even with a refreshed revision', t => {
  const { dir } = home(t);
  const w = new WebPolicyWriter(dir);
  w.change(0, { kind: 'enable' });
  const p = w.check(host, request, 1);
  assert.ok(p.promptId);
  w.change(1, { kind: 'add', host: 'other.example.org' });
  assert.throws(() => w.resolve(2, p.promptId, 'approve'), /stale/);
  assert.deepEqual(readWebPolicy(dir).hosts, ['other.example.org']);
});

test('unsafe directory, symlinks, broad permissions, corrupt or incomplete stores never default open', t => {
  const { dir, file } = home(t);
  chmodSync(dir, 0o755);
  assert.throws(() => new WebPolicyWriter(dir));
  chmodSync(dir, 0o700);
  symlinkSync('missing', file);
  assert.throws(() => readWebPolicy(dir));
  rmSync(file);
  writeFileSync(file, 'invalid', { mode: 0o600 });
  assert.throws(() => new WebPolicyWriter(dir));
  rmSync(file);
  new WebPolicyWriter(dir);
  chmodSync(file, 0o644);
  assert.throws(() => readWebPolicy(dir));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  db.exec('DROP TABLE approved_hosts');
  db.close();
  assert.throws(() => new WebPolicyWriter(dir));
});

test('read-only view survives a competing writer; bounded lock failure never grants or mutates', t => {
  const { dir, file } = home(t);
  const w = new WebPolicyWriter(dir);
  w.change(0, { kind: 'enable' });
  const { promptId } = w.check(host, request, 1);
  assert.ok(promptId);
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const before = db.prepare('PRAGMA data_version').get();
    assert.equal(readWebPolicy(dir).pending[0]?.id, promptId);
    assert.throws(() => w.resolve(1, promptId, 'approve'), /locked/);
    db.exec('ROLLBACK');
    assert.deepEqual(db.prepare('PRAGMA data_version').get(), before);
    assert.deepEqual(readWebPolicy(dir).hosts, []);
  } finally {
    db.close();
  }
});

test('newer schema version blocks readers and writers', t => {
  const { dir, file } = home(t);
  new WebPolicyWriter(dir);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version=999');
  db.close();
  assert.throws(() => new WebPolicyWriter(dir));
  assert.throws(() => readWebPolicy(dir));
});
