import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { sourceProfile } from '../lib/collection-profile.ts';
import { collectPages } from '../lib/collection-reader.ts';
import { PublicGateway } from '../lib/public-gateway.ts';

test('numbered reads respect actual send pacing after connection setup', async () => {
	const profile = sourceProfile({ key: 'news', origin: 'https://news.example.com', route: '/items',
		fields: { id: 'id' }, itemKey: 'id', pageKey: 'p', lastPage: 2, mode: 'json', freshnessMs: 1 });
	const sends: number[] = [];
	const gateway = new PublicGateway({ profiles: [profile], deadline: Date.now() + 10000,
		authorize: () => true, resolve: async () => ['8.8.8.8'], transport: async request => {
			await sleep(250);
			request.beforeSend();
			sends.push(Date.now());
			return { status: 200, body: Buffer.from(JSON.stringify([{ id: String(sends.length) }])), contentType: 'application/json' };
		} });
	const result = await collectPages(profile, async ({ key }, page, signal) => {
		const { body } = await gateway.read({ source: key, page }, signal);
		return { status: 200, body: new TextDecoder().decode(body) };
	});
	assert.deepEqual(result.gaps, []);
	assert.equal(result.status, 'complete');
	assert.equal(sends.length, 2);
	assert.ok(sends[1] - sends[0] >= profile.minNavigationIntervalMs);
});
