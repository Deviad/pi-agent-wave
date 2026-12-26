import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { approvedSources, claimSources } from '../lib/collection-grant.ts';
import { collectionLink, type CollectionBinding } from '../lib/collection-link.ts';
import { chargePage } from '../lib/collection-usage.ts';
import type { TransportPort } from '../lib/public-gateway.ts';
import { WebPolicyWriter } from '../lib/web-policy.ts';

function fixture(t: TestContext, paged = false, freshnessMs = 60000) {
	const agent = mkdtempSync(join(tmpdir(), 'wave-link-'));
	t.after(() => rmSync(agent, { recursive: true, force: true }));
	const dir = join(agent, 'wave-sources');
	mkdirSync(dir, { mode: 0o700 });
	const runId = `run_${randomUUID()}`;
	const run = { graph: 'operations', story: 'story', task: 'Compare' };
	const profiles = [{ key: 'items', origin: 'https://items.example', route: '/items', mode: 'json',
		fields: { id: 'id' }, itemKey: 'id', pageKey: paged ? 'p' : null, freshnessMs }];
	const text = JSON.stringify({ version: 1, ...run, profiles, expiresUtc: new Date(Date.now() + 60000).toISOString() });
	const digest = createHash('sha256').update(text).digest('hex');
	const file = join(dir, `${digest}.json`);
	writeFileSync(file, text, { mode: 0o600 });
	claimSources(agent, digest, runId, run);
	const writer = new WebPolicyWriter(agent);
	writer.change(0, { kind: 'enable' });
	writer.change(1, { kind: 'mode', mode: 'allow_all', confirmed: true });
	const binding: CollectionBinding = { version: 2, runId, digest, graph: 'operations', node: 'source_search',
		operation: 'search', attempt: `${runId}:search:1`, epoch: randomUUID().replaceAll('-', ''),
		service: 'wave-collection', method: 'snapshot', expires: Date.now() + 30000 };
	const calls: string[] = [];
	const state: { current: unknown; body: string; robots: string } = { current: { ...binding }, body: paged ? '[{"id":"one"}]' : '[]', robots: 'Allow: /' };
	const transport: TransportPort = async ({ url, beforeSend }) => {
		beforeSend();
		calls.push(url.pathname);
		return url.pathname === '/robots.txt' ? { status: 200, contentType: 'text/plain', body: Buffer.from(`User-agent: *\n${state.robots}\n`) }
			: { status: 200, contentType: 'application/json', body: Buffer.from(state.body) };
	};
	const controller = new AbortController();
	const attachment = new AbortController();
	const host = { agent, binding, attached: () => state.current, attachmentSignal: attachment.signal,
		signal: controller.signal, transport,
		resolve: async () => { calls.push('DNS'); return ['8.8.8.8']; } };
	return { file, calls, state, host, controller, attachment, writer, receipt: approvedSources(agent, digest, runId).receipt };
}

async function read(link: ReturnType<typeof collectionLink>) {
	const replies: string[] = [];
	await link(json => replies.push(json));
	assert.equal(replies.length, 1);
	return JSON.parse(replies[0]);
}

test('requires an exact current host attachment before DNS', async t => {
	const { host, calls, state } = fixture(t);
	for (const current of [null, true, { ...host.binding, extra: true },
		...Object.keys(host.binding).map(key => ({ ...host.binding, [key]: 'other' }))]) {
		state.current = current;
		assert.deepEqual((await read(collectionLink(host))).gaps, ['source_denied']);
	}
	assert.deepEqual(calls, []);
});

test('real partial snapshot is cached only under current attachment and unchanged policy', async t => {
	const { host, calls, writer } = fixture(t, true);
	const link = collectionLink(host);
	const first = await read(link);
	assert.equal(first.status, 'partial');
	assert.equal(first.records.length, 1);
	assert.deepEqual(first.gaps, ['partial_traversal']);
	assert.deepEqual(await read(link), first);
	writer.change(2, { kind: 'disable' });
	writer.change(3, { kind: 'enable', confirmed: true });
	assert.deepEqual((await read(link)).gaps, ['source_denied']);
	assert.deepEqual(calls, ['DNS', '/robots.txt', 'DNS', '/items']);
});

