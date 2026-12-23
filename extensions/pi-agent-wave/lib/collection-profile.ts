export function denied(): never {
	throw new Error('[source_denied] Check the private source approval, run binding, service and deadline.');
}

export function fieldsOf(value: unknown, allowed?: string[]): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value) ||
		(allowed && Object.keys(value).some(k => !allowed.includes(k)))) denied();
	return Object.fromEntries(Object.entries(value));
}

const identifier = /^[a-z][a-z0-9-]{0,47}$/;
const field = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const origin = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const route = /^\/(?:[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*(?:\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)*\/?)?$/;

function integer(n: unknown, min: number, max: number) {
	if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) denied();
	return n;
}

export function sourceKeys(keys: unknown): string[] {
	if (!Array.isArray(keys) || !keys.length || keys.length > 12 || new Set(keys).size !== keys.length ||
		!keys.every((v): v is string => typeof v === 'string' && identifier.test(v))) denied();
	return keys;
}

/** A fixed GET route; no templates, raw selectors, arbitrary query values or credentials. */
export function sourceProfile(value: unknown) {
	const p = fieldsOf(value, ['key', 'origin', 'route', 'mode', 'fields', 'itemKey', 'pageKey', 'freshnessMs',
		'maxPages', 'maxDecodedBytes', 'timeoutMs', 'maxBrowserRequests', 'minNavigationIntervalMs', 'lastPage']);
	const mode = p.mode;
	if (mode !== 'json' && mode !== 'html' && mode !== 'rendered') denied();
	if (typeof p.origin !== 'string' || p.origin.length > 261 || !origin.test(p.origin) ||
		/\.(?:localhost|local|internal|onion)$/.test(p.origin) || !URL.canParse(p.origin) || new URL(p.origin).origin !== p.origin ||
		typeof p.route !== 'string' || p.route.length > 256 || !route.test(p.route)) denied();
	const rules = Object.entries(fieldsOf(p.fields));
	if (!rules.length || rules.length > 16) denied();
	const fields: Record<string, string> = Object.fromEntries(rules.map(([key, rule]) => {
		if (!field.test(key) || typeof rule !== 'string' || !field.test(rule)) denied();
		return [key, rule];
	}));
	if (typeof p.itemKey !== 'string' || !Object.hasOwn(fields, p.itemKey) ||
		(p.pageKey !== null && (typeof p.pageKey !== 'string' || !field.test(p.pageKey)))) denied();
	const maxPages = integer(p.maxPages === undefined ? p.pageKey ? 5 : 1 : p.maxPages, 1, p.pageKey ? 5 : 1);
	return {
		key: sourceKeys([p.key])[0]!, origin: p.origin, route: p.route, mode, fields,
		itemKey: p.itemKey, pageKey: p.pageKey, maxPages,
		lastPage: p.lastPage === undefined ? p.pageKey ? null : 1 : integer(p.lastPage, 1, maxPages),
		freshnessMs: integer(p.freshnessMs, 1, Number.MAX_SAFE_INTEGER),
		maxDecodedBytes: integer(p.maxDecodedBytes === undefined ? 2097152 : p.maxDecodedBytes, 1, 2097152),
		timeoutMs: integer(p.timeoutMs === undefined ? 30000 : p.timeoutMs, 1, 30000),
		maxBrowserRequests: integer(p.maxBrowserRequests === undefined ? 100 : p.maxBrowserRequests, 1, 100),
		minNavigationIntervalMs: integer(p.minNavigationIntervalMs === undefined ? 1000 : p.minNavigationIntervalMs, 1000, 30000),
	} as const;
}

export type SourceProfile = ReturnType<typeof sourceProfile>;

export function authorizedQuery(profiles: readonly SourceProfile[], value: unknown) {
	const query = fieldsOf(value, ['source', 'page']);
	const profile = profiles.find(p => p.key === query.source);
	if (!profile) denied();
	const page = integer(query.page, 1, profile.lastPage ?? profile.maxPages);
	const url = new URL(profile.route, profile.origin);
	if (profile.pageKey) url.searchParams.set(profile.pageKey, String(page));
	return { profile, page, url };
}
