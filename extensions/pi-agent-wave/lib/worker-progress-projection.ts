import { join } from 'node:path';
import type { AgentRow } from '../store.ts';
import type { RuntimeAttempt } from './runtime-results.ts';
import { captureProgress, renderProgress, type ProgressCapture, type VmProgress } from './vm-progress.ts';
import { captureWork, workTools, type WorkSnapshot } from './vm-work.ts';
import {
	classify, defaultAnomalyPolicy, initialAnomalyState, parseObservation,
	type AlarmKind, type AnomalyObservation, type AnomalyPolicy, type AnomalyState,
	type DetailState, type Diagnostic, type StreamSignal,
} from './progress-anomaly.ts';

// US-007 (tasks/prd-vm-progress-reliability.md, Phase C): one captured instant of a running
// worker's progress, shared by every display surface and by the headless owner's observation
// pass. Pure over its inputs: it reads only the worker's private progress/work files and keeps
// no supervisor state, so the separate-process worker viewer can import it directly. The base
// snapshot keeps activeProgress's headless-only gate — Herdr workers render their pane instead.

/** Identity and lifecycle facts the caller resolves from the store; everything else is read here. */
export interface ProgressFacts {
	/** agent.run_directory; null when the worker has no private run directory. */
	readonly directory: string | null;
	readonly name: string;
	/** The attempt binding key; also the anomaly/episode binding. */
	readonly attemptKey: string;
	/** transport === 'headless'; Herdr workers keep pane rendering. */
	readonly headless: boolean;
	/** processState running, not superseded, and the agent/attempt identity matches. */
	readonly running: boolean;
	/** Date.parse(attempt.startedAt); the launch instant the classifier ages from. */
	readonly launchedAt: number;
	/** The run is an evidence-only independent review (adaptive guidance is off). */
	readonly independentReview: boolean;
	/** The owner's retained state for this binding; display surfaces pass the initial state. */
	readonly supervisorSessionId?: string | null;
	readonly previous?: AnomalyState;
	readonly policy?: AnomalyPolicy;
}

/** One projection: the gated base snapshot, its joined work detail, the classifier's diagnostic,
 * and the compact/expanded renderings every surface formats identically for the same instant. */
export interface ProgressView {
	readonly capturedAt: number;
	readonly validity: ProgressCapture['kind'];
	/** Only the collector may persist a new fence; never forward it to a worker or a notice. */
	readonly boundary?: ProgressCapture['boundary'];
	readonly progress: VmProgress | undefined;
	/** Historical evidence only; never join work or stream data against it. */
	readonly lastKnown?: VmProgress;
	readonly work: WorkSnapshot | undefined;
	readonly diagnostic: Diagnostic;
	readonly detailState: DetailState;
	readonly compact: string;
	readonly summary: string;
	readonly detail: string;
}

/** The provider stream observer is only meaningful during a provider call with a call number;
 * elsewhere there is no stream to age. A provider call whose activity file could not be joined
 * is honestly unknown, never a fabricated event. */
function streamSignal(base: VmProgress | undefined): StreamSignal {
	if (base && base.phase === 'provider' && base.calls > 0 && base.callStartedAt !== undefined) {
		if (typeof base.lastEventAt === 'number') return { availability: 'available', lastEventAt: base.lastEventAt };
		if (base.lastEventAt === null) return { availability: 'available', lastEventAt: null };
		return { availability: 'unavailable', lastEventAt: null };
	}
	return { availability: 'unsupported', lastEventAt: null };
}

export function alarmLabel(kind: AlarmKind): string {
	switch (kind) {
		case 'telemetry_unavailable': return 'telemetry unavailable';
		case 'overdue_tool': return 'overdue tool';
		case 'repeated_action': return 'repeated action';
		case 'provider_quiet': return 'provider quiet';
		case 'active_without_work': return 'active without new work';
	}
}