test('cache replay rechecks current epoch, cancellation, expiry and freshness without new I/O', async t => {
	const fixtures = [fixture(t), fixture(t), fixture(t), fixture(t, false, 1)];
	const links = fixtures.map(({ host }) => collectionLink(host));
	for (const result of await Promise.all(links.map(read))) assert.equal(result.status, 'complete');
	fixtures[0].state.current = { ...fixtures[0].host.binding, epoch: '0'.repeat(32) };
	fixtures[1].controller.abort();
	for (const link of links.slice(0, 2)) assert.deepEqual((await read(link)).gaps, ['source_denied']);
	assert.deepEqual((await read(links[3])).gaps, ['source_denied']);
	t.mock.method(Date, 'now', () => fixtures[2].host.binding.expires);
	assert.deepEqual((await read(links[2])).gaps, ['source_denied']);
	for (const { calls } of fixtures) assert.deepEqual(calls, ['DNS', '/robots.txt', 'DNS', '/items']);
});

test('complete empty is distinct from a revoked cached approval', async t => {
	const { host, file } = fixture(t);
	const link = collectionLink(host);
	assert.deepEqual(await read(link), { status: 'complete', records: [], gaps: [], nextPage: null });
	rmSync(file);
	assert.deepEqual((await read(link)).gaps, ['source_denied']);
});

test('a detached session cannot send after connection', async t => {
	const { host, calls, state } = fixture(t);
	const link = collectionLink({ ...host, transport: async request => {
		state.current = null;
		return host.transport(request);
	} });
	assert.deepEqual((await read(link)).gaps, ['source_denied']);
	assert.deepEqual(calls, ['DNS']);
});

for (const mode of ['host notification', 'identity change']) {
	test(`detachment by ${mode} aborts pending content without caller cancellation`, { timeout: 2000 }, async t => {
		const { host, attachment, state, controller } = fixture(t);
		t.after(() => controller.abort());
		const started = Promise.withResolvers<AbortSignal>();
		const link = collectionLink({ ...host, transport: async request => {
			if (request.url.pathname === '/robots.txt') return host.transport(request);
			request.beforeSend();
			started.resolve(request.signal);
			return new Promise<never>((_, reject) => {
				request.signal.addEventListener('abort', () => reject(new Error('detached')), { once: true });
			});
		} });
		const pending = read(link);
		const signal = await started.promise;
		assert.equal(signal.aborted, false);
		state.current = null;
		if (mode === 'host notification') {
			attachment.abort();
			assert.equal(signal.aborted, true);
		}
		assert.deepEqual((await pending).gaps, ['source_denied']);
		assert.equal(signal.aborted, true);
		assert.equal(host.signal.aborted, false);
	});
}

test('revocation during content read suppresses fresh evidence', async t => {
	const { host, state } = fixture(t, true);
	const link = collectionLink({ ...host, transport: async request => {
		const response = await host.transport(request);
		if (request.url.pathname === '/items') state.current = undefined;
		return response;
	} });
	assert.deepEqual(await read(link), { status: 'blocked', records: [], gaps: ['source_denied'], nextPage: null });
});

test('robots refusal spends last durable run page before DNS; a replacement cannot reset it', async t => {
	const { host, calls, state, receipt } = fixture(t, true);
	for (let i = 0; i < 19; i++) assert.ok(chargePage(receipt, `other-${i}`, 1));
	state.robots = 'Disallow: /';
	const link = collectionLink({ ...host, resolve: async () => {
		assert.equal(chargePage(receipt, 'sibling', 1), false);
		return host.resolve();
	} });
	assert.deepEqual((await read(link)).gaps, ['robots_denied']);
	const binding = { ...host.binding, attempt: `${host.binding.runId}:search:2`, epoch: randomUUID().replaceAll('-', '') };
	state.current = binding;
	assert.deepEqual((await read(collectionLink({ ...host, binding }))).gaps, ['budget_exhausted']);
	assert.deepEqual(calls, ['DNS', '/robots.txt']);
});
