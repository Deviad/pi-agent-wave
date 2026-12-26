import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { claimSources } from '../lib/collection-grant.ts';
import type { CollectionReply } from '../lib/collection-reader.ts';
import { readCollectionSnapshot } from '../lib/collection-snapshot.ts';
import type { TransportPort } from '../lib/public-gateway.ts';
import { WebPolicyWriter } from '../lib/web-policy.ts';

function fixture(t: TestContext, sources: { key: string; mode?: string; minNavigationIntervalMs?: number; pageKey?: string }[]) {
	const agent = mkdtempSync(join(tmpdir(), 'wave-snapshot-'));
	t.after(() => rmSync(agent, { recursive: true, force: true }));
	const dir = join(agent, 'wave-sources');
	mkdirSync(dir, { mode: 0o700 });
	const runId = `run_${randomUUID()}`;
	const run = { graph: 'operations', story: 'story', task: 'Compare' };
	const profiles = sources.map(source => ({ origin: `https://${source.key}.example`, route: '/items',
		mode: 'json', fields: { id: 'id' }, itemKey: 'id', pageKey: null, freshnessMs: 60000, ...source }));
	const text = JSON.stringify({ version: 1, ...run, profiles, expiresUtc: new Date(Date.now() + 60000).toISOString() });
	const digest = createHash('sha256').update(text).digest('hex');
	writeFileSync(join(dir, `${digest}.json`), text, { mode: 0o600 });
	claimSources(agent, digest, runId, run);
	const writer = new WebPolicyWriter(agent);
	writer.change(0, { kind: 'enable' });
	writer.change(1, { kind: 'mode', mode: 'allow_all', confirmed: true });
	const controller = new AbortController();
	const hosts: string[] = [];
	const resolve = async (host: string) => { hosts.push(host); return ['8.8.8.8']; };
	async function snapshot(body: (host: string, signal: AbortSignal) => string | Promise<string>, budget = 6000,
		overrideTransport?: TransportPort) {
		const transport: TransportPort = async ({ url, beforeSend, signal }) => {
			beforeSend();
			assert.equal(url.pathname, '/items');
			return { status: 200, contentType: 'application/json', body: Buffer.from(await body(url.hostname, signal)) };
		};
		const deliveries: string[] = [];
		await readCollectionSnapshot({ agent, digest, runId, resolve, transport: overrideTransport ?? transport, deadline: Date.now() + budget,
			signal: controller.signal }, json => deliveries.push(json));
		assert.equal(deliveries.length, 1);
		assert.ok(Buffer.byteLength(deliveries[0]) <= 256 * 1024);
		const reply: CollectionReply = JSON.parse(deliveries[0]);
		return reply;
	}
	return { agent, snapshot, hosts, writer, controller };
}

const pair = [{ key: 'first' }, { key: 'second' }];
const item = '[{"id":"one"}]';

test('a long navigation interval does not delay a first read or starve a second empty source', async t => {
	const { snapshot, hosts } = fixture(t, [{ key: 'slow', minNavigationIntervalMs: 30000 }, { key: 'fast' }]);
	const reply = await snapshot(() => '[]');
	assert.deepEqual(hosts, ['slow.example', 'fast.example']);
	assert.deepEqual(reply, { status: 'complete', records: [], gaps: [], nextPage: null });
});

test('an unavailable reader spends no DNS and does not starve a later empty source', async t => {
	const { snapshot, hosts } = fixture(t, [{ key: 'browser', mode: 'rendered' }, { key: 'fast' }]);
	const reply = await snapshot(() => '[]');
	assert.deepEqual(hosts, ['fast.example']);
	assert.deepEqual(reply, { status: 'partial', records: [], gaps: ['reader_unavailable'], nextPage: null });
});

