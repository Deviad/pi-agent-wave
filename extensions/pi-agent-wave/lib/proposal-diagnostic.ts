import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { failureReasons, integerTokens, knownFailure, proposalReasons, readPublishedRecord, rejectionHistory } from './failure-diagnostic.ts';
import { projectAdaptive, readRetainedProgressSample } from './vm-progress.ts';
import { automaticView, type AutomaticFacts } from './adaptive/automatic-view.ts';
import type { RuntimeAttempt } from './runtime-results.ts';

type Identity = Pick<RuntimeAttempt, 'runId' | 'operationId' | 'attemptKey'>;
type Event = { call: number | null; reason: string; detail?: string; kinds?: string[]; count?: number | '256+' };
type Correction = { afterCall: number; hint: string; nextCall: number | null; result: 'scheduled' | 'sent' | 'accepted' | 'rejected' | 'interrupted' };
export type ProposalDiagnostic = {
	version: 1; binding: string; calls: number; validatedReplies: number; rejectedReplies: number;
	events: Event[]; correction: Correction | null;
};
export type ProposalEvidence = {
	coverage: 'missing' | 'invalid' | 'partial' | 'complete' | 'conflict';
	cause?: string; diagnostic?: ProposalDiagnostic; legacy?: string[];
};

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, unknown>, ...keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const number = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 2147483647;
const snapshot = (e: Event) => e.reason.startsWith('snapshot.');

function parseEvent(v: unknown, previous: number, calls: number): Event | undefined {
	if (!record(v)) return;
	const { call, reason, detail, kinds, count } = v;
	if (typeof reason !== 'string' || !proposalReasons.has(reason)) return;
	if (call === null) return reason === 'validator-failure' && exact(v, 'call', 'reason') ? { call, reason } : undefined;
	if (!number(call) || call <= previous || call > calls) return;
	if (reason === 'blocks') {
		if (!exact(v, 'call', 'reason', 'kinds', 'count') || !Array.isArray(kinds) ||
			(count !== '256+' && (!number(count) || count > 255)) || kinds.length !== (count === '256+' ? 3 : Math.min(count, 3))) return;
		const safe: string[] = [];
		for (const kind of kinds) {
			if (kind !== 'text' && kind !== 'toolCall' && kind !== 'other') return;
			safe.push(kind);
		}
		return { call, reason, kinds: safe, count };
	}
	if (reason === 'schema-policy' && (detail === 'missing-field' || detail === 'tool-unavailable' || detail === 'review-report') && exact(v, 'call', 'reason', 'detail')) return { call, reason, detail };
	if (exact(v, 'call', 'reason')) return { call, reason };
}

function parseCorrection(v: unknown, events: Event[], calls: number, validated: number): Correction | null | undefined {
	if (v === null && events.length <= 1 && (events[0]?.call == null || events[0].call === calls)) return null;
	if (!record(v) || !exact(v, 'afterCall', 'hint', 'nextCall', 'result')) return;
	const { afterCall, hint, nextCall, result } = v;
	const [first, last] = events;
	if (!first || !number(afterCall) || afterCall !== first.call || hint !== first.reason || hint === 'stop' || hint === 'validator-failure') return;
	if (nextCall === null) {
		if (result === 'scheduled' && calls === afterCall && (!last || last.call === null)) return { afterCall, hint, nextCall, result };
		return;
	}
	if (!number(nextCall) || nextCall !== afterCall + 1 || nextCall > calls) return;
	if (result === 'sent' || result === 'interrupted') {
		if (last || calls !== nextCall) return;
	} else if (result === 'rejected') {
		if (calls !== nextCall || last?.call !== nextCall || snapshot(last)) return;
	} else if (result === 'accepted') {
		if (validated < nextCall || (last?.call === nextCall && !snapshot(last))) return;
	} else return;
	return { afterCall, hint, nextCall, result };
}

