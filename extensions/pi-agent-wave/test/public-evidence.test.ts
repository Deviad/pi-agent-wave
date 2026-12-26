import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { publicEvidence } from '../lib/public-evidence.ts';

const scope = { runId: 'run-a', profileDigest: 'a'.repeat(64) };
const otherScopes = [{ ...scope, runId: 'run-b' }, { ...scope, profileDigest: 'b'.repeat(64) }];
const start = Date.parse('2026-01-01T00:00:00Z');
const item = {
	sourceKey: 'news', itemKey: 'report', safeUrl: 'https://news.example/report',
	fetchedUtc: new Date(start).toISOString(), mode: 'html', status: 'partial',
	excerpt: 'Open', locator: 'paragraph 1', omissions: ['appendix missing'],
} as const;

function fixture() {
	const state = { now: start, read: true, discover: true };
	const checks: string[] = [];
	const ledger = publicEvidence(scope, {
		freshnessMs: 100, now: () => state.now,
		canRead: (reader, citation) => state.read && reader !== 'denied' && citation.sourceKey !== 'restricted',
		canDiscover: (provider, target) => {
			checks.push(`${provider} ${target}`);
			return state.discover && provider === 'search' && target === item.safeUrl;
		},
	});
	return { ledger, state, checks };
}

test('offline citations are immutable, deduplicated by source/item and excerpt digest, not by claim', () => {
	const { ledger } = fixture();
	const input = { ...item, omissions: [...item.omissions], rawPage: 'not retained' };
	const id = ledger.put(scope, input);
	input.omissions.length = 0;
	assert.equal(ledger.put(scope, item), id);
	const changed = ledger.put(scope, { ...item, excerpt: 'Closed' });
	const independent = ledger.put(scope, { ...item, sourceKey: 'other', safeUrl: 'https://other.example/report', excerpt: 'Closed' });
	const another = ledger.put(scope, { ...item, itemKey: 'other' });
	assert.equal(new Set([id, changed, independent, another]).size, 4);
	for (const key of [id, changed, independent]) ledger.release(scope, key, 'synthesis');
	const lookup = (key: string) => ledger.lookup(scope, key, 'synthesis');
	const citation = lookup(id);
	assert.deepEqual(citation, { ...item, evidenceId: id, contentDigest: createHash('sha256').update('Open').digest('hex') });
	assert.ok(citation && Object.isFrozen(citation) && Object.isFrozen(citation.omissions));
	assert.equal(lookup(changed)?.excerpt, 'Closed');
	assert.equal(lookup(independent)?.sourceKey, 'other');
	assert.equal(lookup(id)?.excerpt, 'Open');
});

test('same excerpt retains distinct immutable coverage and provenance histories', () => {
	const { ledger } = fixture();
	const observations = [
		{ ...item, status: 'complete', omissions: [] }, item,
		{ ...item, status: 'blocked' }, { ...item, omissions: ['table missing'] },
		{ ...item, safeUrl: 'https://news.example/reprint' },
		{ ...item, mode: 'rendered' }, { ...item, locator: 'paragraph 2' },
	] as const;
	const ids = observations.map(observation => ledger.put(scope, observation));
	assert.notEqual(ids[1], ids[0]);
	assert.equal(new Set(ids).size, observations.length);
	for (const [index, id] of ids.entries()) {
		const observation = observations[index];
		assert.equal(ledger.put(scope, observation), id);
		ledger.release(scope, id, 'synthesis');
		const citation = ledger.lookup(scope, id, 'synthesis');
		assert.deepEqual(citation, { ...observation, evidenceId: id,
			contentDigest: createHash('sha256').update(item.excerpt).digest('hex') });
	}
});