test('expired or invalid deadlines block before DNS; a missing approval fails closed', async t => {
	const { snapshot, hosts } = fixture(t, pair);
	for (const budget of [-100, NaN, Infinity]) {
		assert.deepEqual(await snapshot(() => item, budget),
			{ status: 'blocked', records: [], gaps: ['timeout'], nextPage: null });
	}
	assert.deepEqual(hosts, []);
	const missing = fixture(t, [pair[0]]);
	rmSync(join(missing.agent, 'wave-sources'), { recursive: true });
	assert.deepEqual((await missing.snapshot(() => item)).gaps, ['source_denied']);
});

test('unsupported readers and cancelled snapshots do not start a lookup', async t => {
	const unsupported = fixture(t, [{ key: 'browser', mode: 'rendered' }]);
	assert.deepEqual((await unsupported.snapshot(() => item)).gaps, ['reader_unavailable']);
	assert.deepEqual(unsupported.hosts, []);
	const cancelled = fixture(t, pair);
	cancelled.controller.abort();
	assert.deepEqual((await cancelled.snapshot(() => item)).gaps, ['source_denied']);
	assert.deepEqual(cancelled.hosts, []);
});

test('successful empty is complete; an outstanding page is an explicit gap', async t => {
	const empty = await fixture(t, [pair[0]]).snapshot(() => '[]');
	assert.deepEqual(empty, { status: 'complete', records: [], gaps: [], nextPage: null });
	const more = await fixture(t, [{ key: 'paged', pageKey: 'p' }]).snapshot(() => item);
	assert.equal(more.status, 'partial');
	assert.deepEqual(more.gaps, ['partial_traversal']);
	assert.equal(more.nextPage, null);
});

test('send authorization crossing the snapshot deadline cannot admit navigation before the timer fires', async t => {
	const { snapshot } = fixture(t, [pair[0]]);
	const start = Date.now();
	const budget = 2000;
	let attempted = false;
	let admitted = false;
	let expired = false;
	t.mock.method(Date, 'now', () => {
		const now = expired ? start + budget : start;
		if (attempted) expired = true;
		return now;
	});
	const reply = await snapshot(() => item, budget, async ({ beforeSend }) => {
		attempted = true;
		// The pre-authorization check sees the old clock; synchronous authorization consumes the budget.
		beforeSend();
		admitted = true;
		throw new Error('unexpected late send');
	});
	assert.ok(attempted);
	assert.equal(admitted, false);
	assert.deepEqual(reply, { status: 'blocked', records: [], gaps: ['timeout'], nextPage: null });
});

test('shared deadline aborts a stalled second page without losing authorized records', async t => {
	let stopped = false;
	const reply = await fixture(t, pair).snapshot((host, signal) => {
		if (host === 'first.example') return item;
		return new Promise<string>(() => signal.addEventListener('abort', () => { stopped = true; }));
	}, 3500);
	assert.ok(stopped);
	assert.equal(reply.status, 'partial');
	assert.deepEqual(reply.records.map(r => r.source), ['first']);
	assert.deepEqual(reply.gaps, ['timeout']);
});

test('policy revision during the last read invalidates earlier evidence even after re-enable', async t => {
	const { snapshot, writer } = fixture(t, pair);
	let changed = false;
	const reply = await snapshot(host => {
		if (host === 'second.example') {
			writer.change(2, { kind: 'disable' });
			writer.change(3, { kind: 'enable', confirmed: true });
			changed = true;
		}
		return item;
	});
	assert.ok(changed);
	assert.equal(reply.status, 'blocked');
	assert.deepEqual(reply.records, []);
	assert.ok(reply.gaps.includes('source_denied'));
});

test('combined UTF-8 envelope keeps a bounded prefix and reports truncation', async t => {
	const reply = await fixture(t, pair).snapshot(() => JSON.stringify(Array.from({ length: 100 },
		(_, i) => ({ id: `${i}${'界'.repeat(300)}` }))));
	assert.equal(reply.status, 'partial');
	assert.deepEqual(reply.gaps, ['budget_exhausted']);
	assert.ok(reply.records.length > 0);
	assert.equal(reply.records[0].source, 'first');
});
