import { approvedSources } from './collection-grant.ts';
import { collectionGuard } from './collection-policy.ts';
import type { CollectionReply } from './collection-reader.ts';
import { blockedPage, readCollectionPage } from './collection-session.ts';
import type { ResolverPort, TransportPort } from './public-gateway.ts';

interface Snapshot {
	agent: string; digest: string; runId: string; deadline: number; signal: AbortSignal;
	resolve: ResolverPort; transport: TransportPort;
}

type HeldPage = { origin: string; guard: ReturnType<typeof collectionGuard>; reply: CollectionReply };

function envelope(pages: HeldPage[], gaps: Set<string>) {
	const records: CollectionReply['records'] = [];
	let successful = false;
	for (const { reply } of pages) {
		if (reply.status !== 'blocked') successful = true;
		for (const gap of reply.gaps) gaps.add(gap);
		if (reply.nextPage !== null) gaps.add('partial_traversal');
	}
	const encode = () => JSON.stringify({ status: !gaps.size ? 'complete' : successful ? 'partial' : 'blocked',
		records, gaps: [...gaps], nextPage: null });
	// Reserve space for the truncation gap and status change, including JSON punctuation.
	let remaining = 256 * 1024 - Buffer.byteLength(encode()) - Buffer.byteLength(',"budget_exhausted"');
	for (const { reply } of pages) {
		for (const record of reply.records) {
			remaining -= Buffer.byteLength(JSON.stringify(record)) + (records.length ? 1 : 0);
			if (remaining < 0 || records.length === 500) {
				gaps.add('budget_exhausted');
				return encode();
			}
			records.push(record);
		}
	}
	return encode();
}

/** Offline operations snapshot: one first page per approved source. The sink must deliver synchronously. */
export async function readCollectionSnapshot(options: Snapshot, deliver: (json: string) => void): Promise<void> {
	const { agent, digest, runId, signal } = options;
	let approval: ReturnType<typeof approvedSources>;
	try { approval = approvedSources(agent, digest, runId); }
	catch { deliver(JSON.stringify(blockedPage('source_denied'))); return; }
	if (approval.graph !== 'operations') { deliver(JSON.stringify(blockedPage('source_denied'))); return; }
	const deadline = Math.min(approval.deadline, options.deadline);
	const budget = deadline - Date.now();
	if (!Number.isSafeInteger(options.deadline) || budget <= 0 || budget > 2_147_483_647) {
		deliver(JSON.stringify(blockedPage('timeout')));
		return;
	}
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), budget);
	const held: HeldPage[] = [];
	const gaps = new Set<string>();
	try {
		for (const profile of approval.profiles) {
			if (signal.aborted) break;
			if (profile.mode === 'rendered') { gaps.add('reader_unavailable'); continue; }
			const remaining = Math.min(profile.timeoutMs, deadline - Date.now());
			if (timeout.signal.aborted || remaining <= profile.minNavigationIntervalMs) {
				gaps.add('timeout');
				continue;
			}
			const guard = collectionGuard(agent, digest, runId, 'operations', profile.key);
			const page = { origin: profile.origin, guard, reply: blockedPage('source_denied') };
			held.push(page);
			if (!guard.check(profile.origin)) continue;
			const reply = await readCollectionPage({ ...options, deadline, graph: 'operations', request: { source: profile.key, page: 1 },
				signal: AbortSignal.any([signal, timeout.signal, guard.signal]) });
			page.reply = timeout.signal.aborted || Date.now() >= deadline ? blockedPage('timeout') : reply;
		}
		// Serialize first, then recheck the original revisions. Rebuild without revoked pages, including empty successes.
		let pages = held;
		while (!signal.aborted && Date.now() < approval.deadline) {
			const json = envelope(pages, new Set(gaps));
			const current = pages.filter(page => page.guard.check(page.origin));
			if (current.length === pages.length) {
				if (Date.now() < approval.deadline) { deliver(json); return; }
				break;
			}
			gaps.add('source_denied');
			pages = current;
		}
		deliver(JSON.stringify(blockedPage('source_denied')));
	} finally {
		clearTimeout(timer);
		for (const page of held) page.guard.close();
	}
}
