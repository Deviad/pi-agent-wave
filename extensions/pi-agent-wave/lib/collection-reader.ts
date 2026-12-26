import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { authorizedQuery, type SourceProfile } from './collection-profile.ts';
import type { GatewayFailure } from './public-gateway.ts';

const gatewayFailures: readonly GatewayFailure[] = [
	'invalid_profile', 'invalid_query', 'denied', 'expired', 'cancelled', 'page_limit', 'request_limit',
	'rate_limited', 'dns_denied', 'transport_error', 'redirect_denied', 'redirect_limit', 'overflow',
	'http_error', 'unsupported_type', 'empty',
];

export function gatewayGap(error: unknown): GatewayFailure | 'read_failed' {
	if (error instanceof Error && 'code' in error) {
		const candidate = error.code;
		const code = gatewayFailures.find(value => value === candidate);
		if (code && error.message === `[public_gateway] ${code}`) return code;
	}
	return 'read_failed';
}

type Page = { status: number; body: string };
/** Trusted adapter rechecks authorization per call, enforces transport limits while decoding and honors abort. */
export type AuthorizedRead = (profile: SourceProfile, page: number, signal: AbortSignal) => Promise<Page>;

type Observation = {
	source: string; url: string; retrievedUtc: string; mode: SourceProfile['mode']; digest: string;
	item: string; fields: Record<string, string | null>; support: string;
};
export type CollectionReply = {
	status: 'complete' | 'partial' | 'blocked'; records: Observation[]; gaps: string[]; nextPage: number | null;
};

const maxRecords = 500;
const maxEvidenceBytes = 256 * 1024;
const challenge = /\b(?:captcha|recaptcha|hcaptcha|challenge|login|sign[ -]?in|log in|authentication required|access denied|verify (?:that )?you are human|just a moment)\b/i;

function gap(reason: string, records: Observation[] = []): CollectionReply {
	return { status: records.length ? 'partial' : 'blocked', records, gaps: [reason], nextPage: null };
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Flat scalar rows in a JSON array or exactly {items: [...]}. No paths or pagination hints. */
function jsonRows(body: string) {
	const root: unknown = JSON.parse(body);
	const rows: unknown = object(root) && Object.keys(root).length === 1 ? root.items : root;
	if (!Array.isArray(rows) || rows.length > maxRecords || !rows.every(object)) throw Error();
	// JSON.parse collapses duplicate names. Each member separator outside a JSON string
	// must account for exactly one surviving key, including the optional wrapper.
	let members = Array.isArray(root) ? 0 : 1;
	for (const row of rows) {
		if (Object.values(row).some(value => value !== null && typeof value === 'object')) throw Error();
		members += Object.keys(row).length;
	}
	let quoted = false;
	for (let i = 0; i < body.length; i++) {
		if (quoted && body[i] === '\\') i++;
		else if (body[i] === '"') quoted = !quoted;
		else if (!quoted && body[i] === ':') members--;
	}
	if (members !== 0) throw Error();
	return { rows, prefix: Array.isArray(root) ? '$' : '$.items' };
}

const entities = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);

/** Only <section data-collection> containing zero or more <article> rows of
 * <span data-field="identifier">text</span>. Literal tags, five named entities,
 * no other attributes, markup, comments or active content. Consume the entire fragment. */
function htmlRows(body: string) {
	let offset = 0;
	function take(pattern: RegExp) {
		pattern.lastIndex = offset;
		const match = pattern.exec(body);
		if (!match) throw Error();
		offset = pattern.lastIndex;
		return match;
	}
	const rows: Record<string, string>[] = [];
	take(/\s*<section data-collection>\s*/y);
	while (body.startsWith('<article>', offset)) {
		if (rows.length >= maxRecords) throw Error();
		take(/<article>\s*/y);
		const row = new Map<string, string>();
		while (body.startsWith('<span ', offset)) {
			const [, key, text] = take(/<span data-field="([a-zA-Z][a-zA-Z0-9_-]{0,47})">([^<]*)<\/span>\s*/y);
			if (row.has(key) || row.size >= 16 || /&(?!(?:amp|lt|gt|quot|apos);)/.test(text)) throw Error();
			row.set(key, text.replace(/&(\w+);/g, (_, name: string) => entities.get(name)!));
		}
		take(/<\/article>\s*/y);
		rows.push(Object.fromEntries(row));
	}
	take(/<\/section>\s*$/y);
	return { rows, prefix: 'article' };
}

function project(profile: SourceProfile, row: Record<string, unknown>) {
	const fields: Observation['fields'] = {};
	for (const [key, name] of Object.entries(profile.fields)) {
		const value = Object.hasOwn(row, name) ? row[name] : null;
		if (value !== null && typeof value !== 'string' && typeof value !== 'boolean' &&
			!(typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))) throw Error();
		const text = value === null ? null : String(value);
		if (text !== null && Buffer.byteLength(text) > 1024) throw Error();
		fields[key] = text;
	}
	const item = fields[profile.itemKey];
	if (!item?.trim()) throw Error();
	return { item, fields };
}

