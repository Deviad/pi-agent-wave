import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoveryLink, type DiscoveryProfile } from '../lib/discovery-link.ts';

const provider = 'https://search.example.org/';
const target = 'https://docs.example.org/item';
const profile: DiscoveryProfile = {
	version: 2, kind: 'discovery', enabled: true, runId: 'run', profileDigest: 'a'.repeat(64),
	provider, templates: { docs: 'public documentation' }, expires: 2000, freshnessMs: 500,
};

function fixture(...configs: [] | [unknown]) {
	const calls: string[] = [];
	const state = {
		time: 1000, approved: true, canRead: true, denied: '', results: [target], excerpt: 'yes',
		url: target, fail: false, revoke: false, partial: false,
	};
	const link = discoveryLink(configs.length ? configs[0] : profile, {
		now: () => state.time,
		authorize: frozen => state.approved && frozen.profileDigest === profile.profileDigest,
		allowed: url => url !== state.denied,
		canRead: reader => reader === 'synthesis' && state.canRead,
		search: async (url, query) => {
			calls.push(`${url} ${query}`);
			if (state.fail) throw new Error('private credential');
			if (state.revoke) state.approved = false;
			return { status: state.partial ? 'partial' : 'complete', targets: state.results };
		},
		read: async url => {
			calls.push(url);
			if (state.revoke) state.approved = false;
			return { sourceKey: 'docs', itemKey: 'item', safeUrl: state.url, fetchedUtc: new Date(state.time).toISOString(),
				mode: 'html', status: state.partial ? 'partial' : 'complete', excerpt: state.excerpt, locator: 'p',
				omissions: state.partial ? ['missing table'] : [] };
		},
	});
	return { link, state, calls };
}

test('only frozen v2 templates reach search; absent configuration and v1 grants fail closed', async () => {
	for (const config of [undefined, { digest: profile.profileDigest, keys: ['docs'] }, { ...profile, enabled: false },
		{ ...profile, templates: {} }, { ...profile, templates: { docs: 'x'.repeat(513) } }, { ...profile, provider: '' }]) {
		assert.throws(() => fixture(config), /reader_unavailable/);
	}
	const templates = { ...profile.templates };
	const { link, state, calls } = fixture({ ...profile, templates });
	templates.docs = 'changed';
	for (const key of ['constructor', target, 'docs?q=secret']) assert.equal((await link.search(key)).status, 'blocked');
	state.approved = false;
	assert.equal((await link.search('docs')).status, 'blocked');
	state.approved = true;
	state.denied = provider;
	assert.equal((await link.search('docs')).status, 'blocked');
	assert.deepEqual(calls, []);
	state.denied = '';
	state.results = [];
	assert.deepEqual(await link.search('docs'), { status: 'complete', handles: [] });
	assert.deepEqual(calls, [`${provider} public documentation`]);
});

test('handles bind run and expiry; both domains are rechecked before destination reads', async () => {
	const { link, state, calls } = fixture();
	state.results.push('https://localhost/', 'http://example.org/', 'https://blocked.example.org/');
	state.denied = state.results[3];
	const result = await link.search('docs');
	assert.equal(result.status, 'partial');
	assert.equal(result.handles.length, 1);
	const [handle] = result.handles;
	assert.match(handle, /^[a-f0-9]{64}$/);
	assert.equal((await fixture({ ...profile, runId: 'other' }).link.read(handle)).status, 'blocked');
	assert.equal((await link.read(target)).status, 'blocked');
	for (const domain of [provider, target]) {
		state.denied = domain;
		assert.equal((await link.read(handle)).status, 'blocked');
	}
	state.denied = '';
	state.time = profile.expires;
	assert.equal((await link.read(handle)).status, 'blocked');
	assert.equal(calls.length, 1);
});

test('immutable citations preserve conflicts and omissions without refetch or renewed live permission', async () => {
	const { link, calls, state } = fixture();
	const [handle] = (await link.search('docs')).handles;
	const first = await link.read(handle);
	assert.ok(first.evidenceId);
	assert.deepEqual(await link.read(handle), first);
	state.excerpt = 'no';
	state.partial = true;
	const second = await link.read(handle);
	assert.equal(second.status, 'partial');
	assert.ok(second.evidenceId);
	state.denied = target;
	const yes = link.cite(first.evidenceId, 'synthesis');
	const no = link.cite(second.evidenceId, 'synthesis');
	assert.equal(yes?.excerpt, 'yes');
	assert.equal(no?.excerpt, 'no');
	assert.ok(Object.isFrozen(no) && Object.isFrozen(no?.omissions));
	assert.deepEqual(no?.omissions, ['missing table']);
	assert.equal(link.cite(first.evidenceId, 'other'), undefined);
	state.canRead = false;
	assert.equal(link.cite(first.evidenceId, 'synthesis'), undefined);
	state.canRead = true;
	state.time += profile.freshnessMs;
	assert.equal(link.cite(second.evidenceId, 'synthesis'), undefined);
	assert.equal(calls.length, 4);
});

test('no delivery on revoked authority, mismatched URL or oversized evidence', async () => {
	const { link, state } = fixture();
	const [handle] = (await link.search('docs')).handles;
	state.url = provider;
	assert.equal((await link.read(handle)).evidenceId, undefined);
	state.url = target;
	state.excerpt = 'x'.repeat(8193);
	assert.equal((await link.read(handle)).evidenceId, undefined);
	state.excerpt = 'ok';
	state.revoke = true;
	assert.equal((await link.read(handle)).evidenceId, undefined);
});

test('oversized searches are partial and all reads share the search page budget', async () => {
	const { link, calls, state } = fixture();
	state.results = Array.from({ length: 21 }, (_, i) => `https://docs${i}.example.org/`);
	const result = await link.search('docs');
	assert.equal(result.status, 'partial');
	assert.equal(result.handles.length, 20);
	for (const [i, handle] of result.handles.entries()) {
		state.url = state.results[i];
		assert.equal((await link.read(handle)).status, i < 19 ? 'complete' : 'blocked');
	}
	assert.equal(calls.length, 20);
});

test('partial empty, refused and revoked results are not completed searches', async () => {
	const { link, state } = fixture();
	state.results = [];
	state.partial = true;
	assert.equal((await link.search('docs')).status, 'blocked');
	state.partial = false;
	state.results = ['https://127.0.0.1/'];
	assert.equal((await link.search('docs')).status, 'blocked');
	state.results = [target];
	state.revoke = true;
	assert.equal((await link.search('docs')).status, 'blocked');
});

test('failed searches consume bounded pages, hide secrets and never imply zero matches', async () => {
	const { link, calls, state } = fixture();
	state.fail = true;
	const results = await Promise.all(Array.from({ length: 6 }, () => link.search('docs')));
	assert.ok(results.every(result => result.status === 'blocked' && result.reason));
	assert.doesNotMatch(JSON.stringify(results), /credential/);
	assert.equal(calls.length, 5);
});
