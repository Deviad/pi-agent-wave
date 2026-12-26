import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sourceProfile } from '../lib/collection-profile.ts';
import { PublicGateway } from '../lib/public-gateway.ts';
import { collectionPage } from '../lib/collection-page.ts';

const profile = sourceProfile({ key: 'news', origin: 'https://news.example.com', route: '/items',
	fields: { id: 'id', title: 'Name' }, itemKey: 'id', pageKey: null, mode: 'json', freshnessMs: 1 });
const query = { source: 'news', page: 1 };
function fixture(body: Buffer, allow = true) {
	return new PublicGateway({ profiles: [profile], deadline: Date.now() + 10000,
		authorize: () => allow, resolve: async () => ['8.8.8.8'], transport: async request => {
			request.beforeSend(); return { status: 200, body, contentType: 'application/json' };
		} });
}

test('unrecognized gateway-shaped failures remain private', async () => {
	const gateway = fixture(Buffer.from('[]'));
	gateway.read = async () => { throw Object.assign(Error('[public_gateway] private'), { code: 'private' }); };
	assert.deepEqual((await collectionPage(gateway, query)).gaps, ['read_failed']);
});

test('repeated keys on a single page prevent completion and preserve conflicting evidence', async () => {
	const gateway = fixture(Buffer.from('[{"id":1,"Name":"A"},{"id":1,"Name":"B"},{"id":2}]'));
	const reply = await collectionPage(gateway, query);
	assert.deepEqual(reply.gaps, ['repeated_page']);
	assert.equal(reply.nextPage, null);
	assert.deepEqual(reply.records.map(r => r.fields.title), ['A', 'B', null]);
});

test('approved page uses only frozen fields and distinguishes empty from denied or malformed data', async () => {
	const empty = Buffer.from('[]');
	assert.equal((await collectionPage(fixture(empty), query)).status, 'complete');
	assert.deepEqual((await collectionPage(fixture(empty, false), query)).gaps, ['denied']);
	assert.deepEqual((await collectionPage(fixture(empty), { ...query, url: 'other' })).gaps, ['invalid_query']);
	assert.deepEqual((await collectionPage(fixture(Buffer.from([255])), query)).gaps, ['invalid_page']);
	const reply = await collectionPage(fixture(Buffer.from('[{"id":"one","extra":"ignored"}]')), query);
	assert.equal(reply.records[0].item, 'one');
	assert.equal(JSON.stringify(reply).includes('ignored'), false);
});