test('identical refetch deduplicates until expiry, then requires a fresh release', () => {
	const { ledger, state } = fixture();
	const refetch = () => ledger.put(scope, { ...item, fetchedUtc: new Date(state.now).toISOString() });
	const original = refetch();
	ledger.release(scope, original, 'synthesis');
	state.now = start + 99;
	assert.equal(refetch(), original);
	state.now++;
	const refreshed = refetch();
	assert.notEqual(refreshed, original);
	assert.equal(ledger.lookup(scope, refreshed, 'synthesis'), undefined);
	ledger.release(scope, refreshed, 'synthesis');
	assert.equal(ledger.lookup(scope, refreshed, 'synthesis')?.fetchedUtc, new Date(state.now).toISOString());
	assert.equal(ledger.lookup(scope, original, 'synthesis'), undefined);
	assert.equal(refetch(), refreshed);
});

test('exact scope, recipient release, current authorization and freshness gate every lookup', () => {
	const { ledger, state } = fixture();
	const id = ledger.put(scope, item);
	const lookup = () => ledger.lookup(scope, id, 'synthesis');
	assert.equal(lookup(), undefined);
	for (const wrong of otherScopes) {
		assert.throws(() => ledger.put(wrong, item));
		assert.throws(() => ledger.release(wrong, id, 'synthesis'));
	}
	ledger.release(scope, id, 'synthesis');
	for (const wrong of otherScopes) assert.equal(ledger.lookup(wrong, id, 'synthesis'), undefined);
	assert.equal(fixture().ledger.lookup(scope, id, 'synthesis'), undefined);
	assert.equal(ledger.lookup(scope, id, 'other'), undefined);
	ledger.release(scope, id, 'denied');
	assert.equal(ledger.lookup(scope, id, 'denied'), undefined);
	state.discover = false;
	assert.ok(lookup());
	state.read = false;
	assert.equal(lookup(), undefined);
	state.read = true;
	state.now = start + 99;
	assert.ok(lookup());
	state.now++;
	assert.equal(lookup(), undefined);
	assert.throws(() => ledger.release(scope, id, 'synthesis'));
	state.now = start - 1;
	assert.equal(lookup(), undefined);
});

test('coverage gaps require reasons and unsafe or oversized inputs are rejected', () => {
	const { ledger } = fixture();
	for (const invalid of [{ omissions: [] }, { status: 'blocked', omissions: [''] },
		{ status: 'complete' }, { excerpt: 'x'.repeat(8193) }, { fetchedUtc: 'invalid' },
		{ safeUrl: 'https://user@news.example/report' }, { itemKey: '' }] as const) {
		assert.throws(() => ledger.put(scope, { ...item, ...invalid }));
	}
	for (const status of ['blocked', 'complete'] as const) {
		const id = ledger.put(scope, { ...item, status, excerpt: status === 'blocked' ? '' : 'result',
			omissions: status === 'blocked' ? ['access denied'] : [] });
		ledger.release(scope, id, 'synthesis');
		assert.equal(ledger.lookup(scope, id, 'synthesis')?.status, status);
	}
});

test('opaque discovery handles recheck the bound provider and destination on every use', () => {
	const { ledger, state, checks } = fixture();
	const expires = start + 50;
	const handle = ledger.issue(scope, 'search', item.safeUrl, expires);
	assert.match(handle, /^[a-f0-9]{64}$/);
	assert.notEqual(ledger.issue(scope, 'search', item.safeUrl, expires), handle);
	assert.throws(() => ledger.issue(scope, 'search', 'https://unknown.example/', expires));
	assert.throws(() => ledger.issue(scope, 'other', item.safeUrl, expires));
	assert.throws(() => ledger.issue(scope, 'search', item.safeUrl, start));
	assert.throws(() => ledger.issue(scope, 'search', item.safeUrl, NaN));
	for (const wrong of otherScopes) assert.equal(ledger.resolve(wrong, 'search', handle), undefined);
	assert.equal(ledger.resolve(scope, 'other', handle), undefined);
	assert.equal(fixture().ledger.resolve(scope, 'search', handle), undefined);
	checks.length = 0;
	const resolve = () => ledger.resolve(scope, 'search', handle);
	assert.equal(resolve(), item.safeUrl);
	state.discover = false;
	assert.equal(resolve(), undefined);
	state.discover = true;
	state.now = expires;
	assert.equal(resolve(), undefined);
	assert.deepEqual(checks, Array(2).fill(`search ${item.safeUrl}`));
});
