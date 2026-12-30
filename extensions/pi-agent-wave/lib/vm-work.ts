import { createHash } from 'node:crypto';
import { implementationStepMs } from './adaptive/build-policy-resolver.ts';
import { readPrivateJson } from './vm-progress.ts';
import { isAbsolute, join } from 'node:path';
import type { VmProgress } from './vm-progress.ts';

// US-003/US-004 reader (tasks/prd-vm-progress-reliability.md, Phase B): the optional vm-work.json
// detail beside vm-progress.json. Strict, bounded and observation-only: a bad detail is unavailable,
// never a reason to reject the base sample. The reader takes no clock and computes no ages; freshness,
// non-negative ages and the rule that a future timestamp is not proof of recent work belong to the
// projection that consumes this snapshot.

/** Explicit per-file byte limit for vm-work.json; the base and activity limits stay unchanged. */
export const workFileLimit = 8192;

export const workTools = ['readInput', 'readFiles', 'workspaceRead', 'readOutput', 'workspaceEdit', 'workspaceRun', 'runCheck'] as const;
export type WorkTool = (typeof workTools)[number];
const workKinds = ['new_input_range', 'content_changed', 'check_observed', 'proposal_submitted', 'checkpoint_verified'] as const;
export type WorkKind = (typeof workKinds)[number];
const repeatKinds = ['none', 'same_read', 'same_failure', 'same_refusal', 'unknown'] as const;
export type RepeatKind = (typeof repeatKinds)[number];
const inspections = ['legacy', 'v2', 'unknown'] as const;
export type Inspection = (typeof inspections)[number];
const adaptivePrompts = ['warning', 'checkpoint_requested', 'handoff_requested'] as const;
export type AdaptivePrompt = (typeof adaptivePrompts)[number];
const adaptiveEvents = [...adaptivePrompts, 'step_started', 'instruction_delivered', 'step_verified', 'step_split', 'budget_exhausted', 'recovery_blocked'] as const;
export type AdaptiveEvent = (typeof adaptiveEvents)[number];
const adaptiveStops = ['parent_time', 'parent_tokens', 'step_time', 'step_tokens'] as const;
export type AdaptiveStop = (typeof adaptiveStops)[number];
const crossingOrder = ['warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted'] as const;

export interface ToolCounters {
	readonly started: number;
	readonly ok: number;
	readonly blocked: number;
	readonly failed: number;
	readonly replayed: number;
}

export interface WorkActive {
	readonly kind: WorkTool;
	readonly startedAt: number;
	readonly deadlineAt: number | null;
}

export interface WorkRemaining {
	readonly readBytes: number | null;
	readonly repositoryBytes: number | null;
	readonly checks: number | null;
	readonly milliseconds: number | null;
	readonly providerCalls: number | null;
	readonly outputTokens: number | null;
}

export interface WorkRepeat {
	readonly kind: RepeatKind;
	readonly consecutive: number;
	readonly since: number | null;
	readonly lastCompletedAt?: number | null;
}

interface CommandExits {
	readonly zero: number;
	readonly nonzero: number;
	readonly unknown: number;
}

// Mirrors the base adaptive bounds in vm-progress.ts: fixed enums and bounded ordinals, no free-form
// step text. The legacy seven-field shape stays parseable for the projectAdaptive fallback.
export interface WorkAdaptive {
	readonly step: string;
	readonly event: AdaptiveEvent;
	readonly verified: number;
	readonly verifiedAt: number | null;
	readonly queued: AdaptivePrompt | null;
	readonly callsLeft: number;
	readonly timeLeft: number;
}

// US-005 adaptive bridge (tasks/prd-vm-progress-reliability.md): the projected detail adds the step
// ordinal, effective frozen thresholds, ordered crossings for this step, pending vs actually
// delivered guidance (real acknowledgements only), the controller's stop reason and the metered
// token balance. Queued guidance, delivery, verification and stop stay distinct states.
export interface WorkAdaptiveBridge extends WorkAdaptive {
	readonly ordinal: number;
	readonly thresholds: readonly number[];
	readonly crossed: readonly AdaptiveEvent[];
	readonly delivered: AdaptivePrompt | null;
	readonly stop: AdaptiveStop | null;
	readonly tokens: number | null;
}

export type WorkAdaptiveDetail = WorkAdaptive | WorkAdaptiveBridge;