/** Parse JSON data, not a cause, decision or provider instruction. */
export function parseProposalDiagnostic(v: unknown, binding: string): ProposalDiagnostic | undefined {
	if (!record(v) || !exact(v, 'version', 'binding', 'calls', 'validatedReplies', 'rejectedReplies', 'events', 'correction') ||
		v.version !== 1 || v.binding !== binding || !/^[a-f0-9]{64}$/.test(binding)) return;
	const { calls, validatedReplies, rejectedReplies } = v;
	if (!number(calls) || !number(validatedReplies) || !number(rejectedReplies) || rejectedReplies > validatedReplies || validatedReplies > calls ||
		!Array.isArray(v.events) || v.events.length > 2) return;
	const events: Event[] = [];
	let previous: number | null = 0;
	for (const item of v.events) {
		if (previous === null) return;
		const event = parseEvent(item, previous, calls);
		if (!event) return;
		events.push(event);
		previous = event.call;
	}
	if (calls - validatedReplies > 1 || (previous !== null && previous > validatedReplies)) return;
	if ((previous === null || events.length === 2) && validatedReplies !== calls) return;
	if (events.length === 2 && previous !== null && previous !== calls) return;
	const replies = events.filter(e => e.call !== null);
	if (replies.length > validatedReplies || replies.filter(e => !snapshot(e)).length !== rejectedReplies) return;
	const correction = parseCorrection(v.correction, events, calls, validatedReplies);
	if (correction === undefined) return;
	const facts: ProposalDiagnostic = { version: 1, binding, calls, validatedReplies, rejectedReplies, events, correction };
	if (Buffer.byteLength(JSON.stringify(facts)) <= 4096) return facts;
}

function readJson(path: string, limit?: number): unknown {
	const bytes = readPublishedRecord(path, limit);
	return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), integerTokens);
}

function absent(error: unknown) {
	return record(error) && error.code === 'ENOENT';
}

function legacyLines(value: unknown): string[] | undefined {
	const history = rejectionHistory(value);
	if (!history || !Array.isArray(value)) return;
	return history.map((label, index) => {
		const shape = value[index].shape;
		if (typeof shape !== 'string') return label;
		if (shape === 'empty') return `${label}: no non-thinking blocks`;
		return `${label}: ${shape.replace(/\+more$/, ' (at least four blocks)').replaceAll('+', ' + ')}`;
	});
}

/** Only use identifiers from the frozen graph. Never follow a worker-provided path. */
export function readProposalEvidence(dbPath: string, { runId, operationId, attemptKey }: Identity): ProposalEvidence {
	const result: ProposalEvidence = { coverage: 'missing' };
	if (!attemptKey || ![runId, operationId].every(id => /^[\w-]{1,256}$/.test(id))) return { coverage: 'invalid' };
	const binding = createHash('sha256').update(attemptKey).digest('hex');
	const parent = join(dirname(dbPath), 'evidence');
	const dir = join(parent, runId);
	try {
		if (!lstatSync(parent).isDirectory() || !lstatSync(dir).isDirectory()) return { coverage: 'invalid' };
	} catch (error) { return absent(error) ? result : { coverage: 'invalid' }; }
	try {
		const bundle = readJson(join(dir, `failure-${operationId}.json`));
		if (record(bundle) && bundle.runId === runId && bundle.operationId === operationId && bundle.attemptKey === attemptKey) {
			if (knownFailure(bundle.vmFailure)) result.cause = bundle.vmFailure;
			if (Object.hasOwn(bundle, 'proposalDiagnostic')) {
				result.diagnostic = parseProposalDiagnostic(bundle.proposalDiagnostic, binding);
				result.coverage = result.diagnostic ? 'partial' : 'invalid';
			}
			const debug = bundle.untrustedDebugEvidence;
			if (record(debug) && debug.binding === binding) {
				result.legacy = legacyLines(debug.proposalRejections);
				if (result.legacy?.length && result.coverage === 'missing') result.coverage = 'partial';
			}
		}
	} catch (error) { if (!absent(error)) result.coverage = 'invalid'; }
	try {
		const side = readJson(join(dir, `proposal-${binding}.json`), 4096);
		if (!record(side) || !exact(side, 'version', 'runId', 'operationId', 'binding', 'coverage', 'diagnostic') ||
			side.version !== 1 || side.runId !== runId || side.operationId !== operationId || side.binding !== binding ||
			(side.coverage !== 'complete' && side.coverage !== 'partial')) return { ...result, coverage: 'invalid' };
		const facts = parseProposalDiagnostic(side.diagnostic, binding);
		if (!facts && !(side.coverage === 'partial' && side.diagnostic === null)) return { ...result, coverage: 'invalid' };
		if (result.diagnostic && facts && JSON.stringify(facts) !== JSON.stringify(result.diagnostic)) return { cause: result.cause, coverage: 'conflict' };
		if (facts) result.diagnostic = facts;
		if (result.coverage !== 'invalid') result.coverage = side.coverage;
	} catch (error) { if (!absent(error)) result.coverage = 'invalid'; }
	return result;
}

