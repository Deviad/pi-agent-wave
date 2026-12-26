import { fieldsOf } from './collection-profile.ts';
import { publicEvidence } from './public-evidence.ts';
import { canonicalWebHost } from './web-policy.ts';

type Evidence = ReturnType<typeof publicEvidence>;
type Observation = Parameters<Evidence['put']>[1];
type Status = Observation['status'];
export type DiscoveryProfile = Readonly<{
	version: 2; kind: 'discovery'; enabled: true; runId: string; profileDigest: string;
	provider: string; templates: Readonly<Record<string, string>>; expires: number; freshnessMs: number;
}>;

/** Host-only ports. Authenticate the entire frozen profile against the init grant. Readers enforce
 * gateway policy, deadlines and transport budgets and return sanitized data, never raw responses. */
type Ports = {
	now: () => number;
	authorize: (profile: DiscoveryProfile) => boolean;
	allowed: (url: string) => boolean;
	canRead: Parameters<typeof publicEvidence>[1]['canRead'];
	search: (provider: string, query: string) => Promise<{ status: Status; targets: readonly string[] }>;
	read: (target: string) => Promise<Observation>;
};
type SearchResult = { status: Status; handles: string[]; reason?: string };
type ReadResult = { status: Status; evidenceId?: string; reason?: string };

function canonical(value: string) {
	if (typeof value !== 'string' || value.length > 2048) return false;
	const url = new URL(value);
	return url.protocol === 'https:' && url.href === value && !url.username && !url.password && !url.port &&
		!value.includes('#') && canonicalWebHost(url.hostname) === url.hostname;
}

function freezeProfile(input: unknown): DiscoveryProfile {
	const { version, kind, enabled, runId, profileDigest, provider, templates, expires, freshnessMs } = fieldsOf(input,
		['version', 'kind', 'enabled', 'runId', 'profileDigest', 'provider', 'templates', 'expires', 'freshnessMs']);
	if (version !== 2 || kind !== 'discovery' || enabled !== true || typeof runId !== 'string' ||
		typeof profileDigest !== 'string' || typeof provider !== 'string' || !canonical(provider) ||
		typeof expires !== 'number' || !Number.isSafeInteger(expires) || typeof freshnessMs !== 'number') throw new Error();
	const entries = Object.entries(fieldsOf(templates));
	if (!entries.length || entries.length > 20) throw new Error();
	const queries: Record<string, string> = {};
	for (const [key, query] of entries) {
		if (!/^[a-z][a-z0-9-]{0,47}$/.test(key) || typeof query !== 'string' || !query.trim() ||
			Buffer.byteLength(query) > 512 || /[\x00-\x1f\x7f]/.test(query)) throw new Error();
		queries[key] = query;
	}
	return Object.freeze({ version, kind, enabled, runId, profileDigest, provider, templates: Object.freeze(queries), expires, freshnessMs });
}

/** Construct once per run on the trusted host. Only template keys and opaque handles cross the worker boundary. */
export function discoveryLink(input: unknown, ports: Ports) {
	try {
		const profile = freezeProfile(input);
		const { now, authorize, allowed, canRead, search, read } = ports;
		if (![now, authorize, allowed, canRead, search, read].every(port => typeof port === 'function')) throw new Error();
		const { provider, expires, freshnessMs } = profile;
		const live = () => now() < expires && authorize(profile) === true && allowed(provider) === true;
		if (!live()) throw new Error();
		const evidence = publicEvidence(profile, { now, freshnessMs, canRead,
			canDiscover: (source, target) => source === provider && canonical(target) && live() && allowed(target) === true });
		const pages = new Map<string, number>();
		let remaining = 20;
		function charge(url: string) {
			const origin = new URL(url).origin;
			const used = pages.get(origin) ?? 0;
			if (!remaining || used >= 5) return false;
			remaining--;
			pages.set(origin, used + 1);
			return true;
		}
		return {
			async search(key: string): Promise<SearchResult> {
				const blocked: SearchResult = { status: 'blocked', handles: [], reason: 'search_unavailable' };
				try {
					if (typeof key !== 'string' || !Object.hasOwn(profile.templates, key) || !live() || !charge(provider)) return blocked;
					const { targets, status } = await search(provider, profile.templates[key]);
					if (!live() || !Array.isArray(targets) || (status !== 'complete' && status !== 'partial')) return blocked;
					const handles: string[] = [];
					for (const target of targets.slice(0, 20)) {
						try { handles.push(evidence.issue(profile, provider, target, expires)); }
						catch { /* A refused destination is a gap, not an empty match set. */ }
					}
					if (status === 'complete' && handles.length === targets.length) return { status, handles };
					return handles.length ? { status: 'partial', handles, reason: 'incomplete_results' } : blocked;
				} catch { return blocked; }
			},
			async read(handle: string): Promise<ReadResult> {
				const blocked: ReadResult = { status: 'blocked', reason: 'destination_unavailable' };
				try {
					const target = evidence.resolve(profile, provider, handle);
					if (!target || !charge(target)) return blocked;
					const observation = await read(target);
					if (observation.safeUrl !== target || evidence.resolve(profile, provider, handle) !== target) return blocked;
					const evidenceId = evidence.put(profile, observation);
					evidence.release(profile, evidenceId, 'synthesis');
					return { status: observation.status, evidenceId };
				} catch { return blocked; }
			},
			cite(evidenceId: string, reader: string) {
				return evidence.lookup(profile, evidenceId, reader);
			},
		};
	} catch { throw new Error('reader_unavailable'); }
}
