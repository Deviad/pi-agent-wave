import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceProfile } from '../lib/collection-profile.ts';
import { PublicGateway, type ResolverPort, type TransportPort } from '../lib/public-gateway.ts';

const profile = sourceProfile({ key: 'news', origin: 'https://news.example.com', route: '/items',
	fields: { id: 'id' }, itemKey: 'id', pageKey: 'p', mode: 'json', freshnessMs: 1, maxDecodedBytes: 4 });
const query = { source: 'news', page: 1 };
const exact = 'https://news.example.com/items?p=1';
const ok = { status: 200, body: Buffer.from('[]'), contentType: 'application/json; charset=utf-8' };
const pin = '8.8.8.8';
const resolve: ResolverPort = async () => [pin];
const transport: TransportPort = async request => { request.beforeSend(); return ok; };
function fixture(overrides: Partial<ConstructorParameters<typeof PublicGateway>[0]> = {}) {
	return new PublicGateway({ profiles: [profile], resolve, transport, authorize: () => true,
		deadline: Date.now() + 60000, ...overrides });
}

test('pins the exact query and checks live authority at every boundary', async () => {
	const events: string[] = [];
	const gateway = fixture({ authorize: (key, url, stage) => {
		assert.equal(key, 'news'); assert.equal(url, exact); events.push(stage); return true;
	}, resolve: async host => { events.push(host); return [pin]; }, transport: async request => {
		assert.equal(request.url.href, exact); assert.equal(request.address, pin); assert.equal(request.maxBytes, 4);
		request.beforeSend(); events.push('sent'); return ok;
	} });
	assert.equal(Buffer.from((await gateway.read(query)).body).toString(), '[]');
	assert.deepEqual(events, ['dns', 'news.example.com', 'connect', 'send', 'sent', 'delivery']);
});

test('invalid queries, local hosts and malformed profiles never resolve', async () => {
	let calls = 0;
	const gateway = fixture({ resolve: async () => { calls++; return [pin]; } });
	for (const value of [{ ...query, url: exact }, { ...query, page: 6 }, { source: 'other', page: 1 }]) {
		await assert.rejects(gateway.read(value), { code: 'invalid_query' });
	}
	for (const origin of ['http://news.example.com', 'https://a.local', 'https://a.home.arpa', 'https://127.0.0.1']) {
		assert.throws(() => fixture({ profiles: [{ ...profile, origin }] }), { code: 'invalid_profile' });
	}
	assert.equal(calls, 0);
});

test('empty, private and mixed answers make zero connections', async () => {
	let connections = 0;
	for (const addresses of [[], ['127.0.0.1'], [pin, '10.0.0.1'], [pin, '::ffff:127.0.0.1']]) {
		const gateway = fixture({ resolve: async () => addresses, transport: async () => { connections++; return ok; } });
		await assert.rejects(gateway.read(query), { code: 'dns_denied' });
	}
	assert.equal(connections, 0);
});

test('no second connection for an ambiguous or changed redirect', async () => {
	for (const location of ['//news.example.com/items?p=1', '/a/../items?p=1', '/%69tems?p=1', '/items?p=%31',
		'/items?p=2', '/items?p=1&x=y', '/items?p=1\n', 'https://user@news.example.com/items?p=1',
		'https://other.example.com/items?p=1', 'https://127.0.0.1/', 'http://news.example.com/items?p=1']) {
		let connections = 0;
		const gateway = fixture({ transport: async r => { connections++; r.beforeSend(); return { ...ok, status: 302, location }; } });
		await assert.rejects(gateway.read(query), { code: 'redirect_denied' });
		assert.equal(connections, 1);
	}
});

test('exact redirect strips fragment, checks redirect policy and resolves again against rebinding', async () => {
	let redirects = 0, resolutions = 0, connections = 0;
	const gateway = fixture({ authorize: (_, __, stage) => { if (stage === 'redirect') redirects++; return true; },
		resolve: async () => [resolutions++ ? '127.0.0.1' : pin],
		transport: async r => { connections++; r.beforeSend(); return { ...ok, status: 307, location: exact + '#fragment' }; } });
	await assert.rejects(gateway.read(query), { code: 'dns_denied' });
	assert.deepEqual([redirects, resolutions, connections], [1, 2, 1]);
});

