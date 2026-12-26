import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceProfile } from '../lib/collection-profile.ts';
import { collectPages, parsePage } from '../lib/collection-reader.ts';

function profile(options: Record<string, unknown> = {}) {
	return sourceProfile({ key: 'catalog', origin: 'https://catalog.example', route: '/items',
		mode: 'json', fields: { id: 'sku', title: 'Name' }, itemKey: 'id', pageKey: null,
		freshnessMs: 60000, ...options });
}
const page = (body: string, status = 200) => ({ status, body });
const first = '[{"sku":1,"Name":"A","secret":"omit"}]';
const numbered = profile({ pageKey: 'p', maxPages: 2 });

test('a repeated empty list is a gap even with a known last page', async () => {
	const calls: number[] = [];
	const reply = await collectPages(profile({ pageKey: 'p', lastPage: 3 }), async (_, n) => {
		calls.push(n);
		return page('[]');
	});
	assert.deepEqual(reply.gaps, ['repeated_page']);
	assert.deepEqual(calls, [1, 2]);
});

test('exact own scalar fields only; unknown is null; evidence identifies the authorized page', () => {
	const reply = parsePage(numbered, 1, page('[{"sku":0,"name":"omit"}]'), new Date(0));
	assert.equal(reply.status, 'partial');
	assert.equal(reply.nextPage, 2);
	assert.deepEqual(reply.records[0].fields, { id: '0', title: null });
	assert.equal(reply.records[0].url, 'https://catalog.example/items?p=1');
	assert.equal(reply.records[0].retrievedUtc, new Date(0).toISOString());
	assert.match(reply.records[0].digest, /^[a-f0-9]{64}$/);
	assert.equal(parsePage(profile({ fields: { id: 'constructor' } }), 1, page('[{}]')).status, 'blocked');
});

test('strict HTML fragment: text, named entities and explicit empty only', () => {
	const html = profile({ mode: 'html' });
	const wrap = (text: string) => `<section data-collection>${text}</section>`;
	const row = '<article><span data-field="sku">x</span><span data-field="Name">A &amp; B</span></article>';
	const parsed = parsePage(html, 1, page(wrap(row)));
	assert.deepEqual(parsed.records[0].fields, { id: 'x', title: 'A & B' });
	assert.equal(parsePage(html, 1, page(wrap(''))).status, 'complete');
	for (const body of ['', '<html></html>', wrap('<script></script>'), wrap(row.replace('Name', 'sku')),
		wrap(row.replace('A', '<b>A</b>')), wrap(row) + '<form>', wrap(row.replace('A', 'CAPTCHA'))]) {
		assert.equal(parsePage(html, 1, page(body)).status, 'blocked');
	}
});

test('no guessed zero from errors, auth/challenges, invalid rows, truncation or exceeded bounds', () => {
	for (const input of [page('[]', 401), page('[]', 403), page('[]', 429), page('[]', 206),
		page('{"items":[{"sku":1}],"items":[]}'), page('{"items":[],"login":true}'),
		page('[{"sku":1,"sku":2}]'), page('[{"sku":1,"Name":"Authentication required"}]'), page('[{"sku":"x","Name":"Verify you are human"}]'),
		page('[{"sku":"x","captcha":true}]'), page('{}'), page('['), page('[{"sku":" "}]'),
		page('[{"sku":1,"Name":{}}]'), page(JSON.stringify([{ sku: 'a'.repeat(1025) }]))]) {
		assert.equal(parsePage(profile(), 1, input).status, 'blocked');
	}
	const body = '[{"sku":"é"}]';
	assert.equal(parsePage(profile({ maxDecodedBytes: body.length }), 1, page(body)).status, 'blocked');
	assert.equal(parsePage(numbered, 3, page('[]')).status, 'blocked');
	assert.deepEqual(parsePage(numbered, 1, page('{"items":[]}')), { status: 'complete', records: [], gaps: [], nextPage: null });
});

