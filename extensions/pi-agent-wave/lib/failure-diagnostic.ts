import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RuntimeAttempt } from './runtime-results.ts';

export function readPublishedRecord(path: string, limit = 16 * 1024 * 1024): Buffer {
	if (!lstatSync(path).isFile()) throw new Error('expected regular settlement record');
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1 || info.size > limit || (info.mode & 0o077) !== 0) throw new Error('unsafe settlement record');
		return readFileSync(fd);
	} finally { closeSync(fd); }
}

const causes = new Map([
	['provider.request', 'provider request failed; inspect frozen route and retry eligibility'],
	['provider.stream', 'provider stream failed; inspect frozen route and retry eligibility'],
	['provider.deadline', 'provider proposal deadline exceeded; inspect frozen route and retry eligibility'],
	['proposal.invalid', 'invalid proposal; check the currently offered tools and their required fields'],
	['snapshot.unknown-key', 'snapshot key refused; check exact frozen inventory keys'],
	['snapshot.invalid-offset', 'snapshot range refused; check frozen inventory lengths and offsets'],
	['guest.program-failed', 'guest execution failed; inspect private evidence'],
	['verification.timeout', 'VM verification timed out; inspect private verification evidence'],
	['inventory.missing-owned-edit', 'missing owned edit; check the expected deliverable'],
	['inventory.unowned-change', 'out-of-scope write; check ownership without widening it'],
	['inventory.read-only-mismatch', 'read-only workspace changed; inspect private evidence'],
]);
export const proposalReasons: ReadonlySet<string> = new Set(['snapshot.unknown-key', 'snapshot.invalid-offset', 'syntax', 'duplicate-key', 'blocks', 'envelope', 'argument-integrity', 'schema-policy', 'stop', 'validator-failure']);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

const guestLabels = new Map([
	['setup.failed', 'guest setup failed'],
	['spawn.argument-too-long', 'guest could not start program; argument list too long'],
	['spawn.failed', 'guest could not start program'],
	['wait.timeout', 'guest child exceeded its execution deadline'],
	['wait.failed', 'guest could not wait for child'],
	['cleanup.failed', 'guest child cleanup failed'],
	['inventory.metadata', 'workspace inventory rejected file metadata'],
	['inventory.entry-count', 'workspace inventory exceeded entry count limit'],
	['inventory.path-length', 'workspace inventory exceeded path length limit'],
	['inventory.file-size', 'workspace inventory exceeded file size limit'],
	['inventory.tree-size', 'workspace inventory exceeded tree size limit'],
	['inventory.file-type', 'workspace inventory rejected file type'],
	['inventory.link-count', 'workspace inventory rejected link count'],
	['inventory.failed', 'workspace inventory failed'],
	['verify.failed', 'guest verification failed'],
	['encode.failed', 'guest result serialization failed'],
]);
const exceptions = new Set(['ValueError', 'TypeError', 'KeyError', 'TimeoutExpired', 'OSError', 'SubprocessError', 'other']);
const counter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Mirror valid_guest_detail; only a final execute can accompany a claimed launch. */
function guestLabel(value: unknown, ambiguous: boolean): string | undefined {
	if (!record(value) || Object.keys(value).length !== 10) return;
	const { kind, phase, reason, exception, elapsedMs, programBytes, timeoutMs, entriesVisited, observedBytes, limitBytes } = value;
	if (kind !== 'execute' && (ambiguous || (kind !== 'check' && kind !== 'verify'))) return;
	if (typeof reason !== 'string' || phase !== reason.split('.')[0] || !guestLabels.has(reason)) return;
	if (phase !== 'encode' && (phase === 'verify') !== (kind === 'verify')) return;
	if (typeof exception !== 'string' || !exceptions.has(exception)) return;
	if (reason === 'spawn.argument-too-long' && exception !== 'OSError') return;
	if (!counter(elapsedMs) || (kind === 'verify' ? programBytes !== null : !counter(programBytes))) return;
	if (reason === 'wait.timeout' ? exception !== 'TimeoutExpired' || !counter(timeoutMs) : timeoutMs !== null) return;
	if (phase === 'inventory' ? !counter(entriesVisited) : entriesVisited !== null) return;
	if (reason === 'inventory.file-size' || reason === 'inventory.tree-size') {
		if (!counter(observedBytes) || !counter(limitBytes) || observedBytes <= limitBytes) return;
	} else if (observedBytes !== null || limitBytes !== null) return;
	return guestLabels.get(reason);
}

export function knownFailure(code: unknown): code is string {
	return code === 'verification.guest-rejected' || (typeof code === 'string' && causes.has(code));
}

function modelReason(code: unknown): string {
	const label = typeof code === 'string' ? causes.get(code) : undefined;
	return label ? `${code}: ${label}` : 'cause unknown; inspect the retained outcome';
}

