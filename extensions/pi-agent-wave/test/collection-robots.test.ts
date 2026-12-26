import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimSources } from '../lib/collection-grant.ts';
import { WebPolicyWriter } from '../lib/web-policy.ts';
import { readCollectionSnapshot } from '../lib/collection-snapshot.ts';

test('one allowed request delivers content without robots, even when pacing exceeds the deadline', async t => {
	const agent = mkdtempSync(join(tmpdir(), 'wave-direct-'));
	t.after(() => rmSync(agent, { recursive: true, force: true }));
	const dir = join(agent, 'wave-sources');
	mkdirSync(dir, { mode: 0o700 });
	const runId = `run_${randomUUID()}`;
	const run = { graph: 'operations', story: 'story', task: 'Compare' };
	const profiles = [{ key: 'catalog', origin: 'https://catalog.example', route: '/items',
		fields: { id: 'id' }, itemKey: 'id', pageKey: null, mode: 'json', freshnessMs: 60000,
		maxBrowserRequests: 1, minNavigationIntervalMs: 30000 }];
	const text = JSON.stringify({ version: 1, ...run, profiles, expiresUtc: new Date(Date.now() + 60000).toISOString() });
	const digest = createHash('sha256').update(text).digest('hex');
	writeFileSync(join(dir, `${digest}.json`), text, { mode: 0o600 });
	claimSources(agent, digest, runId, run);
	const writer = new WebPolicyWriter(agent);
	writer.change(0, { kind: 'enable' });
	writer.change(1, { kind: 'add', host: 'catalog.example' });
	const paths: string[] = [];
	const replies: string[] = [];
	await readCollectionSnapshot({ agent, digest, runId, deadline: Date.now() + 5000, signal: new AbortController().signal,
		resolve: async () => ['8.8.8.8'], transport: async request => {
			request.beforeSend(); paths.push(request.url.href);
			return { status: 200, contentType: 'application/json', body: Buffer.from('[{"id":"one"}]') };
		} }, json => replies.push(json));
	assert.deepEqual(paths, ['https://catalog.example/items']);
	assert.equal(replies.length, 1);
	assert.match(replies[0], /"id":"one"/);
});
