import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RuntimeAttempt } from './runtime-results.ts';

export function readPublishedRecord(path: string): Buffer {
	if (!lstatSync(path).isFile()) throw new Error('expected regular settlement record');
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024 || (info.mode & 0o077) !== 0) throw new Error('unsafe settlement record');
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
const reasons = new Set(['snapshot.unknown-key', 'snapshot.invalid-offset', 'syntax', 'duplicate-key', 'blocks', 'envelope', 'argument-integrity', 'schema-policy', 'stop', 'validator-failure']);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Validate before projecting. Old bundles had a shape or namespace alone and no call number. */
export function rejectionHistory(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.length > 2) return undefined;
	const history: string[] = [];
	for (const item of value) {
		if (!record(item)) return undefined;
		const { call, reason, detail, shape, namespace } = item;
		const legacy = Object.keys(item).length === 1 && (shape !== undefined || namespace !== undefined);
		if (!legacy && (typeof reason !== 'string' || !reasons.has(reason) || (call !== null && (typeof call !== 'number' || !Number.isSafeInteger(call) || call < 1)))) return undefined;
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
export function failureDiagnostic(dbPath: string, { runId, operationId, attemptKey }: Identity, error = ''): string {
	let primary = 'cause unknown; inspect the retained outcome';
	let reported = reportedTimeout(error);
	let history: string[] = [];
	let evidence = '';
	try {
		if (/^[\w-]+$/.test(runId) && /^[\w-]+$/.test(operationId)) {
			const path = join(dirname(dbPath), 'evidence', runId, `failure-${operationId}.json`);
			const bundle: unknown = JSON.parse(readPublishedRecord(path).toString('utf8'));
			if (record(bundle) && bundle.runId === runId && bundle.operationId === operationId && bundle.attemptKey === attemptKey) {
				evidence = `; private evidence: ${runId}/${operationId} attempt ${attemptKey}`;
				const code = bundle.vmFailure;
				if (typeof code === 'string' && causes.has(code)) primary = `${code}: ${causes.get(code)}`;
				const debug = bundle.untrustedDebugEvidence;
				if (record(debug) && debug.binding === createHash('sha256').update(attemptKey).digest('hex')) {
					history = rejectionHistory(debug.proposalRejections) ?? [];
					reported ||= record(debug.execution) && reportedTimeout(debug.execution.output);
				}
			}
		}
	} catch { /* Missing or unsafe evidence cannot establish a cause. */ }
	return primary + (reported ? '; application test timeout reported (unverified)' : '') +
		(history.length ? `; rejection history: ${history.join(', ')}` : '') + evidence;
}
