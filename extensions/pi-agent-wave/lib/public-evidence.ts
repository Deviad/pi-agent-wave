import { createHash, randomBytes } from 'node:crypto';
import { denied } from './collection-profile.ts';

type Scope = Readonly<{ runId: string; profileDigest: string }>;
type Observation = Readonly<{
	sourceKey: string;
	itemKey: string;
	safeUrl: string;
	fetchedUtc: string;
	mode: 'json' | 'html' | 'rendered';
	status: 'complete' | 'partial' | 'blocked';
	excerpt: string;
	locator: string;
	omissions: readonly string[];
}>;
type Citation = Observation & Readonly<{ evidenceId: string; contentDigest: string }>;
type Policy = {
	freshnessMs: number;
	now: () => number;
	canRead: (reader: string, citation: Citation) => boolean;
	/** Trusted gateway checks both the search provider and the canonical destination. */
	canDiscover: (provider: string, target: string) => boolean;
};

function bounded(value: string, bytes = 256) {
	if (typeof value !== 'string' || Buffer.byteLength(value) > bytes || !value.trim()) denied();
	return value;
}

// Only accept already canonical, sanitized gateway output. This is not a network policy.
function destination(value: string) {
	const url = new URL(bounded(value, 2048));
	if (url.protocol !== 'https:' || url.username || url.password || url.port || value.includes('#') || url.href !== value) denied();
	return value;
}

function snapshot({ sourceKey, itemKey, safeUrl, fetchedUtc, mode, status, excerpt, locator, omissions }: Observation): Citation {
	if (!['json', 'html', 'rendered'].includes(mode) || !['complete', 'partial', 'blocked'].includes(status) ||
		!Array.isArray(omissions) || omissions.length > 32 || (status === 'complete') !== (omissions.length === 0) ||
		new Date(bounded(fetchedUtc)).toISOString() !== fetchedUtc) denied();
	if (excerpt !== '' || status !== 'blocked') bounded(excerpt, 8192);
	return Object.freeze({
		evidenceId: randomBytes(32).toString('hex'), sourceKey: bounded(sourceKey), itemKey: bounded(itemKey),
		safeUrl: destination(safeUrl), fetchedUtc, mode, status, excerpt, locator: bounded(locator, 1024),
		contentDigest: createHash('sha256').update(excerpt).digest('hex'),
		omissions: Object.freeze(Array.from(omissions, reason => bounded(reason, 512))),
	});
}

/** One trusted, in-memory instance per run/profile. Never expose the writer or release API to workers. */
export function publicEvidence({ runId, profileDigest }: Scope, { freshnessMs, now, canRead, canDiscover }: Policy) {
	bounded(runId);
	if (!/^[a-f0-9]{64}$/.test(bounded(profileDigest)) || !Number.isSafeInteger(freshnessMs) || freshnessMs <= 0) denied();
	const entries = new Map<string, { citation: Citation; readers: Set<string> }>();
	const items = new Map<string, Citation>();
	const handles = new Map<string, { provider: string; target: string; expires: number }>();
	const matches = (scope: Scope) => scope.runId === runId && scope.profileDigest === profileDigest;
	function fresh(citation: Citation) {
		const age = now() - Date.parse(citation.fetchedUtc);
		return Number.isSafeInteger(age) && age >= 0 && age < freshnessMs;
	}

	return {
		put(scope: Scope, observation: Observation) {
			if (!matches(scope)) denied();
			const citation = snapshot(observation);
			if (!fresh(citation)) denied();
			const key = JSON.stringify([citation.sourceKey, citation.itemKey, citation.contentDigest,
				citation.safeUrl, citation.mode, citation.locator, citation.status, citation.omissions]);
			const existing = items.get(key);
			if (existing && fresh(existing)) return existing.evidenceId;
			entries.set(citation.evidenceId, { citation, readers: new Set() });
			items.set(key, citation);
			return citation.evidenceId;
		},
		release(scope: Scope, evidenceId: string, reader: string) {
			const entry = entries.get(evidenceId);
			if (!matches(scope) || !entry || !fresh(entry.citation)) denied();
			entry.readers.add(bounded(reader));
		},
		lookup(scope: Scope, evidenceId: string, reader: string) {
			const entry = entries.get(evidenceId);
			if (!matches(scope) || !entry?.readers.has(reader) || !fresh(entry.citation) ||
				canRead(reader, entry.citation) !== true) return undefined;
			return entry.citation;
		},
		issue(scope: Scope, provider: string, target: string, expires: number) {
			if (!matches(scope) || !Number.isSafeInteger(expires) || !(now() < expires) ||
				canDiscover(bounded(provider), destination(target)) !== true) denied();
			const handle = randomBytes(32).toString('hex');
			handles.set(handle, { provider, target, expires });
			return handle;
		},
		resolve(scope: Scope, provider: string, handle: string) {
			const result = handles.get(handle);
			if (!matches(scope) || !result || result.provider !== provider || !(now() < result.expires) ||
				canDiscover(provider, result.target) !== true) return undefined;
			return result.target;
		},
	};
}
