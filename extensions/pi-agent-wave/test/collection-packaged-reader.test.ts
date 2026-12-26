import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Keep the hook and simulated expiry in a fresh process for each module tree.
const exercise = String.raw`
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const lib = name => pathToFileURL(join(process.argv[2], 'lib', name + '.ts')).href;
const modules = new Set(['collection-session', 'collection-grant', 'collection-profile', 'collection-page',
	'collection-reader', 'collection-policy', 'collection-usage', 'collection-robots', 'public-gateway', 'public-address',
	'web-policy', 'web-policy-store'].map(lib));
const hook = registerHooks({ load(url, context, next) {
	if (!modules.has(url)) return next(url, context);
	return { format: 'module', source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')), shortCircuit: true };
} });
const { readCollectionPage } = await import(lib('collection-session'));
const { claimSources } = await import(lib('collection-grant'));
const { WebPolicyWriter } = await import(lib('web-policy'));
hook.deregister();

const host = 'catalog.example.com';
const origin = 'https://' + host;
const hash = text => createHash('sha256').update(text).digest('hex');
async function read(name) {
	const agent = mkdtempSync(join(process.argv[3], 'agent-'));
	const dir = join(agent, 'wave-sources');
	mkdirSync(dir, { mode: 0o700 });
	const mode = name === 'html' ? 'html' : 'json';
	const profile = { key: 'catalog', origin, route: '/items', mode, fields: { id: 'sku', title: 'name' },
		itemKey: 'id', pageKey: name === 'partial' ? 'p' : null, freshnessMs: 60000 };
	const run = { graph: 'research', story: 'story', task: 'Compare' };
	const runId = 'run_' + randomUUID();
	const expires = Date.now() + 600000;
	const text = JSON.stringify({ version: 1, ...run, profiles: [profile], expiresUtc: new Date(expires).toISOString() });
	const digest = hash(text);
	writeFileSync(join(dir, digest + '.json'), text, { mode: 0o600 });
	claimSources(agent, digest, runId, run);
	const writer = new WebPolicyWriter(agent);
	writer.change(0, { kind: 'enable' });
	writer.change(1, { kind: 'add', host });
	if (name === 'disabled') writer.change(2, { kind: 'disable' });
	const request = { source: 'catalog', page: 1 };
	if (name === 'changed') request.url = origin + '/other';
	const body = mode === 'html'
		? '<section data-collection><article><span data-field="sku">7</span><span data-field="name">A &amp; B</span></article></section>'
		: name === 'empty' ? '[]' : '[{"sku":7,"name":"A & B","secret":"omit"}]';
	const hosts = [], gets = [];
	const resolve = async hostname => { hosts.push(hostname); return ['8.8.8.8']; };
	const transport = async ({ url, address, beforeSend }) => {
		assert.equal(address, '8.8.8.8');
		beforeSend();
		gets.push(url.href);
		if (url.pathname === '/robots.txt') return { status: 200, contentType: 'text/plain',
			body: Buffer.from('User-agent: *\nAllow: /\n') };
		return { status: 200, contentType: mode === 'html' ? 'text/html' : 'application/json', body: Buffer.from(body) };
	};
	const now = Date.now;
	if (name === 'expired') Date.now = () => expires + 1;
	let reply;
	try {
		reply = await readCollectionPage({ agent, digest, runId, graph: run.graph, request, resolve, transport,
			signal: new AbortController().signal });
	} finally { Date.now = now; }
	if (['changed', 'disabled', 'expired'].includes(name)) {
		assert.deepEqual(hosts, [], name);
		assert.deepEqual(gets, [], name);
		assert.equal(reply.status, 'blocked', name);
		assert.deepEqual(reply.records, []);
		assert.equal(reply.nextPage, null);
		assert.ok(reply.gaps.length > 0);
		return reply;
	}
	const url = origin + '/items' + (name === 'partial' ? '?p=1' : '');
	assert.ok(hosts.length && hosts.every(value => value === host));
	assert.deepEqual(gets, [origin + '/robots.txt', url], name);
	if (name === 'empty') {
		assert.deepEqual(reply, { status: 'complete', records: [], gaps: [], nextPage: null });
		return reply;
	}
	assert.equal(reply.status, name === 'partial' ? 'partial' : 'complete');
	assert.equal(reply.nextPage, name === 'partial' ? 2 : null);
	assert.deepEqual(reply.gaps, []);
	assert.equal(reply.records.length, 1);
	const [record] = reply.records;
	assert.equal(record.url, url);
	assert.equal(record.mode, mode);
	assert.equal(record.source, 'catalog');
	assert.equal(record.digest, hash(body));
	assert.deepEqual(record.fields, { id: '7', title: 'A & B' });
	assert.equal(new Date(record.retrievedUtc).toISOString(), record.retrievedUtc);
	if (name === 'partial') {
		await new Promise(resolve => setTimeout(resolve, 1010));
		const repeated = await readCollectionPage({ agent, digest, runId, graph: run.graph,
			request: { source: 'catalog', page: 2 }, resolve, transport, signal: new AbortController().signal });
		assert.deepEqual(repeated.gaps, ['repeated_page']);
		assert.deepEqual(repeated.records, []);
		assert.equal(repeated.nextPage, null);
	}
	return { ...reply, records: [{ ...record, retrievedUtc: '<verified>' }] };
}
const replies = {};
for (const name of ['html', 'json', 'empty', 'changed', 'disabled', 'expired', 'partial']) replies[name] = await read(name);
console.log(JSON.stringify(replies));
`;

test('offline collection reader: source and npm artifact enforce the same grants and return the same evidence', async t => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave-reader-')));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const source = fileURLToPath(new URL('../', import.meta.url));
	const packed = join(root, 'node_modules', '@dpugliese', 'pi-agent-wave');
	mkdirSync(packed, { recursive: true });
	const env = { ...process.env, HOME: root, PI_CODING_AGENT_DIR: root, npm_config_cache: join(root, 'cache') };
	const archive = execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--silent', '--pack-destination', root],
		{ cwd: source, env, encoding: 'utf8' }).trim();
	execFileSync('tar', ['-xf', join(root, archive), '--strip-components=1', '-C', packed]);
	const results = new Map<string, string>();
	for (const [label, path] of Object.entries({ source, packed })) {
		await t.test(label, () => {
			const output = execFileSync(process.execPath, ['--input-type=module', '-', path, root],
				{ input: exercise, cwd: root, env, encoding: 'utf8', timeout: 30000 });
			results.set(label, output);
		});
	}
	assert.equal(results.get('packed'), results.get('source'));
});