/** The dominant warning label; normal/terminal add nothing so legacy renderings stay byte-exact. */
function diagnosticSuffix(diagnostic: Diagnostic): string {
	if (diagnostic.kind === 'normal' || diagnostic.kind === 'terminal') return '';
	return ` · ${alarmLabel(diagnostic.kind)}`;
}

function workAge(work: WorkSnapshot, now: number): string {
	return work.lastWork ? `${Math.max(0, Math.floor((now - work.lastWork.at) / 1000))}s ago` : 'none';
}

function balances(work: WorkSnapshot, expanded: boolean): string[] {
	const { readBytes, repositoryBytes, checks, milliseconds, providerCalls, outputTokens } = work.remaining;
	const parts: string[] = [];
	if (readBytes !== null || expanded) parts.push(`${readBytes ?? 'unknown'} input bytes`);
	if (repositoryBytes !== null || expanded) parts.push(`${repositoryBytes ?? 'unknown'} repository bytes`);
	if (checks !== null || expanded) parts.push(`checks left ${checks ?? 'unknown'}`);
	if (milliseconds !== null || expanded) parts.push(`${milliseconds ?? 'unknown'} ms`);
	if (providerCalls !== null || expanded) parts.push(`calls left ${providerCalls ?? 'unknown'}`);
	if (outputTokens !== null) parts.push(`${outputTokens} tokens`);
	else if (expanded && !work.adaptive) parts.push('token balance unavailable');
	return parts;
}

function workDetail(work: WorkSnapshot, now: number, expanded: boolean): string {
	const parts = [`work ${workAge(work, now)}${work.lastWork ? ` (${work.lastWork.kind.replaceAll('_', ' ')})` : ''}`];
	if (work.version === 2) parts.push(`${work.completedCalls} completed calls`);
	if (expanded) {
		if (work.version === 1) parts.push('completed calls unknown');
		for (const name of workTools) {
			const counts = work.tools[name];
			const offered = work.version === 2 ? work.offered.includes(name) : undefined;
			if (!counts || offered === false && !counts.started) { parts.push(`${name} unavailable`); continue; }
			const availability = offered === false ? ' (now unavailable)' : offered ? ' (offered)' : '';
			parts.push(`${name} ${counts.ok}/${counts.started} transport ok, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.replayed} replayed${availability}`);
		}
		if (work.version === 2) for (const [name, exits] of Object.entries(work.exits)) {
			parts.push(`${name} exits zero ${exits.zero}, nonzero ${exits.nonzero}, unknown ${exits.unknown}`);
		}
		if (work.active) parts.push(`executing ${work.active.kind}, deadline ${work.active.deadlineAt ?? 'unknown'}`);
		parts.push(`adaptive ${work.adaptive ? 'on' : 'off'}`);
	}
	const remaining = balances(work, expanded);
	if (remaining.length) parts.push(`${work.inspection} remaining at sample: ${remaining.join(', ')}`);
	return ` · ${parts.join(' | ')}`;
}

/** Project one captured instant. `now` is supplied by the caller (one value per draw) so every
 * surface ages the same snapshot identically; the function itself never reads the clock. */
