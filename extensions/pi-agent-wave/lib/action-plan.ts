import { createHash, randomBytes } from 'node:crypto';

type Rule = {
	name: string;
	kind: 'public' | 'private' | 'hidden' | 'file';
	maxBytes: number;
	maxValues?: number;
	optional?: boolean;
};
type Values = { name: string; values: readonly string[] };
type Binding = {
	intentId: string; runId: string; operationId: string; attemptId: string;
	policyRevision: string; sessionId: string; pageId: string; deadline: number;
};

/** Host input. Only publicFields comes from a proposal. Resolve the registration and
 * operator-selected references locally; do not merge a proposal into this object. */
export type PlanInput = Binding & {
	form: {
		kind: 'public'; adapter: string; version: string; origin: string; route: string;
		method: 'POST'; effect: string; schema: readonly Rule[];
	};
	publicFields: readonly Values[];
	privateFields: readonly (Values & { ref: string })[];
	attachments: readonly { name: string; ref: string; filename: string; bytes: Uint8Array }[];
};

type Field = Readonly<Values & { kind: 'public' | 'private' | 'hidden'; ref?: string }>;
type FileIdentity = Readonly<{ name: string; ref: string; filename: string; size: number; digest: string }>;

/** Private, process-local capability. Persist only the identity for claims, not this object. */
export type ActionPlan = Readonly<Binding & {
	version: 1; id: string; nonce: string; digest: string; created: number; expires: number;
	adapter: string; adapterVersion: string; origin: string; route: string; method: 'POST';
	effect: string; encoding: string; fields: readonly Field[]; attachments: readonly FileIdentity[];
	hiddenDigests: Readonly<Record<string, string>>; omitted: readonly string[];
	/** Exact POST body. Each access returns a defensive copy. */
	sealedBytes: Buffer;
}>;

const issued = new WeakSet<ActionPlan>();
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const originPattern = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function requireValid(condition: unknown): asserts condition {
	if (!condition) throw new Error('unsupported_action');
}

function text(value: string, limit = 256): string {
	requireValid(typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= limit && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value));
	return value;
}

function registration({ form }: PlanInput): Rule[] {
	requireValid(form.kind === 'public' && form.method === 'POST' && Object.keys(form).every(key =>
		['kind', 'method', 'origin', 'route', 'adapter', 'version', 'effect', 'schema'].includes(key)));
	const origin = text(form.origin, 261);
	const route = text(form.route, 1024);
	requireValid(originPattern.test(origin) && !/\.(?:localhost|local|internal|onion|home|lan|corp|localdomain|home\.arpa)$/.test(origin)
		&& URL.canParse(origin) && new URL(origin).origin === origin);
	requireValid(/^\/[a-zA-Z0-9._~/-]*$/.test(route) && !route.includes('//') && new URL(route, origin).href === origin + route);
	requireValid(Array.isArray(form.schema) && form.schema.length > 0 && form.schema.length <= 64);
	const names = new Set<string>();
	for (const rule of form.schema) {
		requireValid(/^[A-Za-z][A-Za-z0-9_-]*$/.test(text(rule.name, 64)) && !names.has(rule.name));
		names.add(rule.name);
		requireValid(['public', 'private', 'hidden', 'file'].includes(rule.kind) &&
			(rule.optional === undefined || typeof rule.optional === 'boolean'));
		const count = rule.maxValues ?? 1;
		requireValid(Number.isSafeInteger(count) && count > 0 && count <= (rule.kind === 'file' ? 1 : 16));
		requireValid(Number.isSafeInteger(rule.maxBytes) && rule.maxBytes > 0 && rule.maxBytes <= (rule.kind === 'file' ? 8388608 : 8192));
	}
	return [...form.schema].sort((a, b) => a.name < b.name ? -1 : 1);
}

