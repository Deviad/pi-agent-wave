import { createHash } from 'node:crypto';
import { parseWork } from './vm-work.ts';
import type { AdaptiveEvent, AdaptivePrompt, AdaptiveStop, WorkSnapshot, WorkTool } from './vm-work.ts';

// US-006 (tasks/prd-vm-progress-reliability.md, Phase C): pure anomaly classification. A reducer
// over the previous owner state, the latest consistent observation and an injected clock/policy.
// Observation only: nothing here dispatches, retries, decides, notifies or touches graph state.
// Reasons and labels are bounded enums; no worker text, paths, arguments or prompts are carried.

const phases = [
	'preparing', 'inline', 'indexed', 'provider', 'returned', 'reads', 'rejected', 'correcting',
	'service', 'service_return', 'check', 'check_return', 'preparing_guest', 'guest', 'guest_return',
	'submitted', 'finished', 'failed',
] as const;
export type AnomalyPhase = (typeof phases)[number];

const lifecycles = ['active', 'exited', 'superseded', 'foreign'] as const;
export type AttemptLifecycle = (typeof lifecycles)[number];
const outcomes = ['completed', 'failed', 'cancelled', 'awaiting_decision', 'unknown'] as const;
export type AttemptOutcome = (typeof outcomes)[number];
const detailStates = ['current', 'absent', 'mismatch', 'invalid', 'unavailable', 'unsupported', 'stale'] as const;
export type DetailState = (typeof detailStates)[number];
const streamAvailabilities = ['available', 'unavailable', 'unsupported'] as const;
export type StreamAvailability = (typeof streamAvailabilities)[number];
const repeatReasons = ['same_read', 'same_failure', 'same_refusal'] as const;
export type RepeatReason = (typeof repeatReasons)[number];
const telemetryReasons = ['no_sample', 'invalid_reads', 'stale_sample'] as const;
export type TelemetryReason = (typeof telemetryReasons)[number];
const alarmKinds = ['telemetry_unavailable', 'overdue_tool', 'repeated_action', 'provider_quiet', 'active_without_work'] as const;
export type AlarmKind = (typeof alarmKinds)[number];

/** Narrow an unknown value to the alarm vocabulary shared with the episode ledger. */
export function isAlarmKind(kind: unknown): kind is AlarmKind {
	return alarmKinds.some(alarm => alarm === kind);
}
const normalActivities = ['executing', 'generating', 'working', 'waiting', 'unknown'] as const;
export type NormalActivity = (typeof normalActivities)[number];
const diagnosticFlags = [
	'clock_reset', 'detail_mismatch', 'detail_invalid', 'stream_unknown', 'stream_unsupported',
	'stale_sample', 'future_sample', 'missing_signals',
] as const;
export type DiagnosticFlag = (typeof diagnosticFlags)[number];
const guidanceKinds = ['none', 'existing_guidance_pending', 'existing_guidance_delivered', 'existing_stop'] as const;
export type Guidance = (typeof guidanceKinds)[number];
const adaptiveModes = ['off', 'unknown', 'on'] as const;
export type AdaptiveMode = (typeof adaptiveModes)[number];

/** The validated base milestone fields the reducer needs; the reader has already bound identity. */
export interface AnomalySample {
	readonly sequence: number;
	readonly at: number;
	readonly phase: AnomalyPhase;
	readonly calls: number;
}

/** null means the observer state is unknown; lastEventAt null means no stream event yet. */
export interface StreamSignal {
	readonly availability: StreamAvailability;
	readonly lastEventAt: number | null;
}

export interface AnomalyObservation {
	readonly binding: string;
	readonly lifecycle: AttemptLifecycle;
	readonly outcome: AttemptOutcome;
	readonly independentReview: boolean;
	readonly launchedAt: number;
	readonly sample: AnomalySample | null;
	readonly invalidRead: boolean;
	readonly validity?: 'current' | 'not_yet_reported' | 'unavailable' | 'invalid' | 'stale' | 'terminal';
	readonly callStartedAt?: number;
	readonly detail: DetailState;
	readonly work: WorkSnapshot | null;
	readonly stream: StreamSignal | null;
	/** Producer-observed completed provider calls; null when not measured. */
	readonly completedCalls: number | null;
}

