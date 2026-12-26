import { isDeepStrictEqual } from 'node:util';
import { approvedSources } from './collection-grant.ts';
import { blockedPage } from './collection-session.ts';
import { readCollectionSnapshot } from './collection-snapshot.ts';
import type { ResolverPort, TransportPort } from './public-gateway.ts';
import { readWebPolicy } from './web-policy.ts';

export interface CollectionBinding {
	version: 2; service: 'wave-collection'; method: 'snapshot'; graph: 'operations'; node: 'source_search';
	runId: string; operation: string; attempt: string; epoch: string; digest: string; expires: number;
}

interface Host {
	agent: string; binding: CollectionBinding; attached: () => unknown;
	attachmentSignal: AbortSignal; signal: AbortSignal; resolve: ResolverPort; transport: TransportPort;
}

const denied = JSON.stringify(blockedPage('source_denied'));

/** One operations snapshot per trusted launch. attached authenticates the current host session,
 * never a worker message. The host aborts attachmentSignal on detach, independently of caller
 * cancellation. The sink consumes the result synchronously, including on replay. */
export function collectionLink({ agent, binding, attached, attachmentSignal, signal, resolve, transport }: Host) {
	const { runId, operation, attempt, epoch, digest, expires } = binding;
	const expected = { version: 2, service: 'wave-collection', method: 'snapshot', graph: 'operations',
		node: 'source_search', runId, operation, attempt, epoch, digest, expires };
	const valid = isDeepStrictEqual(binding, expected) && typeof runId === 'string' && typeof digest === 'string' &&
		typeof operation === 'string' && /^[\w-]{1,128}$/.test(operation) && typeof attempt === 'string' &&
		attempt.startsWith(`${runId}:${operation}:`) && !!attempt.split(':').at(-1)?.trim() &&
		typeof epoch === 'string' && /^[a-f0-9]{32}$/.test(epoch) && Number.isSafeInteger(expires);
	const revoked = new AbortController();
	const active = AbortSignal.any([signal, attachmentSignal, revoked.signal]);
	let cached: string | undefined;
	let revision: number | undefined;
	let freshUntil = expires;
	let busy = false;

	function authenticated() {
		try {
			if (valid && !active.aborted && Date.now() < expires && isDeepStrictEqual(attached(), expected) &&
				!active.aborted && Date.now() < expires) return true;
		} catch { /* Missing attachment is a denial, never a fallback to v1. */ }
		revoked.abort();
		return false;
	}

	function authorized() {
		if (!authenticated()) return false;
		try {
			const approval = approvedSources(agent, digest, runId);
			const policy = readWebPolicy(agent);
			if (approval.graph !== 'operations' || !policy.enabled) return false;
			if (revision === undefined) {
				revision = policy.revision;
				freshUntil = Math.min(expires, approval.deadline, Date.now() + Math.min(...approval.profiles.map(p => p.freshnessMs)));
			}
			return revision === policy.revision && !active.aborted && Date.now() < Math.min(expires, approval.deadline);
		} catch { return false; }
	}

	return async (deliver: (json: string) => void): Promise<void> => {
		if (!authorized()) { deliver(denied); return; }
		if (cached !== undefined) { deliver(Date.now() < freshUntil ? cached : denied); return; }
		if (busy) { deliver(JSON.stringify(blockedPage('budget_exhausted'))); return; }
		busy = true;
		// Also detect silent identity changes while DNS or transport is pending.
		const monitor = setInterval(authenticated, 250);
		monitor.unref();
		try {
			// The reader reserves each page and navigation in the run's private claim before I/O.
			await readCollectionSnapshot({ agent, digest, runId, deadline: expires, signal: active,
				resolve: async (host, abort) => {
					if (!authenticated()) return [];
					return resolve(host, abort);
				},
				transport: async request => {
					if (!authenticated()) throw new Error('source_denied');
					return transport({ ...request, beforeSend() {
						if (!authenticated()) throw new Error('source_denied');
						request.beforeSend();
					} });
				},
			}, json => {
				if (!authorized()) { deliver(denied); return; }
				cached = json;
				deliver(json);
			});
		} finally {
			clearInterval(monitor);
			busy = false;
		}
	};
}