interface WorkFields {
	readonly attempt: string;
	readonly sequence: number;
	readonly inspection: Inspection;
	readonly lastWork: { readonly at: number; readonly kind: WorkKind } | null;
	readonly active: WorkActive | null;
	readonly tools: Readonly<Partial<Record<WorkTool, ToolCounters>>>;
	readonly remaining: WorkRemaining;
	readonly repeat: WorkRepeat;
	readonly adaptive: WorkAdaptiveDetail | null;
}

export type WorkSnapshot = WorkFields & ({ readonly version: 1 } | {
	readonly version: 2;
	readonly completedCalls: number;
	readonly completedCallsAtLastWork: number;
	readonly offered: readonly WorkTool[];
	readonly exits: Readonly<Record<'runCheck' | 'workspaceRun', CommandExits>>;
});

const numberIn = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
const timestamp = (n: unknown): n is number => numberIn(n, 1, Number.MAX_SAFE_INTEGER);
const counter = (n: unknown): n is number => numberIn(n, 0, Number.MAX_SAFE_INTEGER);

function isRecord(input: unknown): input is Record<string, unknown> {
	return input !== null && typeof input === 'object' && !Array.isArray(input);
}

function exactKeys(input: Record<string, unknown>, keys: readonly string[]): boolean {
	const own = Object.keys(input);
	return own.length === keys.length && keys.every(key => Object.hasOwn(input, key));
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
	return typeof value === 'string' && allowed.some(item => item === value);
}

function parseCounters(input: unknown): ToolCounters | undefined {
	if (!isRecord(input) || !exactKeys(input, ['started', 'ok', 'blocked', 'failed', 'replayed'])) return;
	const { started, ok, blocked, failed, replayed } = input;
	if (!counter(started) || !counter(ok) || !counter(blocked) || !counter(failed) || !counter(replayed)) return;
	const done = ok + blocked + failed + replayed;
	// Serial execution: outcomes never exceed started, and at most one call is in flight.
	if (!Number.isSafeInteger(done) || done > started || started - done > 1) return;
	return { started, ok, blocked, failed, replayed };
}

function parseLastWork(input: unknown): WorkSnapshot['lastWork'] | undefined {
	if (input === null) return null;
	if (!isRecord(input) || !exactKeys(input, ['at', 'kind'])) return;
	const { at, kind } = input;
	if (!timestamp(at) || !oneOf(kind, workKinds)) return;
	return { at, kind };
}

function parseActive(input: unknown): WorkActive | null | undefined {
	if (input === null) return null;
	if (!isRecord(input) || !exactKeys(input, ['kind', 'startedAt', 'deadlineAt'])) return;
	const { kind, startedAt, deadlineAt } = input;
	if (!oneOf(kind, workTools) || !timestamp(startedAt) || !(deadlineAt === null || timestamp(deadlineAt))) return;
	if (deadlineAt !== null && deadlineAt < startedAt) return;
	return { kind, startedAt, deadlineAt };
}

function parseRemaining(input: unknown): WorkRemaining | undefined {
	if (!isRecord(input) || !exactKeys(input, ['readBytes', 'repositoryBytes', 'checks', 'milliseconds', 'providerCalls', 'outputTokens'])) return;
	const { readBytes, repositoryBytes, checks, milliseconds, providerCalls, outputTokens } = input;
	if (!(readBytes === null || counter(readBytes)) || !(repositoryBytes === null || counter(repositoryBytes)) ||
		!(checks === null || counter(checks)) || !(milliseconds === null || counter(milliseconds)) ||
		!(providerCalls === null || counter(providerCalls)) || !(outputTokens === null || counter(outputTokens))) return;
	return { readBytes, repositoryBytes, checks, milliseconds, providerCalls, outputTokens };
}

function parseRepeat(input: unknown, version: 1 | 2): WorkRepeat | undefined {
	const keys = ['kind', 'consecutive', 'since'];
	if (version === 2) keys.push('lastCompletedAt');
	if (!isRecord(input) || !exactKeys(input, keys)) return;
	const { kind, consecutive, since, lastCompletedAt } = input;
	if (!oneOf(kind, repeatKinds) || !counter(consecutive) || !(since === null || timestamp(since))) return;
	if ((kind === 'none') !== (consecutive === 0) || (kind === 'none' && since !== null)) return;
	if (version === 1) return { kind, consecutive, since };
	if (consecutive === 0) return lastCompletedAt === null ? { kind, consecutive, since, lastCompletedAt } : undefined;
	if (since === null || !timestamp(lastCompletedAt) || lastCompletedAt < since || (consecutive === 1 && lastCompletedAt !== since)) return;
	return { kind, consecutive, since, lastCompletedAt };
}