test('revocation blocks the next boundary, including delivery', async () => {
	for (const denied of ['dns', 'connect', 'send', 'delivery', 'redirect']) {
		let dns = 0, connections = 0, sends = 0;
		const gateway = fixture({ authorize: (_, __, stage) => stage !== denied,
			resolve: async () => { dns++; return [pin]; }, transport: async r => {
				connections++; r.beforeSend(); sends++; return denied === 'redirect' ? { ...ok, status: 301, location: exact } : ok;
			} });
		await assert.rejects(gateway.read(query), { code: 'denied' });
		assert.equal(dns, Number(denied !== 'dns'));
		assert.equal(connections, Number(!['dns', 'connect'].includes(denied)));
		assert.equal(sends, Number(['delivery', 'redirect'].includes(denied)));
	}
});

test('failed reads consume source and run budgets; rate is reserved before DNS', async () => {
	let now = 100;
	const gateway = fixture({ now: () => now, maxPages: 2, resolve: async () => [] });
	await assert.rejects(gateway.read(query), { code: 'dns_denied' });
	await assert.rejects(gateway.read(query), { code: 'rate_limited' });
	now += 1000;
	await assert.rejects(gateway.read(query), { code: 'dns_denied' });
	now += 1000;
	await assert.rejects(gateway.read(query), { code: 'page_limit' });
});

test('source budget is independent of the run cap, and delayed sends cannot burst', async () => {
	let now = 0;
	const gateway = fixture({ now: () => now, profiles: [{ ...profile, maxPages: 2 }], transport: async r => {
		if (!now) now = 999;
		r.beforeSend(); return ok;
	} });
	await gateway.read(query);
	now = 1000;
	await assert.rejects(gateway.read(query), { code: 'rate_limited' });
	now = 2000;
	await gateway.read(query);
	now = 3000;
	await assert.rejects(gateway.read(query), { code: 'page_limit' });
});

test('redirects spend the remaining page bytes, request and hop budgets', async () => {
	const limits: number[] = [];
	const redirect: TransportPort = async r => {
		limits.push(r.maxBytes); r.beforeSend(); return { ...ok, status: 302, location: '/items?p=1' };
	};
	await assert.rejects(fixture({ transport: redirect, maxRedirects: 1 }).read(query), { code: 'redirect_limit' });
	assert.deepEqual(limits, [4, 2]);
	await assert.rejects(fixture({ transport: redirect, profiles: [{ ...profile, maxBrowserRequests: 1 }] }).read(query), { code: 'request_limit' });
	assert.deepEqual(limits, [4, 2, 4]);
	await assert.rejects(fixture({ transport: redirect }).read(query), { code: 'overflow' });
});

test('deadline and cancellation bound even an uncooperative port', async () => {
	const controller = new AbortController();
	const pending = fixture({ resolve: () => new Promise(() => {}) }).read(query, controller.signal);
	controller.abort();
	await assert.rejects(pending, { code: 'cancelled' });
	await assert.rejects(fixture({ profiles: [{ ...profile, timeoutMs: 10 }], transport: () => new Promise(() => {}) }).read(query), { code: 'expired' });
	await assert.rejects(fixture({ deadline: 0 }).read(query), { code: 'expired' });
});

test('no false empty success or implicit transport authorization', async () => {
	for (const [response, code] of [[{ ...ok, status: 429 }, 'rate_limited'], [{ ...ok, status: 403 }, 'http_error'],
		[{ ...ok, body: Buffer.alloc(5) }, 'overflow'], [{ ...ok, body: Buffer.alloc(0) }, 'empty'],
		[{ ...ok, contentType: 'text/html' }, 'unsupported_type']] as const) {
		await assert.rejects(fixture({ transport: async r => { r.beforeSend(); return response; } }).read(query), { code });
	}
	await assert.rejects(fixture({ transport: async r => {
		r.beforeSend(); throw Object.assign(Error(), { code: 'byte_limit' });
	} }).read(query), { code: 'overflow' });
	await assert.rejects(fixture({ transport: async () => ok }).read(query), { code: 'transport_error' });
	await assert.rejects(fixture({ transport: async () => { throw Error('TLS'); } }).read(query), { code: 'transport_error' });
});