export function projectWorkerProgress(facts: ProgressFacts, now: number): ProgressView {
	const gated = facts.directory !== null && facts.headless && facts.running;
	const policy = facts.policy ?? defaultAnomalyPolicy;
	const waiting = facts.launchedAt > 0 && facts.launchedAt <= now && now - facts.launchedAt < policy.telemetryUnavailableMs;
	const capture: ProgressCapture = !facts.running ? { kind: 'terminal' } : gated
		? captureProgress(facts.directory, facts.name, facts.attemptKey, now, waiting, facts.supervisorSessionId) : { kind: 'unavailable' };
	const base = capture.kind === 'current' || capture.kind === 'terminal' ? capture.sample : undefined;
	const folder = facts.directory !== null ? join(facts.directory, 'acpx', facts.name) : null;
	const joined = base && folder ? captureWork(folder, facts.attemptKey, base.sequence, base.calls, now) : undefined;
	const work = joined?.kind === 'current' ? joined.work : undefined;
	const detailState: DetailState = joined?.kind ?? 'absent';
	// The base reader types phase as string; parseObservation is the landed validator that narrows
	// it to the anomaly enum and re-checks the joined detail, so no unchecked assertion is needed.
	const raw = {
		binding: facts.attemptKey,
		lifecycle: facts.running ? 'active' : 'exited',
		outcome: 'unknown',
		independentReview: facts.independentReview,
		launchedAt: facts.launchedAt,
		sample: base ? { sequence: base.sequence, at: base.at, phase: base.phase, calls: base.calls } : null,
		invalidRead: false,
		detail: detailState,
		work: work ?? null,
		stream: streamSignal(base),
		completedCalls: work?.version === 2 ? work.completedCalls : null,
	};
	const fallback: AnomalyObservation = {
		binding: facts.attemptKey,
		lifecycle: facts.running ? 'active' : 'exited',
		outcome: 'unknown',
		independentReview: facts.independentReview,
		launchedAt: facts.launchedAt,
		sample: null, invalidRead: false, detail: 'absent', work: null,
		stream: { availability: 'unsupported', lastEventAt: null },
		completedCalls: null,
	};
	const observation: AnomalyObservation = {
		...(parseObservation(raw) ?? fallback), validity: capture.kind, callStartedAt: base?.callStartedAt,
		invalidRead: capture.kind === 'invalid' || capture.kind === 'stale',
		lifecycle: capture.kind === 'terminal' ? 'exited' : 'active',
	};
	const diagnostic = classify(observation, facts.previous ?? initialAnomalyState, now, policy);
	const warning = diagnosticSuffix(diagnostic);
	const label = diagnostic.kind === 'terminal' ? (facts.running ? 'awaiting capture' : 'terminal') : diagnostic.kind === 'normal' ? base?.phase ?? capture.kind : alarmLabel(diagnostic.kind);
	const compact = `${label}${base?.calls ? ` · call ${base.calls}` : ''}`;
	const lastKnown = capture.kind === 'current' ? undefined : capture.lastKnown;
	const historical = lastKnown && lastKnown.at <= now ? ` · last known ${Math.floor((now - lastKnown.at) / 1000)}s ago` : '';
	const status = capture.kind === 'terminal' && facts.running ? 'terminal · awaiting capture' : capture.kind;
	const suffix = `${!base && facts.headless ? ` · ${status}${historical}` : ''}${warning}`;
	const missing = base ? ` · work unavailable (${detailState})` : '';
	const summary = `${renderProgress(base, now, 'summary', work)}${work ? workDetail(work, now, false) : missing}${suffix}`;
	const detail = `${renderProgress(base, now, 'detail', work)}${work ? workDetail(work, now, true) : missing}${suffix}`;
	return { capturedAt: now, validity: capture.kind, boundary: capture.boundary, progress: base, lastKnown, work, detailState, diagnostic, compact, summary, detail };
}

/** Build the facts from a store agent/attempt pair, replicating activeProgress's identity gate so every
 * surface projects the same snapshot. Display surfaces pass no retained state (a fresh instant); the
 * headless owner passes its retained state. Type-only store imports keep this module supervisor-free. */
export function progressFactsFor(agent: AgentRow | undefined, attempt: RuntimeAttempt | undefined, independentReview: boolean, options: Pick<ProgressFacts, 'supervisorSessionId' | 'previous' | 'policy'> = {}): ProgressFacts {
	const running = !!agent && !!attempt && attempt.processState === 'running' && !attempt.supersededAt &&
		attempt.agentId === agent.id && attempt.attemptKey === agent.acpx_attempt_key;
	return {
		directory: agent?.run_directory ?? null,
		name: agent?.name ?? '',
		attemptKey: attempt?.attemptKey ?? '',
		headless: agent?.transport === 'headless',
		running,
		launchedAt: attempt ? Date.parse(attempt.startedAt) : 0,
		independentReview,
		supervisorSessionId: options.supervisorSessionId,
		previous: options.previous,
		policy: options.policy,
	};
}