export interface AdaptiveDisplay {
	readonly mode: AdaptiveMode;
	readonly event: AdaptiveEvent | null;
	readonly queued: AdaptivePrompt | null;
	readonly delivered: AdaptivePrompt | null;
	readonly stop: AdaptiveStop | null;
}

/** The owner persists this between observation cycles; it is plain bounded data, never authority. */
export interface AnomalyState {
	readonly now: number;
	readonly missingSince: number | null;
	readonly invalidSince: number | null;
	readonly lastSequence: number | null;
	readonly lastWorkAt: number | null;
	readonly workBaselineAt: number | null;
	readonly callsAtWorkBaseline: number | null;
	readonly candidate: { readonly kind: AlarmKind; readonly context: string; readonly onsetSequence: number } | null;
	readonly confirmed: boolean;
}

export const initialAnomalyState: AnomalyState = Object.freeze({
	now: 0, missingSince: null, invalidSince: null, lastSequence: null, lastWorkAt: null,
	workBaselineAt: null, callsAtWorkBaseline: null, candidate: null, confirmed: false,
});

/** The PRD's proposed diagnostic defaults; injectable and immutable, never an intervention budget. */
export interface AnomalyPolicy {
	readonly telemetryUnavailableMs: number;
	readonly repeatedActionCount: number;
	readonly repeatedActionSpanMs: number;
	readonly providerQuietMs: number;
	readonly streamFreshMs: number;
	readonly noAdvancementMs: number;
	readonly callsSinceWork: number;
	readonly clockJumpMs: number;
	readonly staleSampleMs: number;
}

export const defaultAnomalyPolicy: AnomalyPolicy = Object.freeze({
	telemetryUnavailableMs: 60_000,
	repeatedActionCount: 3,
	repeatedActionSpanMs: 60_000,
	providerQuietMs: 120_000,
	streamFreshMs: 30_000,
	noAdvancementMs: 180_000,
	callsSinceWork: 3,
	clockJumpMs: 300_000,
	staleSampleMs: 300_000,
});

interface DiagnosticBase {
	readonly state: AnomalyState;
	readonly adaptive: AdaptiveDisplay;
	readonly guidance: Guidance;
	readonly flags: readonly DiagnosticFlag[];
	/** Only positive, cause-specific counterevidence can close an active episode. */
	readonly recovered?: readonly AlarmKind[];
	/** True only for a confirmed alarm; the episode ledger still deduplicates delivery. */
	readonly notify: boolean;
	readonly onsetSequence: number | null;
}

export type Diagnostic =
	| (DiagnosticBase & { readonly kind: 'terminal'; readonly outcome: AttemptOutcome })
	| (DiagnosticBase & { readonly kind: 'telemetry_unavailable'; readonly reason: TelemetryReason })
	| (DiagnosticBase & { readonly kind: 'overdue_tool'; readonly tool: WorkTool })
	| (DiagnosticBase & { readonly kind: 'repeated_action'; readonly reason: RepeatReason; readonly count: number })
	| (DiagnosticBase & { readonly kind: 'provider_quiet'; readonly silentMs: number })
	| (DiagnosticBase & { readonly kind: 'active_without_work'; readonly callsSinceWork: number })
	| (DiagnosticBase & { readonly kind: 'normal'; readonly activity: NormalActivity });

const offDisplay: AdaptiveDisplay = Object.freeze({ mode: 'off', event: null, queued: null, delivered: null, stop: null });
const unknownDisplay: AdaptiveDisplay = Object.freeze({ mode: 'unknown', event: null, queued: null, delivered: null, stop: null });

function adaptiveDisplay(observation: AnomalyObservation): AdaptiveDisplay {
	if (observation.independentReview || observation.detail === 'absent') return offDisplay;
	if (observation.detail !== 'current' || !observation.work) return unknownDisplay;
	const adaptive = observation.work.adaptive;
	if (!adaptive) return offDisplay;
	if ('ordinal' in adaptive) {
		return { mode: 'on', event: adaptive.event, queued: adaptive.queued, delivered: adaptive.delivered, stop: adaptive.stop };
	}
	return { mode: 'on', event: adaptive.event, queued: adaptive.queued, delivered: null, stop: null };
}

