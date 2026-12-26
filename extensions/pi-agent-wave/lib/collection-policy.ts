import { approvedSources } from './collection-grant.ts';
import { readWebPolicy } from './web-policy.ts';

/** The gateway supplies canonical URLs and separately enforces routes and query fields. */
export function collectionGuard(agent: string, digest: string, runId: string, graph: 'research' | 'operations', source: string) {
	const controller = new AbortController();
	const { signal } = controller;
	let revision: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function close() {
		clearTimeout(timer);
		controller.abort();
	}

	function current() {
		if (signal.aborted) return;
		try {
			const approval = approvedSources(agent, digest, runId);
			const profile = approval.profiles.find(p => p.key === source);
			const policy = readWebPolicy(agent);
			if (approval.graph === graph && profile && policy.enabled && approval.deadline > Date.now() &&
				(revision === undefined || revision === policy.revision) &&
				(policy.mode === 'allow_all' || policy.hosts.includes(new URL(profile.origin).hostname))) {
				revision = policy.revision;
				return { origin: profile.origin, deadline: approval.deadline };
			}
		} catch { /* Missing or unreadable authority revokes this guard. */ }
		close();
	}

	function poll() {
		const active = current();
		if (!active) return;
		timer = setTimeout(poll, Math.min(250, active.deadline - Date.now()));
		timer.unref();
	}

	function check(href: string): boolean {
		const active = current();
		if (!active) return false;
		const url = URL.parse(href);
		return url !== null && url.origin === active.origin && (href === active.origin || href.startsWith(`${active.origin}/`));
	}

	poll();
	return { check, signal, close };
}
