import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , packed, phase] = process.argv;
const lib = pathToFileURL(join(packed, 'lib') + '/').href;
// Node does not strip types inside node_modules. Load only the extracted library.
const hook = registerHooks({ load(url, context, next) {
	if (!url.startsWith(lib) || !url.endsWith('.ts')) return next(url, context);
	return { format: 'module', source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')), shortCircuit: true };
} });
const { WebPolicyWriter, readWebPolicy } = await import(lib + 'web-policy.ts');
const { PublicGateway } = await import(lib + 'public-gateway.ts');
const { sourceProfile } = await import(lib + 'collection-profile.ts');
const { permitsPublicRead } = await import(lib + 'collection-robots.ts');
const { discoveryLink } = await import(lib + 'discovery-link.ts');
const { ActionCoordinator } = await import(lib + 'action-coordinator.ts');
const { ActionStore } = await import(lib + 'action-store.ts');
hook.deregister();

const home = process.cwd();
const policy = new WebPolicyWriter(home);
const status = () => readWebPolicy(home);
const prompts = [], reads = [];
const urls = { search: 'https://search.example.org/find', docs: 'https://docs.example.org/item',
	related: 'https://related.example.org/item', redirect: 'https://docs.example.org/redirect' };
const profiles = Object.entries(urls).map(([key, href]) => sourceProfile({ key, origin: new URL(href).origin,
	route: new URL(href).pathname, mode: 'json', fields: { id: 'id' }, itemKey: 'id', pageKey: null, freshnessMs: 60000 }));
const sourceOf = url => profiles.find(p => urls[p.key] === url).key;
const request = { runId: phase, attemptId: 'attempt', requestId: 'lookup', profile: 'docs', reason: 'research' };
function allowed(url) {
	const host = new URL(url).hostname;
	const { revision } = status();
	const result = policy.check(host, request, revision);
	if (result.decision !== 'domain_approval_required') return result.decision === 'policy_allows';
	prompts.push(host);
	policy.resolve(revision, result.promptId, host === 'related.example.org' ? 'deny' : 'approve');
	return policy.check(host, request, status().revision).decision === 'policy_allows';
}

function reader(open) {
	let time = Date.now();
	const fixtures = { search: open ? [urls.docs, urls.related] : [urls.docs],
		docs: { title: 'Alpha', link: urls.related }, related: { title: 'Beta' } };
	const connections = [];
	const options = { profiles, deadline: time + 60000, now: () => time,
		resolve: async () => ['8.8.8.8'],
		transport: async ({ url, address, beforeSend }) => {
			connections.push(url.href);
			beforeSend();
			assert.equal(address, '8.8.8.8');
			if (url.pathname === '/robots.txt') return { status: 200, contentType: 'text/plain',
				body: Buffer.from('User-agent: *\nAllow: /\n') };
			const key = sourceOf(url.href);
			reads.push(key);
			if (key === 'redirect') return { status: 302, location: 'https://127.0.0.1/', body: Buffer.alloc(0) };
			return { status: 200, contentType: 'application/json', body: Buffer.from(JSON.stringify(fixtures[key])) };
		} };
	const permitted = new Set();
	const robots = new PublicGateway({ ...options, authorize: (_, url) => allowed(url) });
	const pages = new PublicGateway({ ...options, authorize: (key, url) => permitted.has(key) && allowed(url) });
	async function fetchPage(url) {
		const source = sourceOf(url);
		time += 1000;
		const rules = await robots.robots(source);
		assert.ok(permitsPublicRead(Buffer.from(rules.body).toString()));
		permitted.add(source);
		time += 1000;
		return JSON.parse(Buffer.from((await pages.read({ source, page: 1 })).body).toString());
	}
	const profile = { version: 2, kind: 'discovery', enabled: true, runId: phase, profileDigest: 'a'.repeat(64),
		provider: urls.search, templates: { docs: 'documentation' }, expires: options.deadline, freshnessMs: 60000 };
	const link = discoveryLink(profile, {
		now: () => time, authorize: frozen => JSON.stringify(frozen) === JSON.stringify(profile), allowed,
		canRead: reader => reader === 'synthesis',
		search: async (url, query) => {
			assert.equal(query, 'documentation');
			return { status: 'complete', targets: await fetchPage(url) };
		},
		read: async url => {
			const item = await fetchPage(url);
			const omissions = [];
			if (phase === 'restart' && !open) {
				assert.equal(item.link, urls.related);
				const before = connections.length;
				await assert.rejects(fetchPage(item.link), { code: 'denied' });
				assert.equal(connections.length, before);
				assert.equal(policy.check(new URL(item.link).hostname, request, status().revision).decision, 'domain_denied');
				omissions.push(new URL(item.link).hostname);
			}
			return { sourceKey: sourceOf(url), itemKey: 'item', safeUrl: url, fetchedUtc: new Date(time).toISOString(),
				mode: 'json', status: omissions.length ? 'partial' : 'complete', excerpt: item.title, locator: 'title', omissions };
		},
	});
	return { link, fetchPage, connections };
}

async function research(open) {
	const { link, fetchPage, connections } = reader(open);
	const result = await link.search('docs');
	assert.equal(result.status, 'complete');
	assert.equal(result.handles.length, open ? 2 : 1);
	if (phase === 'restart' && !open) assert.deepEqual(prompts, []);
	const citations = [];
	for (const handle of result.handles) {
		const observation = await link.read(handle);
		assert.equal(observation.status, phase === 'restart' && !open ? 'partial' : 'complete');
		const citation = link.cite(observation.evidenceId, 'synthesis');
		assert.equal(citation.status, observation.status);
		citations.push(citation);
	}
	assert.deepEqual(citations.map(c => c.excerpt), open ? ['Alpha', 'Beta'] : ['Alpha']);
	if (open) {
		const before = connections.length;
		await assert.rejects(fetchPage(urls.redirect), { code: 'redirect_denied' });
		assert.deepEqual(connections.slice(before), ['https://docs.example.org/robots.txt', urls.redirect]);
		return 'redirect_denied';
	}
	const [first] = citations;
	return { citation: first.safeUrl, excerpt: first.excerpt, gap: first.omissions[0] };
}

async function submit(store, timeout) {
	let sends = 0, aborted = false;
	const coordinator = new ActionCoordinator(store, {
		now: () => 1000, authorized: () => true,
		current: () => ({ intentId: timeout ? 'second' : 'first', runId: phase, operationId: 'form', attemptId: 'attempt',
			policyRevision: String(status().revision), sessionId: 'session', pageId: 'page', deadline: 4000,
			form: { kind: 'public', adapter: 'fixture', version: '1', origin: 'https://forms.example.org', route: '/apply',
				method: 'POST', effect: 'Apply', schema: [{ name: 'title', kind: 'public', maxBytes: 64 }] },
			publicFields: [{ name: 'title', values: ['Alpha'] }], privateFields: [], attachments: [] }),
		async sendOnce(plan, signal) {
			sends++;
			assert.ok(plan.sealedBytes.includes('Alpha'));
			if (timeout) await new Promise(resolve => signal.addEventListener('abort', () => {
				aborted = true;
				resolve();
			}, { once: true }));
			return 'confirmed';
		},
	});
	const { id, digest, text } = coordinator.prepare();
	assert.match(text, /Alpha/);
	const previewSends = sends;
	coordinator.approve(id, digest, 'Submit once');
	assert.equal(sends, 0);
	const race = await Promise.allSettled([coordinator.execute(id), coordinator.execute(id)]);
	const outcome = store.status(id);
	assert.deepEqual(race.filter(r => r.status === 'fulfilled').map(r => r.value), [{ id, outcome }]);
	await assert.rejects(coordinator.execute(id));
	assert.equal(aborted, timeout, 'ambiguous send must reach the coordinator deadline');
	if (timeout) assert.throws(() => coordinator.prepare(), /action transition refused/);
	return { previewSends, sends, outcome };
}

if (phase === 'initial') {
	assert.equal(policy.change(0, { kind: 'enable' }).mode, 'ask_once');
	await research(false);
	console.log(JSON.stringify({ prompts, reads }));
} else {
	assert.equal(status().mode, 'ask_once');
	const partial = await research(false);
	policy.change(status().revision, { kind: 'mode', mode: 'allow_all', confirmed: true });
	const redirect = await research(true);
	policy.change(status().revision, { kind: 'mode', mode: 'ask_once' });
	assert.deepEqual(status().hosts.sort(), ['docs.example.org', 'search.example.org']);
	const restored = policy.check('related.example.org', { ...request, runId: 'fresh' }, status().revision).decision;
	const store = new ActionStore(join(home, 'actions.sqlite'));
	try {
		const actions = [await submit(store, false), await submit(store, true)];
		console.log(JSON.stringify({ prompts, reads, partial, redirect, restored, actions }));
	} finally { store.close(); }
}