function guidanceFor(adaptive: AdaptiveDisplay, independentReview: boolean): Guidance {
	if (independentReview) return 'none';
	if (adaptive.stop !== null || adaptive.event === 'budget_exhausted' || adaptive.event === 'recovery_blocked') return 'existing_stop';
	if (adaptive.queued !== null) return 'existing_guidance_pending';
	if (adaptive.delivered !== null) return 'existing_guidance_delivered';
	return 'none';
}

/**
 * Pure state transition. Rule order is the single presentation priority: terminal, telemetry
 * uncertainty, overdue tool, repeated action, provider quiet, active without work, normal.
 * Lower-confidence labels are suppressed; adaptive state rides alongside the primary label.
 */
export function classify(
	observation: AnomalyObservation,
	previous: AnomalyState = initialAnomalyState,
	now: number,
	policy: AnomalyPolicy = defaultAnomalyPolicy,
): Diagnostic {
	const flags: DiagnosticFlag[] = [];
	const adaptive = adaptiveDisplay(observation);
	const guidance = guidanceFor(adaptive, observation.independentReview);
	if (!Number.isSafeInteger(now) || now < 0) {
		return {
			kind: 'normal', activity: 'unknown', state: previous, adaptive, guidance,
			flags: [...flags, 'missing_signals'], recovered: [], notify: false, onsetSequence: null,
		};
	}
	// Rule 1: an exited, superseded or foreign attempt stops evaluation and drops live notices.
	if (observation.lifecycle !== 'active' || observation.validity === 'terminal') {
		return {
			kind: 'terminal', outcome: observation.outcome, state: { ...initialAnomalyState, now },
			adaptive, guidance, flags, notify: false, onsetSequence: null,
		};
	}
	const discontinuity = previous.now > 0 && (now < previous.now || now - previous.now > policy.clockJumpMs);
	if (discontinuity) flags.push('clock_reset');
	if (observation.detail === 'mismatch') flags.push('detail_mismatch');
	if (['invalid', 'stale', 'unsupported', 'unavailable'].includes(observation.detail)) flags.push('detail_invalid');
	const work = observation.detail === 'current' ? observation.work : null;
	const stream = observation.stream;
	const streamAvailable = stream !== null && stream.availability === 'available' &&
		(observation.validity === undefined || observation.callStartedAt !== undefined) &&
		(stream.lastEventAt === null || stream.lastEventAt >= (observation.callStartedAt ?? 0));
	if (!streamAvailable) flags.push(stream?.availability === 'unsupported' ? 'stream_unsupported' : 'stream_unknown');
	const sample = observation.sample;
	if (sample && sample.at > now) flags.push('future_sample');
	const lastEventAt = stream?.lastEventAt ?? null;
	if (lastEventAt !== null && lastEventAt > now) flags.push('future_sample');

	let missingSince = discontinuity ? null : previous.missingSince;
	let invalidSince = discontinuity ? null : previous.invalidSince;
	let lastSequence = previous.lastSequence;
	let lastWorkAt = previous.lastWorkAt;
	let workBaselineAt = discontinuity ? null : previous.workBaselineAt;
	let callsAtWorkBaseline = discontinuity ? null : previous.callsAtWorkBaseline;
	let candidate = discontinuity ? null : previous.candidate;
	let confirmed = discontinuity ? false : previous.confirmed;

	if (sample) {
		lastSequence = sample.sequence;
		missingSince = null;
	} else if (missingSince === null) {
		// No valid sample ever: the window is anchored at the verified launch, not at first read.
		missingSince = lastSequence === null && observation.launchedAt <= now ? observation.launchedAt : now;
	}
	invalidSince = observation.invalidRead ? (invalidSince ?? now) : null;

	// Derive the baseline from the producer, never from the sweep that happened to see it.
	const lastWork = work?.lastWork ?? null;
	if (work) {
		lastWorkAt = lastWork?.at ?? null;
		workBaselineAt = lastWorkAt ?? observation.launchedAt;
		callsAtWorkBaseline = work.version === 2 ? work.completedCallsAtLastWork : lastWork ? null : 0;
	}

	const activeTool = work?.active ?? null;
	if (activeTool && activeTool.startedAt > now) flags.push('future_sample');
	const overdue = activeTool !== null && activeTool.startedAt <= now && activeTool.deadlineAt !== null && activeTool.deadlineAt <= now;
	const executing = activeTool !== null && !overdue && activeTool.startedAt <= now && (activeTool.deadlineAt === null || now < activeTool.deadlineAt);
	const freshStream = streamAvailable && lastEventAt !== null && lastEventAt <= now && now - lastEventAt <= policy.streamFreshMs;
	const recentStreamEvidence = streamAvailable && lastEventAt !== null && lastEventAt <= now && now - lastEventAt <= policy.providerQuietMs;
	// A stale cached milestone with no corroborating activity is uncertainty, not a worker alarm;
	// a tool executing inside its known deadline is itself live evidence.
	const staleSample = observation.validity === 'stale' || (sample !== null && (sample.at > now ||
		(observation.validity === undefined && now - sample.at > policy.staleSampleMs && !recentStreamEvidence && !executing)));
	if (staleSample) flags.push('stale_sample');
	if (sample?.phase === 'provider' && observation.detail === 'current' && (observation.completedCalls === null || !streamAvailable)) {
		flags.push('missing_signals');
	}

	const telemetryReason: TelemetryReason | null =
		observation.validity === 'invalid' ? 'invalid_reads' : observation.validity === 'unavailable' ? 'no_sample' :
		missingSince !== null && now - missingSince >= policy.telemetryUnavailableMs ? 'no_sample' :
			invalidSince !== null && now - invalidSince >= policy.telemetryUnavailableMs ? 'invalid_reads' :
				staleSample ? 'stale_sample' : null;

	let repeatReason: RepeatReason | null = null;
	const repeat = work?.repeat ?? null;
	if (repeat && repeat.since !== null && repeat.lastCompletedAt != null && repeat.lastCompletedAt <= now &&
		repeat.consecutive >= policy.repeatedActionCount && repeat.lastCompletedAt - repeat.since >= policy.repeatedActionSpanMs) {
		if (repeat.kind === 'same_read' || repeat.kind === 'same_failure' || repeat.kind === 'same_refusal') repeatReason = repeat.kind;
	}

	let quietSilentMs: number | null = null;
	if (sample && sample.phase === 'provider' && streamAvailable && !executing && !staleSample) {
		const anchor = lastEventAt ?? observation.callStartedAt ?? sample.at;
		if (anchor <= now && now - anchor >= policy.providerQuietMs) quietSilentMs = now - anchor;
	}

	let callsSinceWork: number | null = null;
	if (sample?.phase === 'provider' && !activeTool && work && freshStream && observation.completedCalls !== null && workBaselineAt !== null && callsAtWorkBaseline !== null &&
		now - workBaselineAt >= policy.noAdvancementMs && observation.completedCalls - callsAtWorkBaseline >= policy.callsSinceWork) {
		callsSinceWork = observation.completedCalls - callsAtWorkBaseline;
	}

	// A failed refresh or discontinuity cannot corroborate a worker alarm. Classification
	// stays independent of owner confirmation; only the owner can consume `notify`.
	const recovered: AlarmKind[] = [];
	if (sample && !staleSample && !observation.invalidRead && !discontinuity && telemetryReason === null) {
		recovered.push('telemetry_unavailable');
		if (sample.phase !== 'provider' || (recentStreamEvidence && quietSilentMs === null)) recovered.push('provider_quiet');
		if (work && !activeTool) recovered.push('overdue_tool');
		if (work?.version === 2 && repeat?.kind === 'none') recovered.push('repeated_action');
		// A first sighting after restart is a baseline, not evidence that work resumed.
		if (lastWork && previous.now > 0 && lastWork.at <= now && lastWork.at > (previous.lastWorkAt ?? previous.now)) recovered.push('active_without_work');
	}
	if (telemetryReason === null && (!sample || observation.invalidRead || discontinuity)) {
		return { kind: 'normal', activity: 'unknown', adaptive, guidance, flags, recovered, notify: false, onsetSequence: null,
			state: { ...initialAnomalyState, now, missingSince, invalidSince, lastSequence } };
	}
	let alarmKind: AlarmKind | null = null;
	let context = '';
	if (telemetryReason !== null) { alarmKind = 'telemetry_unavailable'; context = telemetryReason; }
	else if (overdue && activeTool) { alarmKind = 'overdue_tool'; context = activeTool.kind; }
	else if (repeatReason !== null) { alarmKind = 'repeated_action'; context = repeatReason; }
	else if (quietSilentMs !== null) { alarmKind = 'provider_quiet'; context = `call:${sample?.calls ?? 0}`; }
	else if (callsSinceWork !== null) { alarmKind = 'active_without_work'; }

	if (alarmKind !== null) {
		if (candidate && candidate.kind === alarmKind && candidate.context === context) {
			confirmed = true;
		} else {
			candidate = { kind: alarmKind, context, onsetSequence: sample?.sequence ?? lastSequence ?? 0 };
			confirmed = false;
		}
	} else {
		candidate = null;
		confirmed = false;
	}
	// An existing hard stop takes precedence over advisory alerts (FR-4).
	const uncertainSince = invalidSince ?? missingSince;
	const ready = !telemetryReason || uncertainSince === null || now - uncertainSince >= policy.telemetryUnavailableMs;
	const notify = alarmKind !== null && confirmed && ready && guidance !== 'existing_stop';
	const state: AnomalyState = { now, missingSince, invalidSince, lastSequence, lastWorkAt, workBaselineAt, callsAtWorkBaseline, candidate, confirmed };
	const common = { state, adaptive, guidance, flags, recovered, notify, onsetSequence: candidate?.onsetSequence ?? null };

	if (telemetryReason !== null) return { ...common, kind: 'telemetry_unavailable', reason: telemetryReason };
	if (overdue && activeTool) return { ...common, kind: 'overdue_tool', tool: activeTool.kind };
	if (repeatReason !== null) return { ...common, kind: 'repeated_action', reason: repeatReason, count: repeat?.consecutive ?? 0 };
	if (quietSilentMs !== null) return { ...common, kind: 'provider_quiet', silentMs: quietSilentMs };
	if (callsSinceWork !== null) return { ...common, kind: 'active_without_work', callsSinceWork };
	const activity: NormalActivity = executing ? 'executing' :
		sample?.phase === 'provider' ? (freshStream ? 'generating' : 'waiting') : sample ? 'working' : 'unknown';
	return { ...common, kind: 'normal', activity };
}