function parseAdaptive(input: unknown): WorkAdaptiveDetail | null | undefined {
	if (input === null) return null;
	if (!isRecord(input)) return;
	const { step, event, verified, verifiedAt, queued, callsLeft, timeLeft } = input;
	if (typeof step !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(step) || !oneOf(event, adaptiveEvents) ||
		!numberIn(verified, 0, 3) || !(verifiedAt === null || timestamp(verifiedAt)) ||
		!(queued === null || oneOf(queued, adaptivePrompts)) || !numberIn(callsLeft, 0, 12) || !numberIn(timeLeft, 0, implementationStepMs)) return;
	const base: WorkAdaptive = { step, event, verified, verifiedAt, queued, callsLeft, timeLeft };
	if (exactKeys(input, ['step', 'event', 'verified', 'verifiedAt', 'queued', 'callsLeft', 'timeLeft'])) return base;
	if (!exactKeys(input, ['step', 'ordinal', 'event', 'verified', 'verifiedAt', 'queued', 'delivered', 'callsLeft', 'timeLeft', 'thresholds', 'crossed', 'stop', 'tokens'])) return;
	const { ordinal, delivered, thresholds, crossed, stop, tokens } = input;
	if (!numberIn(ordinal, 1, 4096) || !(delivered === null || oneOf(delivered, adaptivePrompts)) ||
		!(stop === null || oneOf(stop, adaptiveStops)) || !(tokens === null || counter(tokens))) return;
	if (!Array.isArray(thresholds) || thresholds.length !== 4 || !Array.isArray(crossed) || crossed.length > 4) return;
	const percents: number[] = [];
	let previous = 0;
	for (const percent of thresholds) {
		if (!numberIn(percent, 1, 100) || percent <= previous) return;
		percents.push(percent);
		previous = percent;
	}
	if (percents[3] !== 100) return;
	// Crossings are the controller's ordered sequence, never reordered or duplicated.
	const ordered: AdaptiveEvent[] = [];
	for (const [index, name] of crossed.entries()) {
		if (name !== crossingOrder[index]) return;
		ordered.push(crossingOrder[index]);
	}
	// Queued guidance is a crossed prompt below exhaustion; delivery needs a crossed prompt and a
	// stop reason needs the full crossing sequence. No state is inferred from a later call starting.
	if (queued !== null && !(ordered.length >= 1 && ordered.length <= 3 && ordered.includes(queued))) return;
	if (delivered !== null && !ordered.includes(delivered)) return;
	if (stop !== null && ordered.length !== 4) return;
	return { ...base, ordinal, thresholds: percents, crossed: ordered, delivered, stop, tokens };
}

function parseExits(data: unknown, counts: ToolCounters | undefined): CommandExits | undefined {
	if (!isRecord(data) || !exactKeys(data, ['zero', 'nonzero', 'unknown'])) return;
	const { zero, nonzero, unknown } = data;
	if (!counter(zero) || !counter(nonzero) || !counter(unknown)) return;
	const total = zero + nonzero + unknown;
	if (!counter(total) || total > (counts ? counts.ok + counts.failed : 0)) return;
	return { zero, nonzero, unknown };
}

