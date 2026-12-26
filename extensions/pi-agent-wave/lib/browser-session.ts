import { gatewayGap, parsePage } from './collection-reader.ts';
import type { publicEvidence } from './public-evidence.ts';
import type { PublicGateway } from './public-gateway.ts';

type Snapshot = { fragment: string; resources: 'none' | 'optional_missing' | 'required_missing' };
type Context = {
	/** Produce one inert collection fragment at a fixed viewport. Bound IPC before decoding. */
	render(document: Uint8Array, signal: AbortSignal): Promise<Snapshot>;
	/** Terminate and reap even if render is still pending. */
	close(): void | Promise<void>;
};

/** Host-only injection. No adapter registered by default. The trusted launcher must verify
 * the specific disposable process outside the page: no profile, secrets, direct networking,
 * scripts, workers, downloads, extensions or background activity. All dependencies denied.
 * Never derive verification from renderer output or a worker-supplied capability flag. */
export interface OfflineRenderer {
	open(): Context;
	verifyIsolation(context: Context): boolean;
	/** Synchronously force termination through the launcher, independent of context IPC. */
	kill(context: Context): undefined;
}

async function dispose(renderer: OfflineRenderer, context: Context, deadline: number): Promise<boolean> {
	const grace = Math.max(0, Math.min(250, deadline - Date.now()));
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => { timer = setTimeout(reject, grace); });
	try {
		await Promise.race([context.close(), timeout]);
		return true;
	} catch {
		try { renderer.kill(context); } catch { /* Never expose launcher diagnostics. */ }
		return false;
	} finally {
		clearTimeout(timer);
	}
}

type Evidence = ReturnType<typeof publicEvidence>;
type Options = {
	gateway: PublicGateway;
	evidence: Evidence;
	scope: Parameters<Evidence['put']>[0];
	/** Absolute host deadline, no later than the job deadline. */
	deadline: number;
	renderer?: OfflineRenderer;
};
const used = new WeakSet<Context>();
const unavailable = Object.freeze({ gap: 'browser_unavailable' });
type Result = { evidenceId: string } | { gap: string };

/** Single navigation and snapshot. Only gateway bytes cross into the process; no URL,
 * request callback, screenshot, form interaction or evaluation channel. */
export function browserSession({ gateway, evidence, scope, deadline, renderer }: Options) {
	const controller = new AbortController();
	const { signal } = controller;
	const close = () => controller.abort();
	let started = false;

	async function navigate(target: unknown, cancellation?: AbortSignal): Promise<Result> {
		if (started || !renderer || typeof renderer.kill !== 'function' || !Number.isSafeInteger(deadline)) return unavailable;
		started = true;
		if (signal.aborted || cancellation?.aborted) return { gap: 'cancelled' };
		const start = Date.now();
		let end = Math.min(deadline, start + 30000);
		if (start >= end) return { gap: 'expired' };
		let expired = false;
		const expire = () => { expired = true; close(); };
		cancellation?.addEventListener('abort', close, { once: true });
		let timer = setTimeout(expire, end - start);
		let context: Context | undefined;
		try {
			const handle = renderer.open();
			if (used.has(handle)) return unavailable;
			used.add(handle);
			context = handle;
			if (renderer.verifyIsolation(handle) !== true) return unavailable;
			const { profile, page, body } = await gateway.read(target, signal);
			if (profile.mode !== 'html') return unavailable;
			end = Math.min(end, start + profile.timeoutMs);
			clearTimeout(timer);
			if (Date.now() >= end || signal.aborted) throw Error();
			timer = setTimeout(expire, end - Date.now());
			const fetched = new Date();
			const stopped = new Promise<never>((_, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
			const snapshot = Promise.resolve().then(() => {
				signal.throwIfAborted();
				if (renderer.verifyIsolation(handle) !== true) throw Error();
				return handle.render(body, signal);
			});
			const result = await Promise.race([snapshot, stopped]);
			if (renderer.verifyIsolation(handle) !== true) return unavailable;
			const { fragment, resources } = result;
			if (resources === 'required_missing') return { gap: resources };
			if (resources !== 'none' && resources !== 'optional_missing') return unavailable;
			if (typeof fragment !== 'string' || Buffer.byteLength(fragment) > profile.maxDecodedBytes ||
				/[\p{Cf}\p{Cs}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(fragment)) return { gap: 'invalid_snapshot' };
			const parsed = parsePage(profile, page, { status: 200, body: fragment }, fetched);
			const [record] = parsed.records;
			if (!record || parsed.records.length !== 1 || parsed.gaps.length) return { gap: 'invalid_snapshot' };
			context = undefined;
			if (!await dispose(renderer, handle, end)) return unavailable;
			if (signal.aborted || Date.now() >= end) throw Error();
			const partial = resources === 'optional_missing';
			const evidenceId = evidence.put(scope, { sourceKey: record.source, itemKey: record.item, safeUrl: record.url,
				fetchedUtc: record.retrievedUtc, mode: 'rendered', status: partial ? 'partial' : 'complete',
				excerpt: JSON.stringify(record.fields), locator: record.support, omissions: partial ? [resources] : [] });
			return { evidenceId };
		} catch (error) {
			if (expired || Date.now() >= end) return { gap: 'expired' };
			if (signal.aborted) return { gap: 'cancelled' };
			const gap = gatewayGap(error);
			return gap === 'read_failed' ? unavailable : { gap };
		} finally {
			clearTimeout(timer);
			cancellation?.removeEventListener('abort', close);
			close();
			if (context && !await dispose(renderer, context, end)) return unavailable;
		}
	}
	return { navigate, close };
}