function displayReason(code: unknown, detail: unknown) {
	let label = 'guest supervisor rejected execution; detail unavailable';
	let secondary = '';
	if (record(detail) && Object.keys(detail).length === 3 && detail.version === 1 && Object.hasOwn(detail, 'guest') &&
		(detail.secondary === null || detail.secondary === 'journal.ambiguous-launch')) {
		const ambiguous = detail.secondary !== null;
		if (code === 'verification.guest-rejected') label = guestLabel(detail.guest, ambiguous) ?? label;
		if (ambiguous) secondary = '; secondary: recovery refused an ambiguous launch';
	}
	return { primary: code === 'verification.guest-rejected' ? `${code}: ${label}` : modelReason(code), secondary };
}

/** JSON.parse otherwise rounds fractional tokens and treats 1.0 as an integer. */
export function integerTokens(_key: string, value: unknown, context?: { source?: string }): unknown {
	return typeof value === 'number' && context?.source && /[.eE]/.test(context.source) ? NaN : value;
}

/** Validate before projecting. Old bundles had a shape or namespace alone and no call number. */
export function rejectionHistory(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.length > 2) return undefined;
	const history: string[] = [];
	for (const item of value) {
		if (!record(item)) return undefined;
		const { call, reason, detail, shape, namespace } = item;
		const legacy = Object.keys(item).length === 1 && (shape !== undefined || namespace !== undefined);
		if (!legacy && (typeof reason !== 'string' || !proposalReasons.has(reason) || (call !== null && (typeof call !== 'number' || !Number.isSafeInteger(call) || call < 1)))) return undefined;
		if (Object.keys(item).some(k => !['call', 'reason', 'detail', 'shape', 'namespace'].includes(k))) return undefined;
		if (detail !== undefined && (reason !== 'schema-policy' || (detail !== 'tool-unavailable' && detail !== 'missing-field'))) return undefined;
		if (shape !== undefined && ((!legacy && reason !== 'blocks') || typeof shape !== 'string' || !/^(?:empty|(?:text|toolCall|other)(?:\+(?:text|toolCall|other)){0,2}(?:\+more)?)$/.test(shape))) return undefined;
		if (namespace !== undefined && ((!legacy && reason !== 'snapshot.unknown-key') || !['declared-input', 'tracked-but-absent', 'unknown'].some(n => n === namespace))) return undefined;
		history.push(`call ${call ?? 'unknown'}: ${detail ?? reason ?? (shape ? 'blocks' : 'snapshot.unknown-key')}`);
	}
	return history;
}

type Identity = Pick<RuntimeAttempt, 'runId' | 'operationId' | 'attemptKey'>;
const reportedTimeout = (text: unknown) => typeof text === 'string' && /\b(?:application tests?|test[- ]runner|pytest|playwright) (?:timeout|timed out)\b/i.test(text);

/** No worker-authored path, raw exception, or program text is a cause or an action grant. */
export function failureDiagnostic(dbPath: string, identity: Identity, error = '', audience: 'display' | 'model' = 'display'): string {
	return failureReasons(dbPath, identity, error)[audience];
}

/** Keep the original cause vocabulary and history suffix for Pi context. */
export function failureReasons(dbPath: string, { runId, operationId, attemptKey }: Identity, error: string) {
	let model = modelReason(undefined);
	let display = displayReason(undefined, undefined);
	let reported = reportedTimeout(error);
	let history: string[] = [];
	let evidence = '';
	try {
		if (/^[\w-]+$/.test(runId) && /^[\w-]+$/.test(operationId)) {
			const path = join(dirname(dbPath), 'evidence', runId, `failure-${operationId}.json`);
			const text = readPublishedRecord(path).toString('utf8');
			const bundle: unknown = JSON.parse(text);
			if (record(bundle) && bundle.runId === runId && bundle.operationId === operationId && bundle.attemptKey === attemptKey) {
				evidence = `; private evidence: ${runId}/${operationId} attempt ${attemptKey}`;
				model = modelReason(bundle.vmFailure);
				const debug = bundle.untrustedDebugEvidence;
				if (record(debug) && debug.binding === createHash('sha256').update(attemptKey).digest('hex')) {
					history = rejectionHistory(debug.proposalRejections) ?? [];
					reported ||= record(debug.execution) && reportedTimeout(debug.execution.output);
				}
				display = displayReason(bundle.vmFailure, undefined);
				if (record(bundle.vmDiagnostic)) {
					const checked: unknown = JSON.parse(text, integerTokens);
					if (record(checked)) display = displayReason(bundle.vmFailure, checked.vmDiagnostic);
				}
			}
		}
	} catch { /* Missing or unsafe evidence cannot establish a cause. */ }
	const timeout = reported ? '; application test timeout reported (unverified)' : '';
	const suffix = timeout + (history.length ? `; rejection history: ${history.join(', ')}` : '') + evidence;
	return { model: model + suffix, display: display.primary + display.secondary + suffix, ...display, timeout };
}