/** Repetition concerns identity; only identical projections can be discarded. */
function observationIndex() {
	const items = new Set<string>();
	const projections = new Set<string>();
	let repeated = false;
	return {
		get repeated() { return repeated; },
		add(record: Observation) {
			if (items.has(record.item)) repeated = true;
			items.add(record.item);
			const key = JSON.stringify(record.fields);
			if (projections.has(key)) return false;
			projections.add(key);
			return true;
		},
	};
}

/** Parse one already authorized response. Only explicit empty lists or a known last page prove completion. */
export function parsePage(profile: SourceProfile, page: number, input: Page, retrieved = new Date()): CollectionReply {
	if (profile.mode === 'rendered') return gap('reader_unavailable');
	if (input.status === 401 || input.status === 403) return gap('access_denied');
	if (input.status !== 200) return gap(input.status === 429 ? 'rate_limited' : 'read_failed');
	if (Buffer.byteLength(input.body) > profile.maxDecodedBytes) return gap('budget_exhausted');
	if (challenge.test(input.body)) return gap('access_denied');
	try {
		const { url } = authorizedQuery([profile], { source: profile.key, page });
		const { rows, prefix } = profile.mode === 'json' ? jsonRows(input.body) : htmlRows(input.body);
		const digest = createHash('sha256').update(input.body).digest('hex');
		const records: Observation[] = [];
		const seen = observationIndex();
		let bytes = 0;
		for (const [index, row] of rows.entries()) {
			if (Object.entries(row).some(([key, value]) => challenge.test(key) ||
				(typeof value === 'string' && challenge.test(value)))) return gap('access_denied');
			const record = { source: profile.key, mode: profile.mode, url: url.href, retrievedUtc: retrieved.toISOString(),
				digest, ...project(profile, row), support: `${prefix}[${index}]` };
			bytes += Buffer.byteLength(JSON.stringify(record));
			if (bytes > maxEvidenceBytes) return gap('budget_exhausted');
			if (seen.add(record)) records.push(record);
		}
		if (seen.repeated) return gap('repeated_page', records);
		if (page === profile.lastPage || (!records.length && profile.lastPage === null)) {
			return { status: 'complete', records, gaps: [], nextPage: null };
		}
		if (page === profile.maxPages) return gap('budget_exhausted', records);
		return { status: 'partial', records, gaps: [], nextPage: page + 1 };
	} catch { return gap('invalid_page'); }
}

async function readPage(profile: SourceProfile, page: number, read: AuthorizedRead) {
	const controller = new AbortController();
	const deadline = performance.now() + profile.timeoutMs;
	const timer = setTimeout(() => controller.abort(), profile.timeoutMs);
	try {
		const timeout = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject()));
		const input = await Promise.race([timeout, read(profile, page, controller.signal)]);
		const result = parsePage(profile, page, input);
		return performance.now() >= deadline ? gap('timeout') : result;
	} catch (error) { return gap(controller.signal.aborted ? 'timeout' : gatewayGap(error)); }
	finally { clearTimeout(timer); }
}

/** Sequential numbered reads only. Deduplicate identical observations by stable item and projected
 * fields; retain differing observations with their page attribution. No retries or remote links. */
export async function collectPages(profile: SourceProfile, read: AuthorizedRead): Promise<CollectionReply> {
	if (profile.mode === 'rendered') return gap('reader_unavailable');
	const records: Observation[] = [];
	const seen = observationIndex();
	let bytes = 0;
	let earliest = 0;
	let sawEmpty = false;
	for (let page = 1; page <= (profile.lastPage ?? profile.maxPages); page++) {
		while (performance.now() < earliest) await sleep(Math.ceil(earliest - performance.now()));
		const reply = await readPage(profile, page, read);
		// The transport may send long after lookup starts. Completion is a safe upper bound.
		earliest = performance.now() + profile.minNavigationIntervalMs;
		for (const record of reply.records) {
			if (!seen.add(record)) continue;
			bytes += Buffer.byteLength(JSON.stringify(record));
			if (records.length >= maxRecords || bytes > maxEvidenceBytes) return gap('budget_exhausted', records);
			records.push(record);
		}
		if (seen.repeated) return gap('repeated_page', records);
		if (reply.gaps.length) return gap(reply.gaps[0], records);
		if (!reply.records.length) {
			if (sawEmpty) return gap('repeated_page', records);
			sawEmpty = true;
		}
		if (reply.status === 'complete') return { ...reply, records };
	}
	return gap('budget_exhausted', records);
}