/** Strict parser of unknown input. The detail binds to the attempt digest and the base generation. */
export function parseWork(input: unknown, digest: string, sequence: number): WorkSnapshot | undefined {
	if (!numberIn(sequence, 1, Number.MAX_SAFE_INTEGER) || !isRecord(input)) return;
	const { version, inspection } = input;
	if ((version !== 1 && version !== 2) || input.attempt !== digest || input.sequence !== sequence || !oneOf(inspection, inspections)) return;
	const keys = ['version', 'attempt', 'sequence', 'inspection', 'lastWork', 'active', 'tools', 'remaining', 'repeat', 'adaptive'];
	if (version === 2) keys.push('completedCalls', 'completedCallsAtLastWork', 'offered', 'exits');
	if (!exactKeys(input, keys)) return;
	const lastWork = parseLastWork(input.lastWork);
	const active = parseActive(input.active);
	const remaining = parseRemaining(input.remaining);
	const repeat = parseRepeat(input.repeat, version);
	const adaptive = parseAdaptive(input.adaptive);
	if (lastWork === undefined || active === undefined || remaining === undefined || repeat === undefined || adaptive === undefined) return;
	if (!isRecord(input.tools)) return;
	const tools: Partial<Record<WorkTool, ToolCounters>> = {};
	let outstanding: WorkTool | null = null;
	let completed = 0;
	for (const name of Object.keys(input.tools)) {
		if (!oneOf(name, workTools)) return;
		const counters = parseCounters(input.tools[name]);
		if (!counters) return;
		tools[name] = counters;
		const done = counters.ok + counters.blocked + counters.failed + counters.replayed;
		completed += done;
		if (counters.started !== done) {
			if (outstanding !== null) return;
			outstanding = name;
		}
	}
	if ((active?.kind ?? null) !== outstanding || !counter(completed + (active ? 1 : 0))) return;
	const fields = { attempt: digest, sequence, inspection, lastWork, active, tools, remaining, repeat, adaptive };
	if (version === 1) return { ...fields, version };
	const { completedCalls, completedCallsAtLastWork, exits } = input;
	if (!counter(completedCalls) || !counter(completedCallsAtLastWork) || completedCallsAtLastWork > completedCalls ||
		(!lastWork && completedCallsAtLastWork !== 0) || repeat.consecutive > completed ||
		(lastWork && repeat.since !== null && repeat.since < lastWork.at)) return;
	if (!Array.isArray(input.offered) || input.offered.length > workTools.length) return;
	const offered: WorkTool[] = [];
	for (const item of input.offered) {
		if (!oneOf(item, workTools) || !tools[item] || offered.includes(item)) return;
		offered.push(item);
	}
	if (!isRecord(exits) || !exactKeys(exits, ['runCheck', 'workspaceRun'])) return;
	const runCheck = parseExits(exits.runCheck, tools.runCheck);
	const workspaceRun = parseExits(exits.workspaceRun, tools.workspaceRun);
	if (!runCheck || !workspaceRun) return;
	return { ...fields, version, completedCalls, completedCallsAtLastWork, offered, exits: { runCheck, workspaceRun } };
}

export type WorkCapture = { kind: 'current'; work: WorkSnapshot } |
	{ kind: 'absent' | 'invalid' | 'unsupported' | 'unavailable' | 'mismatch' | 'stale' };

export function captureWork(folder: string, binding: string, sequence: number, calls: number, now: number): WorkCapture {
	if (!isAbsolute(folder) || !binding) return { kind: 'invalid' };
	const file = readPrivateJson(join(folder, 'vm-work.json'), workFileLimit);
	if (file.kind !== 'ok') return { kind: file.kind };
	const data = file.value;
	if (!isRecord(data)) return { kind: 'invalid' };
	if (data.version !== 1 && data.version !== 2) return { kind: 'unsupported' };
	const digest = createHash('sha256').update(binding).digest('hex');
	if (data.attempt !== digest || data.sequence !== sequence) return { kind: 'mismatch' };
	const work = parseWork(data, digest, sequence);
	if (!work || (work.version === 2 && work.completedCalls > calls)) return { kind: 'invalid' };
	const times = [work.active?.startedAt, work.lastWork?.at, work.repeat.since, work.repeat.lastCompletedAt, work.adaptive?.verifiedAt];
	if (times.some(time => time != null && time > now)) return { kind: 'stale' };
	return { kind: 'current', work };
}

/**
 * Read the optional detail from a private attempt folder. `binding` is the attempt key; the file's
 * attempt must equal its SHA-256 digest, and `sequence` must be the base sample's sequence. No cache:
 * a last-known-good detail is never served to a live view.
 */
export function readWork(folder: string, binding: string, sequence: number): WorkSnapshot | undefined {
	const result = captureWork(folder, binding, sequence, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
	return result.kind === 'current' ? result.work : undefined;
}

/**
 * Pure generation join for the supervisor: attach the detail only when its sequence equals the base
 * sample's. Attempt identity is already enforced by readWork. Integration point: wherever
 * activeProgress/readProgress results feed the projection (lib/worker-view.ts, index.ts,
 * lib/auto-collect.ts), call joinWork(base, readWork(folder, attemptKey, base.sequence)).
 */
export function joinWork(base: VmProgress, work: WorkSnapshot | undefined): VmProgress & { readonly work?: WorkSnapshot } {
	return work && work.sequence === base.sequence ? { ...base, work } : base;
}