function describe(event: Event, expanded: boolean): string {
	if (!event.kinds) return event.detail ?? event.reason;
	if (!event.count) return 'no non-thinking blocks';
	if (event.count === 1) return `unsupported block (${event.kinds[0]})`;
	const omitted = event.count === '256+' || event.count > 3;
	return event.kinds.join(' + ') + (expanded || omitted ? ` (${event.count} blocks${omitted ? '; remaining kinds omitted' : ''})` : '');
}

/** Display only. The caller owns the primary non-proposal label and settlement outcome. */
export function projectProposal(evidence: ProposalEvidence) {
	const invalid = evidence.cause === 'proposal.invalid';
	const facts = evidence.diagnostic;
	const last = facts?.events.at(-1);
	const correction = facts?.correction;
	const lines = facts?.events.map(e => `Call ${e.call ?? 'unavailable'}: ${describe(e, true)}`) ?? evidence.legacy ?? [];
	if (!lines.length) {
		const fallback = invalid ? 'Invalid provider proposal; detail unavailable' : '';
		return { compact: fallback, expanded: fallback };
	}
	let action = correction ? `; correction ${correction.result}` : '';
	if (correction?.result === 'accepted' && correction.nextCall !== null && last?.call != null && last.call > correction.nextCall) {
		action += ` on call ${correction.nextCall}`;
	}
	const compact = `${invalid ? 'Invalid proposal' : 'Earlier history'}: ${last ? describe(last, false) : lines.at(-1)}${action}`;
	const heading = invalid ? 'Invalid provider proposal' + (last?.reason === 'blocks' ? ' · expected one tool call or one JSON proposal' : '') : 'Earlier history';
	if (correction) lines.splice(1, 0, `Correction after call ${correction.afterCall}: ${correction.hint === 'blocks' ? 'one block' : correction.hint} requested · ${correction.result}${correction.nextCall === null ? '' : ` on call ${correction.nextCall}`}`);
	return { compact, expanded: [heading, ...lines].join('\n') };
}

/** Only for settled failures. Keep the model's original suffix separate from operator history. */
function retainedProgress(dbPath: string, { runId, attemptKey }: Identity) {
	if (!attemptKey || !/^[\w-]{1,256}$/.test(runId)) return '';
	const binding = createHash('sha256').update(attemptKey).digest('hex');
	let dir = dirname(dbPath);
	try {
		for (const part of ['evidence', runId, `adaptive-${binding}`]) {
			dir = join(dir, part);
			if (!lstatSync(dir).isDirectory()) return '';
		}
		const sample = readJson(join(dir, 'vm-progress.json'), 1024);
		if (!record(sample) || sample.attempt !== binding) return '';
		const line = projectAdaptive(sample.adaptive, Date.now(), true);
		return line ? `\nLast sample: ${line}` : '';
	} catch { return ''; }
}

export function presentFailure(dbPath: string, identity: Identity, error: string, automatic?: AutomaticFacts, live?: { directory: string | null; name: string }) {
	const progress = retainedProgress(dbPath, identity);
	const base = failureReasons(dbPath, identity, error);
	const evidence = readProposalEvidence(dbPath, identity);
	const proposal = projectProposal(evidence);
	const sample = readRetainedProgressSample(dbPath, identity, Date.now(), live);
	const planLine = sample ? automaticView(automatic, sample) : undefined;
	const suffix = `${progress}${planLine ? `\n${planLine}` : ''}`;
	if (!proposal.compact) {
		const summarize = /^(preflight\.|source\.|provider\.|guest\.program-failed$)/.test(evidence.cause ?? '') || base.syntaxHistory;
		const compact = summarize ? base.primary + base.secondary + base.syntaxHistory : undefined;
		return { model: base.model, display: base.display + suffix, compact, ...(planLine ? { automatic: planLine } : {}) };
	}
	const invalid = evidence.cause === 'proposal.invalid';
	const primary = (invalid ? proposal.expanded : base.primary) + base.secondary + base.syntaxHistory + base.timeout;
	return {
		model: base.model,
		compact: (invalid ? proposal.compact : `${base.primary}${base.secondary}; ${proposal.compact}`) + base.syntaxHistory,
		display: (invalid ? primary : `${primary}\n${proposal.expanded}`) + suffix,
		...(planLine ? { automatic: planLine } : {}),
	};
}