test('known remaining pages prevent false empty completion; enforce row and evidence ceilings', () => {
	const known = profile({ pageKey: 'p', lastPage: 2 });
	assert.equal(parsePage(known, 1, page('[]')).nextPage, 2);
	assert.equal(parsePage(known, 2, page(first)).status, 'complete');
	for (const [length, size] of [[501, 1], [300, 1024]]) {
		const body = JSON.stringify(Array.from({ length }, (_, sku) => ({ sku, Name: 'x'.repeat(size) })));
		assert.equal(parsePage(profile(), 1, page(body)).status, 'blocked');
	}
});

test('unsupported mode never invokes callback; stalled read aborts; failure text stays private', async () => {
	let calls = 0;
	const unsupported = await collectPages(profile({ mode: 'rendered' }), async () => { calls++; return page('[]'); });
	assert.deepEqual(unsupported.gaps, ['reader_unavailable']);
	assert.equal(calls, 0);
	let aborted = false;
	const timeout = await collectPages(profile({ timeoutMs: 10 }), (_, __, signal) => new Promise(() => {
		signal.addEventListener('abort', () => { aborted = true; });
	}));
	assert.equal(aborted, true);
	assert.equal(timeout.status, 'blocked');
	const failed = await collectPages(profile(), async () => { throw Error('private'); });
	assert.equal(failed.status, 'blocked');
	assert.doesNotMatch(JSON.stringify(failed), /private/);
});

test('mixed pages stop on either an identical or conflicting item, retaining later new rows', async () => {
	await Promise.all(['A', 'B'].map(async Name => {
		const calls: number[] = [];
		const result = await collectPages(profile({ pageKey: 'p', lastPage: 3 }), async (_, n) => {
			calls.push(n);
			return n === 1 ? page(first) : page(JSON.stringify([{ sku: 1, Name }, { sku: 2 }]));
		});
		assert.deepEqual(calls, [1, 2]);
		assert.deepEqual(result.gaps, ['repeated_page']);
		assert.equal(result.nextPage, null);
		assert.equal(result.status, 'partial');
		assert.deepEqual(result.records.map(r => [r.item, r.fields.title, r.url.slice(-1)]),
			Name === 'A' ? [['1', 'A', '1'], ['2', null, '2']] : [['1', 'A', '1'], ['1', 'B', '2'], ['2', null, '2']]);
	}));
});

test('authorized reads expose only recognized gateway failures with matching messages', async () => {
	for (const [code, message, expected] of [['expired', 'expired', 'expired'], ['cancelled', 'cancelled', 'cancelled'],
		['private', 'private', 'read_failed'], ['denied', 'private', 'read_failed']]) {
		const reply = await collectPages(profile(), async () => {
			throw Object.assign(Error(`[public_gateway] ${message}`), { code });
		});
		assert.deepEqual(reply.gaps, [expected]);
	}
});

test('paced authorized sequence: dedup, retain conflicts, distinguish cap, repetition and interruption', async () => {
	const scenarios = [
		{ second: page('[]'), status: 'complete', count: 1 },
		{ second: page('[]', 403), status: 'partial', count: 1 },
		{ second: page(first), status: 'partial', count: 1, lastPage: 2 },
		{ second: page('[{"sku":2}]'), status: 'partial', count: 2 },
		{ second: page('[{"sku":1,"Name":"A"},{"sku":1,"Name":"B"}]'), status: 'partial', count: 2, lastPage: 2 },
	];
	await Promise.all(scenarios.map(async ({ second, status, count, lastPage }) => {
		const calls: number[] = [];
		const start = performance.now();
		const result = await collectPages(profile({ pageKey: 'p', maxPages: 2, lastPage }), async (p, n) => {
			assert.equal(p.key, 'catalog');
			calls.push(n);
			return n === 1 ? page(first) : second;
		});
		assert.deepEqual(calls, [1, 2]);
		assert.ok(performance.now() - start >= 990);
		assert.equal(result.status, status);
		assert.equal(result.records.length, count);
		assert.equal(result.gaps.length, status === 'complete' ? 0 : 1);
		assert.doesNotMatch(JSON.stringify(result), /secret|omit/);
	}));
});
