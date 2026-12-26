import { setTimeout as sleep } from 'node:timers/promises';
import { approvedSources } from './collection-grant.ts';
import { authorizedQuery } from './collection-profile.ts';
import { collectionGuard } from './collection-policy.ts';
import { collectionPage } from './collection-page.ts';
import { gatewayGap, type CollectionReply } from './collection-reader.ts';
import { permitsPublicRead } from './collection-robots.ts';
import { chargeNavigation, chargePage, indexReply } from './collection-usage.ts';
import { PublicGateway, type ResolverPort, type TransportPort } from './public-gateway.ts';

interface Session {
	agent: string; digest: string; runId: string; graph: 'research' | 'operations'; request: unknown;
	resolve: ResolverPort; transport: TransportPort; signal: AbortSignal; deadline?: number;
}

export function blockedPage(reason: string): CollectionReply {
	return { status: 'blocked', records: [], gaps: [reason], nextPage: null };
}

export async function readCollectionPage(options: Session): Promise<CollectionReply> {
	const { agent, digest, runId, graph, resolve, transport } = options;
	let guard: ReturnType<typeof collectionGuard> | undefined;
	try {
		const approval = approvedSources(agent, digest, runId);
		if (approval.graph !== graph) return blockedPage('source_denied');
		const { profile, page, url } = authorizedQuery(approval.profiles, options.request);
		if (profile.mode === 'rendered') return blockedPage('reader_unavailable');
		const active = collectionGuard(agent, digest, runId, graph, profile.key);
		guard = active;
		if (!active.check(url.href)) return blockedPage('reader_unavailable');
		const deadline = Math.min(approval.deadline, Date.now() + profile.timeoutMs, options.deadline ?? Infinity);
		const signal = AbortSignal.any([options.signal, active.signal, AbortSignal.timeout(profile.timeoutMs)]);
		signal.throwIfAborted();
		if (profile.maxBrowserRequests < 2 || !chargePage(approval.receipt, profile.key, profile.maxPages)) {
			return blockedPage('budget_exhausted');
		}
		const gateway = (expected: string, remaining: number, requests: number) => new PublicGateway({
			profiles: [{ ...profile, maxDecodedBytes: remaining, maxBrowserRequests: requests }],
			resolve, transport, deadline, maxRedirects: 0,
			authorize: (key, href, stage) => key === profile.key && href === expected && active.check(href) &&
				(stage !== 'send' || chargeNavigation(approval.receipt, profile.origin, profile.minNavigationIntervalMs)),
		});
		const robots = await gateway(profile.origin + '/robots.txt', profile.maxDecodedBytes, 1).robots(profile.key, signal);
		const text = new TextDecoder('utf-8', { fatal: true }).decode(robots.body);
		if (!permitsPublicRead(text)) return blockedPage('robots_denied');
		const remaining = profile.maxDecodedBytes - robots.body.byteLength;
		if (remaining < 1) return blockedPage('budget_exhausted');
		await sleep(profile.minNavigationIntervalMs, undefined, { signal });
		const reader = gateway(url.href, remaining, profile.maxBrowserRequests - 1);
		const reply = await collectionPage(reader, { source: profile.key, page }, signal);
		if (signal.aborted || Date.now() >= deadline || !active.check(url.href)) return blockedPage('source_denied');
		const indexed = indexReply(approval.receipt, profile.key, reply);
		return !signal.aborted && Date.now() < deadline && active.check(url.href) ? indexed : blockedPage('source_denied');
	} catch (error) {
		return blockedPage(gatewayGap(error) ?? 'source_denied');
	} finally { guard?.close(); }
}
