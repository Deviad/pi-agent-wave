import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claimSources } from '../lib/collection-grant.ts';
import { sourceProfile } from '../lib/collection-profile.ts';
import { PublicGateway } from '../lib/public-gateway.ts';
import { collectionGuard } from '../lib/collection-policy.ts';
import { readWebPolicy, WebPolicyWriter } from '../lib/web-policy.ts';

const host = 'catalog.example';
const origin = `https://${host}`;
function fixture(t: TestContext, graph: 'research' | 'operations' = 'research') {
	const agent = mkdtempSync(join(tmpdir(), 'wave-collection-policy-'));
	t.after(() => rmSync(agent, { recursive: true, force: true }));
	const dir = join(agent, 'wave-sources');
	mkdirSync(dir, { mode: 0o700 });
	const runId = `run_${randomUUID()}`;
	const run = { graph, story: 'story', task: 'Compare' };
	const profile = { key: 'catalog', origin, route: '/items', mode: 'json', fields: { id: 'id' },
		itemKey: 'id', pageKey: 'page', freshnessMs: 60000 };
	const text = JSON.stringify({ version: 1, ...run, profiles: [profile], expiresUtc: new Date(Date.now() + 60000).toISOString() });
	const digest = createHash('sha256').update(text).digest('hex');
	const path = join(dir, `${digest}.json`);
	writeFileSync(path, text, { mode: 0o600 });
	claimSources(agent, digest, runId, run);
	function guard(source = profile.key, kind = graph, id = runId) {
		const result = collectionGuard(agent, digest, id, kind, source);
		t.after(result.close);
		return result;
	}
	function enable() {
		const writer = new WebPolicyWriter(agent);
		writer.change(0, { kind: 'enable' });
		return writer;
	}
	return { agent, guard, enable, path, profile };
}

test('missing or unknown policy denies without creating a store or requesting approval', t => {
	const { agent, guard, enable } = fixture(t);
	assert.equal(guard().check(origin), false);
	assert.equal(existsSync(join(agent, 'wave-capabilities.sqlite')), false);
	const writer = enable();
	writer.change(1, { kind: 'add', host: 'other.example' });
	assert.equal(guard().check(origin), false);
	assert.deepEqual(readWebPolicy(agent).pending, []);
});

test('unknown host is denied before gateway resolution', async t => {
	const { enable, guard, profile } = fixture(t);
	enable();
	const active = guard();
	const resolve = t.mock.fn(async () => []);
	const gateway = new PublicGateway({
		profiles: [sourceProfile(profile)], deadline: Date.now() + 30000,
		authorize: (_, href) => active.check(href), resolve,
		transport: async () => assert.fail('unexpected transport'),
	});
	await assert.rejects(gateway.read({ source: profile.key, page: 1 }), /denied/);
	assert.equal(resolve.mock.callCount(), 0);
});

test('open policy still binds exact HTTPS origin, source, graph and claimed run', t => {
	const { guard, enable } = fixture(t, 'operations');
	enable().change(1, { kind: 'mode', mode: 'allow_all', confirmed: true });
	for (const invalid of [guard('other'), guard('catalog', 'research'), guard('catalog', 'operations', `run_${randomUUID()}`)]) {
		assert.equal(invalid.check(origin), false);
	}
	const { check } = guard();
	for (const href of ['bad', `http://${host}`, `${origin}:8443/`, `${origin}.evil.example`, `https://sub.${host}`,
		`https://user@${host}`, `blob:${origin}/id`, 'https://catalog%2eexample', 'https://catalog.\nexample']) {
		assert.equal(check(href), false, href);
	}
	assert.equal(check(`${origin}/items?page=1`), true);
});

test('revision changes abort in flight even when the host remains allowed', t => {
	t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
	const { guard, enable } = fixture(t);
	const writer = enable();
	writer.change(1, { kind: 'add', host });
	const active = guard();
	assert.equal(active.check(origin), true);
	writer.change(2, { kind: 'add', host: 'other.example' });
	t.mock.timers.tick(1000);
	assert.equal(active.signal.aborted, true);
	assert.equal(active.check(origin), false);
	const next = guard();
	writer.change(3, { kind: 'disable' });
	assert.equal(next.check(origin), false);
	assert.equal(next.signal.aborted, true);
});

test('grant loss and expiry take effect before the next poll; close is terminal', t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const { path, guard, enable } = fixture(t);
	enable().change(1, { kind: 'add', host });
	const closed = guard();
	closed.close(); closed.close();
	assert.equal(closed.signal.aborted, true);
	assert.equal(closed.check(origin), false);
	const expired = guard();
	const revoked = guard();
	const now = Date.now();
	t.mock.timers.tick(60000);
	assert.equal(expired.check(origin), false);
	t.mock.timers.setTime(now);
	assert.equal(expired.check(origin), false);
	assert.equal(revoked.check(origin), true);
	rmSync(path);
	assert.equal(revoked.check(origin), false);
	assert.equal(revoked.signal.aborted, true);
});
