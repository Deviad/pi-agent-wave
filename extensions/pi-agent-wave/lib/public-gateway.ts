import { authorizedQuery, sourceProfile, type SourceProfile } from './collection-profile.ts';
import { publicAddress } from './public-address.ts';

export type ResolverPort = (host: string, signal: AbortSignal) => Promise<readonly string[]>;
/** One direct GET only: pin and verify the peer, verify TLS against url.hostname, no proxy,
 * DNS or automatic redirects. Call beforeSend immediately before writing. Bound both wire
 * and decoded streams by maxBytes, and close on abort. */
export type TransportPort = (request: {
	url: URL; address: string; signal: AbortSignal; maxBytes: number; beforeSend: () => void;
}) => Promise<{ status: number; body: Uint8Array; contentType: string; location?: string }>;

type Stage = 'dns' | 'connect' | 'send' | 'redirect' | 'delivery';
export interface GatewayOptions {
	profiles: readonly SourceProfile[];
	resolve: ResolverPort;
	transport: TransportPort;
	/** Synchronously check current attachment, robots and policy. Only literal true permits use. */
	authorize: (source: string, href: string, stage: Stage) => boolean;
	deadline: number;
	now?: () => number;
	maxPages?: number;
	maxRedirects?: number;
}

export type GatewayFailure = 'invalid_profile' | 'invalid_query' | 'denied' | 'expired' | 'cancelled' |
	'page_limit' | 'request_limit' | 'rate_limited' | 'dns_denied' | 'transport_error' | 'redirect_denied' |
	'redirect_limit' | 'overflow' | 'http_error' | 'unsupported_type' | 'empty';

function failure(code: GatewayFailure) {
	return Object.assign(new Error(`[public_gateway] ${code}`), { code });
}

function limit(value: number, ceiling: number) {
	if (!Number.isSafeInteger(value) || value < 0 || value > ceiling) throw failure('invalid_profile');
	return value;
}

function validateProfile(input: SourceProfile) {
	// Parsed profiles have null lastPage for unknown pagination; sourceProfile expects omission.
	const profile = sourceProfile({ ...input, lastPage: input.lastPage === null ? undefined : input.lastPage });
	const { hostname } = new URL(profile.origin);
	if (profile.mode === 'rendered' || hostname.length > 253 || /\.(?:home|lan|corp|localdomain|home\.arpa)$/.test(hostname)) {
		throw failure('invalid_profile');
	}
	return profile;
}

function exactRedirect(location: string | undefined, target: URL) {
	// Compare raw spellings before URL normalization can hide escapes, credentials or dot segments.
	if (!location || location.length > 4096 || /[^\x21-\x7e]|[\\%]/.test(location)) return false;
	const [raw] = location.split('#', 1);
	return raw === target.href || raw === target.pathname + target.search;
}

function validateResult(response: Awaited<ReturnType<TransportPort>>, profile: SourceProfile, robots: boolean) {
	if (response.status === 429) throw failure('rate_limited');
	if (response.status !== 200) throw failure('http_error');
	const mime = robots ? 'text/plain' : profile.mode === 'json' ? 'application/json' : 'text/html';
	if (response.contentType.split(';', 1)[0]?.trim().toLowerCase() !== mime) throw failure('unsupported_type');
	if (!response.body.byteLength) throw failure('empty');
	return { body: response.body, contentType: mime };
}

/** One instance per run, shared by all its approved sources and attempts. */
export class PublicGateway {
	readonly #options: GatewayOptions & { maxPages: number; maxRedirects: number };
	readonly #now: () => number;
	readonly #usage = new Map<string, { pages: number; next: number; nextSend: number }>();
	#pages = 0;