function serialize(input: PlanInput, rules: Rule[], boundary: string) {
	const fields: Field[] = [];
	const attachments: FileIdentity[] = [];
	const omitted: string[] = [];
	const hiddenDigests: Record<string, string> = {};
	const parts: Buffer[] = [];
	let remaining = 8388608;
	let remainingText = 32768;
	function append(value: Buffer | string) {
		remaining -= Buffer.byteLength(value);
		requireValid(remaining >= 0);
		parts.push(typeof value === 'string' ? Buffer.from(value) : value);
	}
	for (const group of [input.publicFields, input.privateFields, input.attachments]) {
		requireValid(Array.isArray(group) && group.length <= rules.length);
	}
	for (const field of input.publicFields) {
		requireValid(field && Object.keys(field).every(key => key === 'name' || key === 'values'));
	}
	for (const { name, kind, optional, maxBytes, maxValues = 1 } of rules) {
		const header = `--${boundary}\r\nContent-Disposition: form-data; name="${name}"`;
		if (kind === 'file') {
			const file = input.attachments.find(item => item.name === name);
			if (!file && optional) { omitted.push(name); continue; }
			requireValid(file && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text(file.filename, 128)));
			requireValid(file.bytes instanceof Uint8Array && file.bytes.byteLength <= maxBytes);
			const bytes = Buffer.from(file.bytes);
			requireValid(!bytes.includes(boundary));
			attachments.push(Object.freeze({ name, filename: file.filename, ref: text(file.ref), size: bytes.length, digest: hash(bytes) }));
			append(`${header}; filename="${file.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
			append(bytes);
			append('\r\n');
			continue;
		}
		const selection = input.privateFields.find(item => item.name === name);
		const field = kind === 'public' ? input.publicFields.find(item => item.name === name) : selection;
		if (!field && optional) { omitted.push(name); continue; }
		requireValid(field && Array.isArray(field.values) && field.values.length > 0 && field.values.length <= maxValues);
		const values = Object.freeze([...field.values]);
		for (const value of values) {
			requireValid(typeof value === 'string' && Buffer.byteLength(value) <= maxBytes && !/[\p{Cs}\0]/u.test(value) && !value.includes(boundary));
			remainingText -= Buffer.byteLength(value);
			requireValid(remainingText >= 0);
			append(`${header}\r\n\r\n${value}\r\n`);
		}
		if (kind === 'hidden') hiddenDigests[name] = hash(JSON.stringify(values));
		fields.push(Object.freeze({ name, kind, values, ...(selection && { ref: text(selection.ref) }) }));
	}
	// Every entry must have matched one distinct registered slot of the right kind.
	requireValid(fields.length === input.publicFields.length + input.privateFields.length && attachments.length === input.attachments.length);
	append(`--${boundary}--\r\n`);
	return { body: Buffer.concat(parts), fields: Object.freeze(fields), attachments: Object.freeze(attachments),
		hiddenDigests: Object.freeze(hiddenDigests), omitted: Object.freeze(omitted) };
}

export function preparePlan(input: PlanInput, now: number): ActionPlan {
	const rules = registration(input);
	const { form, deadline } = input;
	requireValid(Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(deadline) && deadline > now && deadline <= 8640000000000000);
	const nonce = randomBytes(24).toString('hex');
	const boundary = `wave-${nonce}`;
	const { body, ...payload } = serialize(input, rules, boundary);
	const binding = {
		version: 1 as const, id: randomBytes(16).toString('hex'), nonce, created: now, expires: Math.min(now + 300000, deadline), deadline,
		intentId: text(input.intentId), runId: text(input.runId), operationId: text(input.operationId), attemptId: text(input.attemptId),
		policyRevision: text(input.policyRevision), sessionId: text(input.sessionId), pageId: text(input.pageId),
		adapter: text(form.adapter), adapterVersion: text(form.version), origin: form.origin, route: form.route, method: form.method,
		effect: text(form.effect, 1024), encoding: `multipart/form-data; boundary=${boundary}`, ...payload,
	};
	const digest = createHash('sha256').update(JSON.stringify(binding)).update('\0').update(body).digest('hex');
	const plan = Object.freeze({ ...binding, digest, get sealedBytes() { return Buffer.from(body); } });
	issued.add(plan);
	return plan;
}

// Only the original deeply frozen snapshot can pass; copied/rehashed data is not a seal.
export function validatePlan(plan: ActionPlan, now: number): void {
	requireValid(issued.has(plan) && Number.isSafeInteger(now) && now >= plan.created && now < plan.expires);
}

function quote(value: string): string {
	return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0)?.toString(16)}}`);
}

/** Trusted local display only. Rendering never grants consent. */
export function previewPlan(plan: ActionPlan, now: number, options?: { reveal: boolean }): string {
	validatePlan(plan, now);
	const reveal = options && Object.hasOwn(options, 'reveal') && options.reveal === true;
	return [
		`${plan.method} ${plan.origin}${plan.route}`, `Effect: ${quote(plan.effect)}`, `Intent: ${quote(plan.intentId)}`,
		`Encoding: ${plan.encoding}`,
		...plan.fields.map(field => `${field.name}: ${field.kind !== 'public' && !reveal
			? 'redacted' : field.values.map(quote).join(', ')} (${field.kind})`),
		...plan.omitted.map(name => `${name}: omitted`),
		...plan.attachments.map(file => `${file.name}: ${quote(file.filename)} (${quote(file.ref)}, ${file.size} bytes, SHA-256 ${file.digest})`),
		`Expires: ${new Date(plan.expires).toISOString()}`, `Plan: ${plan.id} SHA-256 ${plan.digest}`,
		'Preview only. A separate Submit once decision is required.',
	].join('\n');
}
