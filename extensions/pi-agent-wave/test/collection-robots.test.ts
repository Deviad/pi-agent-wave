import { test } from 'node:test';
import assert from 'node:assert/strict';
import { permitsPublicRead } from '../lib/collection-robots.ts';
import { PublicGateway } from '../lib/public-gateway.ts';
import { sourceProfile } from '../lib/collection-profile.ts';

test('only an unambiguous public robots declaration permits a read', () => {
	const permit = 'User-agent: *\nAllow: /\n';
	assert.ok(permitsPublicRead(permit));
	assert.ok(permitsPublicRead('User-agent: *\nDisallow: '));
	for (const body of ['', 'Allow: /', permit + 'Disallow: /private', permit + 'User-agent: bot', permit + 'Crawl-delay: 5']) {
		assert.equal(permitsPublicRead(body), false);
	}
});

test('robots uses fixed path, pinned gateway and no redirect', async () => {
	const profile = sourceProfile({ key: 'catalog', origin: 'https://catalog.example', route: '/items',
		fields: { id: 'id' }, itemKey: 'id', pageKey: null, mode: 'json', freshnessMs: 1 });
	const paths: string[] = [];
	const gateway = new PublicGateway({ profiles: [profile], deadline: Date.now() + 10000, authorize: () => true,
		resolve: async () => ['8.8.8.8'], transport: async request => {
			request.beforeSend(); paths.push(request.url.href);
			return { status: 302, location: '/robots.txt', contentType: 'text/plain', body: Buffer.from('') };
		} });
	await assert.rejects(gateway.robots('catalog'), { code: 'redirect_denied' });
	assert.deepEqual(paths, ['https://catalog.example/robots.txt']);
});