const numberIn = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
const timestamp = (n: unknown): n is number => numberIn(n, 1, Number.MAX_SAFE_INTEGER);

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

function parseSample(input: unknown): AnomalySample | null | undefined {
	if (input === null) return null;
	if (!isRecord(input) || !exactKeys(input, ['sequence', 'at', 'phase', 'calls'])) return;
	const { sequence, at, phase, calls } = input;
	if (!numberIn(sequence, 1, Number.MAX_SAFE_INTEGER) || !timestamp(at) || !oneOf(phase, phases) || !numberIn(calls, 0, Number.MAX_SAFE_INTEGER)) return;
	return { sequence, at, phase, calls };
}

function parseStream(input: unknown): StreamSignal | null | undefined {
	if (input === null) return null;
	if (!isRecord(input) || !exactKeys(input, ['availability', 'lastEventAt'])) return;
	const { availability, lastEventAt } = input;
	if (!oneOf(availability, streamAvailabilities) || !(lastEventAt === null || timestamp(lastEventAt))) return;
	return { availability, lastEventAt };
}

/** Strict validation of an unknown observation record; the work detail reuses the Phase B parser. */
export function parseObservation(input: unknown): AnomalyObservation | undefined {
	if (!isRecord(input)) return;
	const { binding, lifecycle, outcome, independentReview, launchedAt, invalidRead, detail, completedCalls } = input;
	if (typeof binding !== 'string' || !binding || !oneOf(lifecycle, lifecycles) || !oneOf(outcome, outcomes) ||
		typeof independentReview !== 'boolean' || !timestamp(launchedAt) || typeof invalidRead !== 'boolean' || !oneOf(detail, detailStates) ||
		!(completedCalls === null || numberIn(completedCalls, 0, Number.MAX_SAFE_INTEGER))) return;
	const sample = parseSample(input.sample);
	const stream = parseStream(input.stream);
	if (sample === undefined || stream === undefined) return;
	let work: WorkSnapshot | null = null;
	if (detail === 'current') {
		if (!sample) return;
		const parsed = parseWork(input.work, createHash('sha256').update(binding).digest('hex'), sample.sequence);
		if (!parsed || (parsed.version === 2 && (parsed.completedCalls > sample.calls || parsed.completedCalls !== completedCalls))) return;
		work = parsed;
	}
	return { binding, lifecycle, outcome, independentReview, launchedAt, sample, invalidRead, detail, work, stream, completedCalls };
}