	constructor(options: GatewayOptions) {
		try {
			const profiles = options.profiles.map(validateProfile);
			if (new Set(profiles.map(p => p.key)).size !== profiles.length || !Number.isSafeInteger(options.deadline)) {
				throw failure('invalid_profile');
			}
			this.#options = { ...options, profiles, maxPages: limit(options.maxPages ?? 20, 20),
				maxRedirects: limit(options.maxRedirects ?? 5, 5) };
			this.#now = options.now ?? Date.now;
		} catch { throw failure('invalid_profile'); }
	}

	read(value: unknown, signal?: AbortSignal) {
		return this.#read(value, false, signal);
	}

	robots(source: string, signal?: AbortSignal) {
		return this.#read({ source, page: 1 }, true, signal);
	}

	async #read(value: unknown, robots: boolean, signal?: AbortSignal) {
		let query: ReturnType<typeof authorizedQuery>;
		try { query = authorizedQuery(this.#options.profiles, value); }
		catch { throw failure('invalid_query'); }
		const { profile } = query;
		const url = robots ? new URL('/robots.txt', profile.origin) : query.url;
		const start = this.#now();
		const deadline = Math.min(this.#options.deadline, start + profile.timeoutMs);
		if (signal?.aborted) throw failure('cancelled');
		if (!(start < deadline)) throw failure('expired');
		const usage = this.#usage.get(profile.key) ?? { pages: 0, next: -Infinity, nextSend: -Infinity };
		if (this.#pages >= this.#options.maxPages || usage.pages >= profile.maxPages) throw failure('page_limit');
		if (start < Math.max(usage.next, usage.nextSend)) throw failure('rate_limited');
		this.#pages++;
		usage.pages++;
		usage.next = start + profile.minNavigationIntervalMs;
		this.#usage.set(profile.key, usage);

		const controller = new AbortController();
		const cancel = () => controller.abort(failure('cancelled'));
		signal?.addEventListener('abort', cancel, { once: true });
		const timer = setTimeout(() => controller.abort(failure('expired')), deadline - start);
		const stopped = new Promise<never>((_, reject) => {
			controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
		});
		let navigating = false;
		const check = (stage: Stage) => {
			controller.signal.throwIfAborted();
			if (!(this.#now() < deadline)) throw failure('expired');
			let allowed = false;
			try { allowed = this.#options.authorize(profile.key, url.href, stage) === true; }
			catch { throw failure('denied'); }
			if (!allowed) throw failure('denied');
			controller.signal.throwIfAborted();
			const now = this.#now();
			if (!(now < deadline)) throw failure('expired');
			// Rate-limit actual navigation starts too: slow DNS/TLS can bunch reserved pages.
			if (stage === 'send' && !navigating) {
				if (now < usage.nextSend) throw failure('rate_limited');
				usage.nextSend = now + profile.minNavigationIntervalMs;
				navigating = true;
			}
		};
		try {
			const response = await Promise.race([this.#navigate(profile, url, controller.signal, check, robots), stopped]);
			return { ...response, profile: structuredClone(profile), page: query.page };
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener('abort', cancel);
			controller.abort(failure('cancelled'));
		}
	}

	async #navigate(profile: SourceProfile, url: URL, signal: AbortSignal, check: (stage: Stage) => void, robots: boolean) {
		let remaining = robots ? Math.min(65536, profile.maxDecodedBytes) : profile.maxDecodedBytes;
		for (let hop = 0; ; hop++) {
			if (hop >= profile.maxBrowserRequests) throw failure('request_limit');
			check('dns');
			let addresses: string[];
			try { addresses = [...await this.#options.resolve(url.hostname, signal)]; }
			catch { throw failure('dns_denied'); }
			const address = addresses[0];
			if (!address || !addresses.every(ip => typeof ip === 'string' && publicAddress(ip))) throw failure('dns_denied');
			check('connect');
			const response = await this.#request(url, address, signal, remaining, () => check('send'));
			if (!(response.body instanceof Uint8Array)) throw failure('transport_error');
			remaining -= response.body.byteLength;
			if (remaining < 0) throw failure('overflow');
			if (![301, 302, 303, 307, 308].includes(response.status)) {
				const result = validateResult(response, profile, robots);
				check('delivery');
				return result;
			}
			if (robots || !exactRedirect(response.location, url)) throw failure('redirect_denied');
			if (hop >= this.#options.maxRedirects) throw failure('redirect_limit');
			if (!remaining) throw failure('overflow');
			check('redirect');
		}
	}

	async #request(target: URL, address: string, signal: AbortSignal, maxBytes: number, authorize: () => void) {
		const url = new URL(target);
		let open = true, sent = false;
		let refusal: unknown;
		const beforeSend = () => {
			try {
				if (!open || sent || refusal || url.href !== target.href) throw failure('transport_error');
				authorize();
				sent = true;
			} catch (error) { refusal = error; throw error; }
		};
		try {
			const response = await this.#options.transport({ url, address, signal, maxBytes, beforeSend });
			if (!sent || refusal) throw failure('transport_error');
			return response;
		} catch (error) {
			if (refusal) throw refusal;
			if (error instanceof Error && 'code' in error && error.code === 'byte_limit') throw failure('overflow');
			throw failure('transport_error');
		} finally { open = false; }
	}
}
