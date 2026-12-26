import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionCoordinator } from '../lib/action-coordinator.ts';
import { ActionStore } from '../lib/action-store.ts';
import { sourceProfile } from '../lib/collection-profile.ts';
import { pinnedTool } from '../lib/pinned-tool.ts';
import { PublicGateway } from '../lib/public-gateway.ts';

const pin = { server: 'catalog', version: '1.2.3', tool: 'lookup', method: 'tools/call',
	schemaDigest: 'a'.repeat(64), destination: 'news', effect: 'read', isolated: true } as const;
const request = { tool: 'lookup', page: 2 };

function fixture() {
	const events: string[] = [];
	const profile = sourceProfile({ key: 'news', origin: 'https://news.example.com', route: '/items',
		fields: { id: 'id' }, itemKey: 'id', pageKey: 'p', mode: 'json', freshnessMs: 1 });
	const gateway = new PublicGateway({ profiles: [profile], deadline: Date.now() + 60000,
		authorize: (_key, _url, stage) => { events.push(stage); return true; },
		resolve: async () => ['8.8.8.8'], transport: async req => {
			req.beforeSend(); events.push(req.url.href);
			return { status: 200, body: Buffer.from('[]'), contentType: 'application/json' };
		} });
	return { events, gateway };
}

test('M27: frozen registration, current installation and exact arguments precede gateway access', async () => {
	const { events, gateway } = fixture();
	const registration = { ...pin, schemaDigest: pin.schemaDigest };
	let installed: unknown = pin;
	const invoke = pinnedTool(registration, () => installed, gateway);
	registration.schemaDigest = 'b'.repeat(64);
	for (const change of [{ server: 'other' }, { tool: 'other' }, { method: 'exec' }, { version: '1.2.4' },
		registration, { isolated: false }, { destination: 'other' }, { effect: 'write' }]) {
		installed = { ...pin, ...change };
		await assert.rejects(invoke(request), /tool_denied/);
	}
	installed = pin;
	for (const value of [null, { ...request, tool: 'other' }, { ...request, url: 'https://other.example' },
		{ ...request, command: 'exec' }, { ...request, page: '2' }, { tool: 'lookup' }]) {
		await assert.rejects(invoke(value), /tool_denied/);
	}
	assert.deepEqual(events, []);
	await invoke(request);
	assert.deepEqual(events, ['dns', 'connect', 'send', 'https://news.example.com/items?p=2', 'delivery']);
});

test('M27: reject unsafe registrations even when installation agrees', () => {
	const { gateway } = fixture();
	for (const change of [{ server: 'https://other.example' }, { version: 'latest' }, { schemaDigest: '' },
		{ destination: 'https://other.example' }, { tool: 'shell command' }, { isolated: false }]) {
		const invalid = { ...pin, ...change };
		assert.throws(() => pinnedTool(invalid, () => invalid, gateway), /tool_denied/);
	}
});

test('M27: effects cannot claim read status or submit; only the host receives approval controls', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pinned-'));
	const store = new ActionStore(join(root, 'state.sqlite'));
	t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
	let sends = 0, prepares = 0;
	const coordinator = new ActionCoordinator(store, {
		now: () => 1000, authorized: () => { prepares++; return true; },
		current: () => ({ intentId: 'intent', runId: 'r', operationId: 'o', attemptId: 'a',
			policyRevision: 'rev', sessionId: 's', pageId: 'page', deadline: 4000,
			form: { kind: 'public', adapter: 'apply', version: '1.2.3', origin: 'https://forms.example.org',
				route: '/apply', method: 'POST', effect: 'Apply', schema: [{ name: 'title', kind: 'public', maxBytes: 64 }] },
			publicFields: [{ name: 'title', values: ['hello'] }], privateFields: [], attachments: [] }),
		async sendOnce() { sends++; return 'confirmed'; },
	});
	const write = { ...pin, destination: 'apply', tool: 'submit', effect: 'write', formVersion: '1.2.3', origin: 'https://forms.example.org', route: '/apply' } as const;
	let installed = { ...write, effect: 'read' };
	const action = { destination: 'apply', coordinator };
	assert.throws(() => pinnedTool(pin, () => pin, action), /tool_denied/);
	assert.throws(() => pinnedTool(write, () => write, { ...action, destination: 'other' }), /tool_denied/);
	assert.throws(() => pinnedTool(write, () => write, fixture().gateway), /tool_denied/);
	const invoke = pinnedTool(write, () => installed, action);
	await assert.rejects(invoke({ tool: 'submit' }), /tool_denied/);
	installed = write;
	await assert.rejects(invoke({ tool: 'submit', approved: true }), /tool_denied/);
	assert.equal(prepares, 0);
	for (const override of [{ origin: 'https://other.example.org' }, { route: '/else' }, { formVersion: '2' }, { destination: 'other' }]) {
		const mismatch = { ...write, ...override };
		const invalid = pinnedTool(mismatch, () => mismatch, { coordinator, destination: mismatch.destination });
		await assert.rejects(invalid({ tool: 'submit' }), /tool_denied/);
	}
	const preview = await invoke({ tool: 'submit' });
	assert.ok('text' in preview);
	assert.match(preview.text, /hello/);
	assert.deepEqual(Object.keys(preview).sort(), ['digest', 'id', 'text']);
	assert.equal(sends, 0);
	coordinator.deny(preview.id);
});
