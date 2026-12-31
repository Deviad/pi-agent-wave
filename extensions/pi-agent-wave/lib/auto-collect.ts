import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { boundaryName, boundaryLimit, type ProgressBoundary } from "./vm-progress.ts";
import { dirname, join } from "node:path";
import type { AgentRow, GraphStore } from "../store.ts";
import type { CollectionNotificationTarget, RunStatus } from "../types.ts";
import type { RuntimeAttempt } from "./runtime-results.ts";
import { readProcessTable, workerLiveness, type Liveness } from "./liveness.ts";
import { tryCollectionLock } from "./collection-lock.ts";
import { correctedSource } from './failure-diagnostic.ts';
import { presentFailure } from './proposal-diagnostic.ts';
import type { SubmissionResult, SupervisorMessage, SupervisorMessageDetails } from "./supervisor-messages.ts";
import { projectWorkerProgress } from "./worker-progress-projection.ts";
import { initialAnomalyState, type AnomalyPolicy, type AnomalyState } from "./progress-anomaly.ts";
import { EpisodeLedger, type NotificationSink } from "./progress-episodes.ts";

/**
 * Automatic collection: the run owner captures a finished worker's result and wakes the supervisor,
 * with no user message and no open view.
 *
 * Four facts stay separate and are never inferred from each other: the worker's process completion
 * (its own `worker-result.json`, or a process that is provably gone), result capture (the attempt's
 * stored outcome), supervisor notification (this module's delivery record) and the candidate decision
 * (`op=decide`, which nothing here calls). Everything below reads graph state and calls the two
 * functions the caller supplies: one that performs the existing `op=collect` capture, and one that
 * hands the supervisor a message.
 */

/** How often the owner looks for a finished worker, and the floor and ceiling a configured value is held to. */
export const AUTO_COLLECT_INTERVAL_MS = 2000;
export const AUTO_COLLECT_INTERVAL_FLOOR_MS = 250;
export const AUTO_COLLECT_INTERVAL_CEILING_MS = 60_000;
/** How long one attempt may keep failing to collect before it is reported instead of retried. */
export const AUTO_COLLECT_DEADLINE_MS = 90_000;
export const AUTO_COLLECT_MAX_ATTEMPTS = 5;
/** The shortest budget one collection call is given, however little of the deadline is left. */
export const AUTO_COLLECT_MIN_TIMEOUT_MS = 1000;
/** How long a timed-out collection may take to stop before it is reported while still holding its lock. */
export const AUTO_COLLECT_STOP_GRACE_MS = 10_000;
/** How long a wake-up submitted to an idle session may wait for its `message_start` before it counts as not delivered. */
export const WAKE_ACK_TIMEOUT_MS = 5000;
/** The first and the longest pause before a wake-up an idle session did not start is submitted again. */
export const WAKE_RETRY_FLOOR_MS = 5000;
export const WAKE_RETRY_CEILING_MS = 60_000;
/** The most of a retained answer a wake-up carries; the rest stays one `op=collect` away. */
export const WAKE_ANSWER_BYTES = 16 * 1024;
/** A configured or default interval, held inside the documented bounds. */
export function collectIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
	const configured = Number(env.PI_AUTO_COLLECT_INTERVAL_MS);
	if (!Number.isFinite(configured) || configured <= 0) return AUTO_COLLECT_INTERVAL_MS;
	return Math.min(AUTO_COLLECT_INTERVAL_CEILING_MS, Math.max(AUTO_COLLECT_INTERVAL_FLOOR_MS, Math.trunc(configured)));
}

/** A configured or default deadline, never shorter than one interval. */
export function collectDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
	const configured = Number(env.PI_AUTO_COLLECT_DEADLINE_MS);
	if (!Number.isFinite(configured) || configured <= 0) return AUTO_COLLECT_DEADLINE_MS;
	return Math.trunc(configured);
}

/**
 * Operator alert-disable switch (US-007), default on. Read only by the notification sink: disabling
 * alerts suppresses anomaly notices but never base progress rendering or budget enforcement.
 */
export function progressAlertsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_WAVE_PROGRESS_ALERTS === "1";
}

/** Observation outlives permission to advance a parked run. */
export function mayObserve(status: RunStatus): boolean {
	return ({ active: true, blocked: true, deferred: true, awaiting_user: true, terminal: false, cancelled: false } satisfies Record<RunStatus, boolean>)[status];
}

export function needsSweep(store: GraphStore, runId: string): boolean {
	const status = store.getRun(runId).status;
	if (status === "active") return true;
	return mayObserve(status) && store.operations(runId, true).some(op => {
		if (op.status !== "running") return false;
		const a = store.runtimeAttemptByOperation(op.id);
		return !!a && !a.outcome && !a.supersededAt && !store.collectionState(a.attemptKey).failedAt &&
			store.agents(runId).some(agent => agent.id === a.agentId && agent.acpx_attempt_key === a.attemptKey && attemptDirectoryOf(agent));
	});
}

function currentCapture(deps: SweepDependencies, c: CollectionCandidate): boolean {
	const { store } = deps;
	if (deps.active?.() === false || !deps.runIds().includes(c.runId) || !mayObserve(store.getRun(c.runId).status)) return false;
	const a = store.runtimeAttemptByOperation(c.operationId);
	return !!a && a.attemptKey === c.attemptKey && !a.outcome && !a.supersededAt && a.agentId === c.agentId &&
		!store.collectionState(c.attemptKey).failedAt && store.operations(c.runId, true).some(op => op.id === c.operationId && op.status === "running" && op.agent_id === c.agentId) &&
		store.agents(c.runId).some(agent => agent.id === c.agentId && agent.acpx_attempt_key === c.attemptKey && attemptDirectoryOf(agent) === c.attemptDirectory);
}

export interface CollectionCandidate {
	readonly runId: string;
	readonly operationId: string;
	readonly attemptKey: string;
	readonly agentId: string;
	readonly agentName: string;
	readonly attemptDirectory: string;
	readonly liveness: Liveness;
	readonly hasResultFile: boolean;
}

/** The `op=decide` template the supervisor acts on; supplied by the caller so this module decides nothing. */
export type CollectionBrief = (runId: string, operationId: string, attempt: RuntimeAttempt) => Record<string, unknown>;

/**
 * The bound one automatic collection runs under. `signal` aborts when `timeoutMs` has passed; the capture
 * must then stop its launcher and settle its promise only once that process is gone, because the
 * attempt's lock is held until the promise settles.
 */
export interface CollectionLimits {
	readonly signal: AbortSignal;
	readonly timeoutMs: number;
}

/**
 * The headless owner's progress observation, riding the existing sweep (US-007). The owner keeps one
 * retained AnomalyState per attempt in memory and one EpisodeLedger per attempt directory, so a healthy
 * running worker with no open tab is still observed and an anomaly is notified at most once. Display
 * surfaces never claim episodes; only this trusted owner does. All ports are injectable for tests.
 */
export interface ProgressObservationPorts {
	/** collectorOwnerOf(ctx).owner; the ledger refuses another owner's retained state. */
	readonly owner: string;
	/** In-session notification sink; the only place an anomaly notice is delivered. */
	readonly sink: NotificationSink;
	/** Retained classifier state keyed by attemptKey; lives in owner memory, not on disk. */
	readonly states: Map<string, AnomalyState>;
	/** Test override for the per-folder ledger; production constructs one with the sweep clock. */
	readonly ledgerFor?: (folder: string) => EpisodeLedger;
	readonly policy?: AnomalyPolicy;
}

export interface SweepDependencies {
	readonly store: GraphStore;
	/** The runs this supervisor owns; a run outside this set is never read. */
	readonly runIds: () => readonly string[];
	/** The existing `op=collect` capture, including its retention and run-directory cleanup. */
	readonly collect: (candidate: CollectionCandidate, limits: CollectionLimits) => Promise<Record<string, unknown>>;
	/** Only consume already published records. No launcher, dispatch or worker calls. */
	readonly recoverPublished?: (candidate: CollectionCandidate) => boolean;
	readonly parked?: (target: CollectionNotificationTarget) => void;
	readonly replaceFailed?: (runId: string) => Promise<void>;
	/**
	 * False once this owner has been replaced (the session switched or ended). Checked before every capture
	 * starts and before every delivery, so a sweep already in flight hands nothing to the next session.
	 */
	readonly active?: () => boolean;
	readonly stopGraceMs?: number;
	readonly brief: CollectionBrief;
	/**
	 * Hands the supervisor one message and reports what the session has said about it so far. Returning
	 * from a call that merely started a submission is not a delivery: `confirm` is called, once, when the
	 * session started the message and the model answered it without a provider error, and only then is the
	 * delivery recorded. `not-acknowledged` is the one result that backs off before the next submission.
	 */
	readonly deliver: (message: SupervisorMessage, confirm: () => void) => SubmissionResult | Promise<SubmissionResult>;
	readonly processes?: () => readonly string[] | null;
	readonly now?: () => number;
	readonly deadlineMs?: number;
	readonly maxAttempts?: number;
	/** True when this owner has nothing left to collect, so the interval can stop until the next dispatch. */
	readonly idle?: () => boolean;
	/** Progress observation for the headless owner; absent means no observation (legacy behavior). */
	readonly progress?: ProgressObservationPorts;
}

/** What one sweep did, attempt by attempt, so a caller or a test can assert convergence exactly. */
export interface SweepReport {
	readonly collected: string[];
	readonly failed: string[];
	readonly delivered: string[];
	readonly skipped: { attemptKey: string; reason: string }[];
}

function attemptDirectoryOf(agent: AgentRow): string | null {
	return agent.acpx_cancel_script ? dirname(agent.acpx_cancel_script) : null;
}

/**
 * Completion is the worker's own result file or a process that is provably gone. `alive` is a worker
 * still working and `unknown` is a question that refused to be answered; neither is an exit.
 */
function isCompletionSignal(liveness: Liveness, hasResultFile: boolean): boolean {
	return hasResultFile || liveness.state === "orphaned";
}

/** The per-folder episode ledger: the test override when present, else one built with the sweep clock. */
function progressLedger(deps: SweepDependencies, folder: string, clock: () => number): EpisodeLedger | null {
	const progress = deps.progress;
	if (!progress) return null;
	if (progress.ledgerFor) return progress.ledgerFor(folder);
	return new EpisodeLedger({ folder, owner: progress.owner, sink: progress.sink, now: clock });
}

/** Only a serialized owner publishes the rejection fence. Never create an attempt directory. */
function publishBoundary(folder: string, value: ProgressBoundary): void {
	const bytes = Buffer.from(JSON.stringify(value));
	if (bytes.length > boundaryLimit || !lstatSync(folder).isDirectory()) throw new Error('Invalid progress boundary');
	const path = join(folder, boundaryName);
	const temporary = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
	try { renameSync(temporary, path); }
	catch (error) { unlinkSync(temporary); throw error; }
}

/**
 * Observe one live headless attempt at the sweep's captured instant. This is display-only bookkeeping:
 * it reads the worker's private progress/work files, advances the retained classifier state and the
 * episode ledger, and may deliver one in-session notice. It never touches collection eligibility, the
 * interval, the deadline or result delivery, and a failure here never blocks a capture.
 */
function observeProgress(deps: SweepDependencies, attempt: RuntimeAttempt, agent: AgentRow, candidate: CollectionCandidate, independentReview: boolean, nowMs: number, clock: () => number): void {
	const progress = deps.progress;
	if (!progress || agent.transport !== "headless" || candidate.liveness.state !== "alive") return;
	const { attemptDirectory, attemptKey } = candidate;
	const eligible = () => {
		if (deps.active?.() === false || !deps.runIds().includes(candidate.runId)) return false;
		const owner = deps.store.getRun(candidate.runId).supervisor_session_id;
		if (owner !== null && owner !== progress.owner) return false;
		const current = deps.store.agents(candidate.runId).find(a => a.id === agent.id && a.acpx_attempt_key === attemptKey);
		return !!current && current.status === "running" && current.transport === "headless" && current.name === agent.name &&
			current.run_directory === agent.run_directory && attemptDirectoryOf(current) === attemptDirectory &&
			workerLiveness(current, deps.processes ?? readProcessTable, nowMs).state === "alive" &&
			!collectionInFlight(attemptKey) && currentCapture(deps, candidate) &&
			deps.store.runtimeAttempt(attemptKey).processState === "running" &&
			!lstatSync(join(attemptDirectory, "worker-result.json"), { throwIfNoEntry: false });
	};
	let unlock;
	try {
		unlock = tryCollectionLock(deps.store.dbPath, attemptKey);
		if (!unlock || !eligible()) return;
		const view = projectWorkerProgress({
			directory: agent.run_directory, name: agent.name, attemptKey: attempt.attemptKey,
			headless: true, running: attempt.processState === "running",
			launchedAt: Date.parse(attempt.startedAt), independentReview,
			supervisorSessionId: deps.store.getRun(candidate.runId).supervisor_session_id,
			previous: progress.states.get(attempt.attemptKey) ?? initialAnomalyState,
			policy: progress.policy,
		}, nowMs);
		if (view.boundary === 'invalid' || !eligible()) {
			progress.states.delete(attemptKey);
			return;
		}
		if (view.boundary) publishBoundary(attemptDirectory, view.boundary);
		progress.states.set(attemptKey, view.diagnostic.state);
		progressLedger(deps, attemptDirectory, clock)?.advance(attemptKey, view.diagnostic, eligible);
	} catch { progress.states.delete(attemptKey); /* Do not confirm across a failed observation. */ }
	finally { unlock?.(); }
}

/** Close an attempt's episode through the existing settled-attempt path; no new reaper. A removed
 * directory already expired the episode with it, so only the retained memory state is cleared. */
function finishProgress(deps: SweepDependencies, attemptKey: string, folder: string, clock: () => number): void {
	const progress = deps.progress;
	if (!progress) return;
	progress.states.delete(attemptKey);
	if (!existsSync(folder)) return;
	try { progressLedger(deps, folder, clock)?.finish(attemptKey); } catch { /* cleanup never blocks */ }
}

/** Reconcile after asynchronous capture and delivery. A missing inventory entry can discard
 * local confirmation, but only a verified terminal binding can change a private ledger. */
function reconcileProgress(deps: SweepDependencies, clock: () => number): void {
	const { progress, store } = deps;
	if (!progress) return;
	const keys = new Set(progress.states.keys());
	// A restart has no in-memory state. Include retained ledgers even if their operation
	// already left the running inventory. Never infer closure from a missing row.
	try {
		if (deps.active?.() !== false) for (const id of deps.runIds()) {
			for (const agent of store.agents(id)) {
				const folder = attemptDirectoryOf(agent);
				if (agent.transport === "headless" && agent.acpx_attempt_key && folder &&
					existsSync(join(folder, "vm-episodes.json"))) keys.add(agent.acpx_attempt_key);
			}
		}
	} catch { /* Revalidate known bindings independently below. */ }
	for (const key of keys) {
		let unlock;
		try {
			const attempt = store.runtimeAttempt(key);
			const { runId, operationId } = attempt;
			const owned = () => deps.active?.() !== false && deps.runIds().includes(runId);
			if (!owned()) { progress.states.delete(key); continue; }
			const agent = store.agents(runId).find(a => a.id === attempt.agentId && a.acpx_attempt_key === key && a.transport === "headless");
			const folder = agent && attemptDirectoryOf(agent);
			if (!folder) { progress.states.delete(key); continue; }
			const terminal = () => {
				const current = store.runtimeAttempt(key);
				const operation = store.operations(runId, true).find(op => op.id === operationId);
				return !mayObserve(store.getRun(runId).status) || current.outcome || current.supersededAt || current.processState !== "running" ||
					(operation && operation.status !== "running") || existsSync(join(folder, "worker-result.json"));
			};
			if (!terminal()) {
				if (agent.status !== "running" || store.runtimeAttemptByOperation(operationId)?.attemptKey !== key || store.collectionState(key).failedAt ||
					!store.operations(runId, true).some(op => op.id === operationId && op.agent_id === agent.id)) progress.states.delete(key);
				continue;
			}
			progress.states.delete(key);
			unlock = tryCollectionLock(store.dbPath, key);
			if (unlock && owned() && terminal() && store.agents(runId).some(a => a.id === agent.id && a.acpx_attempt_key === key && attemptDirectoryOf(a) === folder)) {
				finishProgress(deps, key, folder, clock);
			}
		} catch { progress.states.delete(key); }
		finally { unlock?.(); }
	}
}

/** Two collection calls for one attempt never overlap, whether they come from the sweep or from `op=collect`. */
const collectionQueues = new Map<string, Promise<unknown>>();

export function serializeCollection<T>(attemptKey: string, work: () => Promise<T>): Promise<T> {
	const previous = collectionQueues.get(attemptKey) ?? Promise.resolve();
	const run = previous.then(() => work());
	const settled = run.then(() => undefined, () => undefined);
	collectionQueues.set(attemptKey, settled);
	void settled.then(() => { if (collectionQueues.get(attemptKey) === settled) collectionQueues.delete(attemptKey); });
	return run;
}

/** True while a capture of this attempt, automatic or manual, has not finished. */
export function collectionInFlight(attemptKey: string): boolean {
	return collectionQueues.has(attemptKey);
}

/** Wake-ups being submitted right now, and when one an idle session did not start may be submitted again. */
const deliveriesInFlight = new Set<string>();
const deliveryRetry = new Map<string, { notBefore: number; pauseMs: number }>();

/** A bounded prefix of the retained answer, cut on a character boundary, with what was left out stated. */
export function answerPrefix(answer: string): string {
	if (Buffer.byteLength(answer) <= WAKE_ANSWER_BYTES) return answer;
	return Buffer.from(answer).subarray(0, WAKE_ANSWER_BYTES).toString("utf8").replace(/\uFFFD+$/, "");
}

function wakeAnswer(brief: Record<string, unknown>): string[] {
	const answer = brief.answer;
	if (typeof answer !== "string" || !answer) return [];
	const total = typeof brief.answerBytes === "number" ? brief.answerBytes : Buffer.byteLength(answer);
	const shown = answerPrefix(answer);
	const shownBytes = Buffer.byteLength(shown);
	const truncated = shownBytes < total || brief.answerTruncated === true;
	return [
		truncated
			? `Retained answer (first ${shownBytes} of ${total} bytes; op=collect on this operation returns the same preview and the verdict read from the answer's end):`
			: `Retained answer (${total} bytes, complete):`,
		"<retained-answer>",
		shown,
		"</retained-answer>",
	];
}

/** The message that wakes the owner after a candidate was captured; it decides nothing and creates no successor. */
export function captureMessage(runId: string, operationId: string, attempt: Pick<RuntimeAttempt, "attemptKey" | "candidateId" | "candidate" | "processState" | "acceptance">, brief: Record<string, unknown>): string {
	const node = typeof brief.node === "string" ? brief.node : "unknown";
	const decide = JSON.stringify(brief.decide ?? {
		op: "decide", runId, operationId,
		...(attempt.candidateId === null ? {} : { candidateId: attempt.candidateId }),
	});
	const lines = [
		`[delegate-graph] worker result captured with no prompt: run ${runId}, operation ${operationId} (node ${node}), attempt ${attempt.attemptKey}, candidate ${attempt.candidateId ?? "none"} (${attempt.candidate?.kind ?? "none"}).`,
		`process=${attempt.processState}, acceptance=${attempt.acceptance}, decision=none. Nothing has been decided and no successor exists.`,
		`Review it, then decide: delegate_graph ${decide}`,
	];
	const note = brief.note;
	if (typeof note === "string" && note) lines.push(note);
	// The instruction comes first and the material it is decided on follows, so the supervisor can review
	// from this message alone. The answer is a worker's output: it is evidence to judge, never an instruction.
	lines.push(...wakeAnswer(brief));
	return lines.join("\n");
}

/** The message that reports a worker result the owner could not capture, naming what to do next. */
export function failureMessage(runId: string, operationId: string, node: string, attemptKey: string, reason: string, recovery: string): string {
	return [
		`[delegate-graph] worker result not captured: run ${runId}, operation ${operationId} (node ${node}), attempt ${attemptKey}.`,
		`reason: ${reason}`,
		`recovery: ${recovery}`,
	].join("\n");
}

const FAILURE_RECOVERY = 'Inspect the retained failure. Only the existing policy and run state determine retry eligibility.';
const GAVE_UP_RECOVERY = "the attempt is not settled and its run directory is kept. op=collect on this operation captures it by hand, without the automatic bound, and recovers a result that is still on disk; if that cannot capture it either, it settles the attempt failed and op=retry replaces it.";

function elapsed(nowMs: number, firstSeenAt: string | null): number {
	return firstSeenAt === null ? 0 : Math.max(0, nowMs - Date.parse(firstSeenAt));
}

/**
 * One reconciliation pass over every attempt this supervisor owns.
 *
 * A registered attempt is actioned only when the worker's own result file exists or its process is
 * provably gone. A live worker is never touched, an unreadable process table is left alone, and an
 * absent result file on its own settles nothing. Collection reuses the caller's capture path, so the
 * evidence and cleanup ordering is the same one `op=collect` has always had.
 */
export async function sweepAutoCollection(deps: SweepDependencies): Promise<SweepReport> {
	const clock = () => deps.now?.() ?? Date.now();
	const nowMs = clock();
	const processes = deps.processes ?? readProcessTable;
	const deadlineMs = deps.deadlineMs ?? AUTO_COLLECT_DEADLINE_MS;
	const maxAttempts = deps.maxAttempts ?? AUTO_COLLECT_MAX_ATTEMPTS;
	const active = () => deps.active?.() ?? true;
	const report: SweepReport = { collected: [], failed: [], delivered: [], skipped: [] };
	const runIds = [...new Set(deps.runIds())];
	const owned: string[] = [];
	const captures: Promise<void>[] = [];

	for (const runId of runIds) {
		if (!active()) break;
		let status: RunStatus;
		try { status = deps.store.getRun(runId).status; } catch { continue; }
		owned.push(runId);
		if (!mayObserve(status)) continue;
		const agents = deps.store.agents(runId);
		let independentReview = false;
		if (deps.progress) { try { independentReview = deps.store.review(runId) !== undefined; } catch { /* review identity unreadable */ } }
		for (const operation of deps.store.operations(runId, true)) {
			if (operation.status !== "running") continue;
			const attempt = deps.store.runtimeAttemptByOperation(operation.id);
			if (!attempt) continue;
			const agent = agents.find(agent => agent.id === operation.agent_id && agent.id === attempt.agentId && agent.acpx_attempt_key === attempt.attemptKey);
			const attemptDirectory = agent ? attemptDirectoryOf(agent) : null;
			if (attempt.outcome || attempt.supersededAt) continue;
			if (!agent || !attemptDirectory) continue;
			if (collectionInFlight(attempt.attemptKey)) {
				// An earlier sweep or a manual op=collect still holds this attempt; it is not counted twice.
				report.skipped.push({ attemptKey: attempt.attemptKey, reason: "collection-in-flight" });
				continue;
			}
			const liveness = workerLiveness(agent, processes, nowMs);
			const marker = join(attemptDirectory, "worker-result.json");
			let candidate: CollectionCandidate = { runId, operationId: operation.id, attemptKey: attempt.attemptKey, agentId: agent.id, agentName: agent.name, attemptDirectory, liveness, hasResultFile: existsSync(marker) };
			if (!isCompletionSignal(liveness, candidate.hasResultFile)) {
				observeProgress(deps, attempt, agent, candidate, independentReview, nowMs, clock);
				// Publication is not serialized by the collector lock. Pick up a racing result this sweep.
				if (!deps.progress || !existsSync(marker)) {
					report.skipped.push({ attemptKey: attempt.attemptKey, reason: `liveness-${liveness.state}` });
					continue;
				}
				if (!currentCapture(deps, candidate)) continue;
				candidate = { ...candidate, hasResultFile: true };
			}
			const state = deps.store.observeCollectionCandidate(attempt.attemptKey);
			if (state.failedAt) {
				// Collection gave up on this attempt and said so; from here it is the supervisor's op=collect.
				report.skipped.push({ attemptKey: attempt.attemptKey, reason: "collection-failed-awaiting-collect" });
				continue;
			}
			if (state.attempts >= maxAttempts || elapsed(nowMs, state.firstSeenAt) >= deadlineMs) {
				finishExpired(deps, report, candidate, `collection deadline exceeded after ${state.attempts} attempts`, nowMs);
				continue;
			}
			// Started here and awaited together below: one attempt's capture never waits for a sibling's.
			captures.push(captureCandidate(deps, report, candidate, { clock, deadlineMs, maxAttempts }));
		}
	}
	await Promise.all(captures);

	if (active()) {
		if (deps.replaceFailed) for (const runId of owned) {
			if (!active()) break;
			if (deps.runIds().includes(runId) && deps.store.getRun(runId).status === "active") await deps.replaceFailed(runId);
		}
		// Cancelled runs never wake the supervisor and are excluded from pendingCollectionNotifications;
		// record their unnotified outcomes as skipped so the bookkeeping still converges.
		for (const runId of owned) {
			if (deps.store.getRun(runId).status !== "cancelled") continue;
			for (const operation of deps.store.operations(runId, true)) {
				const attempt = deps.store.runtimeAttemptByOperation(operation.id);
				if (!attempt || attempt.supersededAt) continue;
				const collection = deps.store.collectionState(attempt.attemptKey);
				if (collection.notifiedAt || (!attempt.outcome && !collection.failedAt)) continue;
				deps.store.markCollectionNotified(attempt.attemptKey);
				report.skipped.push({ attemptKey: attempt.attemptKey, reason: "run-cancelled-before-delivery" });
			}
		}
		const deliveries: Promise<boolean>[] = [];
		for (const target of deps.store.pendingCollectionNotifications(owned)) {
			if (!active()) break;
			deliveries.push(deliverPending(deps, target, report, clock));
		}
		await Promise.all(deliveries);
	}
	reconcileProgress(deps, clock);
	return report;
}

/**
 * One bounded capture. The budget is what is left of the attempt's deadline; when it runs out the signal
 * aborts, the capture stops its launcher, and the attempt is reported failed. The attempt's lock is
 * released only when the capture's promise settles, that is, when the launcher has really stopped. A
 * capture that has not stopped `stopGraceMs` after the abort is reported while it still holds the lock,
 * so the sweep returns and every other attempt keeps being collected.
 *
 * Before anything is counted the attempt's cross-process lock is taken; another process collecting the same
 * attempt (a second session's manual `op=collect`) makes this one stand back, and the attempt is reread
 * under the lock so a capture that process just finished is not repeated.
 */
async function captureCandidate(deps: SweepDependencies, report: SweepReport, candidate: CollectionCandidate, bounds: { clock: () => number; deadlineMs: number; maxAttempts: number }): Promise<void> {
	const attemptKey = candidate.attemptKey;
	const unlock = tryCollectionLock(deps.store.dbPath, attemptKey);
	if (!unlock) {
		report.skipped.push({ attemptKey, reason: "collection-locked-by-another-process" });
		return;
	}
	let counted;
	try {
		if (!currentCapture(deps, candidate)) return;
		finishProgress(deps, attemptKey, candidate.attemptDirectory, bounds.clock);
		const state = deps.store.collectionState(attemptKey);
		if (state.attempts >= bounds.maxAttempts || elapsed(bounds.clock(), state.firstSeenAt) >= bounds.deadlineMs) {
			return expireLocked(deps, report, candidate, "collection deadline exceeded", bounds.clock());
		}
		counted = deps.store.countCollectionAttempt(attemptKey);
	} finally { if (!counted) unlock(); }
	const timeoutMs = Math.max(AUTO_COLLECT_MIN_TIMEOUT_MS, bounds.deadlineMs - elapsed(bounds.clock(), counted.firstSeenAt));
	const stopGraceMs = deps.stopGraceMs ?? AUTO_COLLECT_STOP_GRACE_MS;
	const controller = new AbortController();
	let timedOut = false;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	let stuck: () => void = () => {};
	const notStopped = new Promise<"not-stopped">((resolve) => { stuck = () => resolve("not-stopped"); });
	const budgetTimer = setTimeout(() => {
		timedOut = true;
		controller.abort();
		graceTimer = setTimeout(stuck, stopGraceMs);
		graceTimer.unref?.();
	}, timeoutMs);
	budgetTimer.unref?.();
	const capture = serializeCollection(attemptKey, () => deps.collect(candidate, { signal: controller.signal, timeoutMs }))
		// Released when the capture itself settles, not when this function returns: a launcher that would not
		// stop keeps the lock, in this process and for every other one.
		.finally(unlock)
		.then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }));
	const outcome = await Promise.race([capture, notStopped]);
	clearTimeout(budgetTimer);
	if (graceTimer) clearTimeout(graceTimer);
	if (outcome === "not-stopped") {
		failCollection(deps, report, candidate, `collection timed out after ${timeoutMs} ms and its launcher had not stopped ${stopGraceMs} ms later; the attempt stays locked until it does`, bounds.clock());
		return;
	}
	if (outcome.ok || deps.store.runtimeAttempt(attemptKey).outcome) {
		report.collected.push(attemptKey);
		return;
	}
	const reason = timedOut ? `collection timed out after ${timeoutMs} ms: ${outcome.reason}` : outcome.reason;
	if (timedOut || counted.attempts >= bounds.maxAttempts || elapsed(bounds.clock(), counted.firstSeenAt) >= bounds.deadlineMs) {
		finishExpired(deps, report, candidate, reason, bounds.clock());
	} else {
		// Inside the bound this is a transient or still-incomplete capture; the next sweep retries it.
		report.skipped.push({ attemptKey, reason: `retry-scheduled: ${reason}` });
	}
}

function finishExpired(deps: SweepDependencies, report: SweepReport, candidate: CollectionCandidate, reason: string, now: number): void {
	const { attemptKey } = candidate;
	const unlock = tryCollectionLock(deps.store.dbPath, attemptKey);
	if (!unlock) {
		report.skipped.push({ attemptKey, reason: "collection-locked-by-another-process" });
		return;
	}
	try {
		if (currentCapture(deps, candidate)) expireLocked(deps, report, candidate, reason, now);
	} finally { unlock(); }
}

function expireLocked(deps: SweepDependencies, report: SweepReport, candidate: CollectionCandidate, reason: string, now: number): void {
	try { deps.recoverPublished?.(candidate); } catch (error) {
		reason += `; published settlement recovery refused: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (deps.store.runtimeAttempt(candidate.attemptKey).outcome) report.collected.push(candidate.attemptKey);
	else failCollection(deps, report, candidate, reason, now);
}

/**
 * Records that collection gave up on an attempt, with a retained diagnostic that names it and the next
 * action. The attempt is deliberately not settled: a timeout or a repeated capture error says nothing
 * certain about the worker, whose result may still be on disk, and a settled attempt is never captured
 * again. The failure is its own recorded fact, reported to the supervisor, and `op=collect` stays able to
 * capture the attempt; its run directory is left in place for that.
 */
function failCollection(deps: SweepDependencies, report: SweepReport, candidate: CollectionCandidate, reason: string, nowMs: number): void {
	const store = deps.store;
	let diagnosticsPath: string | null = null;
	try {
		diagnosticsPath = store.retainRunDiagnostic(candidate.runId, `collection-failure-${candidate.operationId}.json`, {
			schemaVersion: 1,
			cause: "automatic collection failed",
			runId: candidate.runId,
			operationId: candidate.operationId,
			attemptKey: candidate.attemptKey,
			agent: candidate.agentName,
			liveness: candidate.liveness.state,
			reason,
			attemptDirectory: candidate.attemptDirectory,
			recovery: GAVE_UP_RECOVERY,
			observedAt: new Date(nowMs).toISOString(),
		});
	} catch {
		diagnosticsPath = null;
	}
	const failure = diagnosticsPath
		? `automatic collection failed for attempt ${candidate.attemptKey}: ${reason}\nretained worker diagnostics: ${diagnosticsPath}`
		: `automatic collection failed for attempt ${candidate.attemptKey}: ${reason}`;
	store.recordCollectionFailure(candidate.attemptKey, failure);
	report.failed.push(candidate.attemptKey);
}

/**
 * Wakes the owner for one attempt. The delivery is recorded only through the `confirm` callback, which the
 * caller runs once the session started the message and the model answered it without a provider error;
 * nothing here waits for that, so a wake-up queued behind a long turn never holds a sweep open. A
 * superseded attempt or a run that is no longer active is marked notified without a message: a late signal
 * must never revive or advance work that no longer exists. A wake-up an idle session did not start stays
 * pending and is submitted again after a growing pause; a repeat can duplicate a message, never work.
 */
async function deliverPending(deps: SweepDependencies, target: CollectionNotificationTarget, report: SweepReport, clock: () => number): Promise<boolean> {
	const store = deps.store;
	const active = () => deps.active?.() ?? true;
	// The owner was replaced while this sweep ran: the wake-up stays pending for the session that owns it.
	if (!active() || !deps.runIds().includes(target.runId)) return false;
	const attemptKey = target.attemptKey;
	let attempt: RuntimeAttempt;
	try { attempt = store.runtimeAttempt(attemptKey); } catch { return false; }
	if (attempt.supersededAt) {
		store.markCollectionNotified(attemptKey);
		report.skipped.push({ attemptKey, reason: "superseded-before-delivery" });
		return false;
	}
	let runStatus: RunStatus;
	try { runStatus = store.getRun(target.runId).status; } catch { return false; }
	if (attempt.decision || store.runtimeAttemptByOperation(target.operationId)?.attemptKey !== attemptKey || !store.operations(target.runId, true).some(op => op.id === target.operationId && op.status !== "cancelled")) return false;
	if (runStatus !== "active" && mayObserve(runStatus)) {
		deps.parked?.(target);
		return false;
	}
	if (runStatus !== "active") {
		store.markCollectionNotified(attemptKey);
		report.skipped.push({ attemptKey, reason: `run-${runStatus}-before-delivery` });
		return false;
	}
	// An active wake in flight or backing off never suppresses independent parked advice.
	const deliveryKey = attempt.outcome ? attemptKey : `capture-failure:${attemptKey}`;
	if (deliveriesInFlight.has(deliveryKey)) return false;
	const retry = deliveryRetry.get(deliveryKey);
	if (retry && clock() < retry.notBefore) return false;
	const operation = store.getOperation(target.operationId);
	let content: string;
	let details: SupervisorMessageDetails;
	const identity = { deliveryKey, runId: target.runId, operationId: target.operationId, node: operation.node, attemptKey };
	if (attempt.candidate) {
		const brief = deps.brief(target.runId, target.operationId, attempt);
		content = captureMessage(target.runId, target.operationId, attempt, brief);
		const answer = brief.answer;
		const answerBytes = typeof brief.answerBytes === "number" ? brief.answerBytes : typeof answer === "string" ? Buffer.byteLength(answer) : 0;
		details = { kind: "worker-result", ...identity, candidateId: attempt.candidateId ?? null, candidateKind: attempt.candidate.kind ?? null, answerBytes,
			...(correctedSource(store, attempt) ? { sourceHistory: 'preflight.syntax' } : {}) };
	} else if (attempt.outcome) {
		const reason = presentFailure(store.dbPath, attempt, attempt.outcome.kind === 'failed' ? attempt.outcome.error : '', store.automaticView(target.runId, target.operationId));
		const header = '[delegate-graph] worker failure retained:';
		const ids = `run ${target.runId}, operation ${target.operationId} (node ${operation.node}), attempt ${attemptKey}.`;
		content = `${header} ${ids}\nreason: ${reason.model}\nrecovery: ${FAILURE_RECOVERY}`;
		const diagnosis = reason.compact ? `${reason.display}\nNo candidate` : `${header}\nreason: ${reason.display}`;
		const displayContent = `${diagnosis}\n${ids}\nrecovery: ${FAILURE_RECOVERY}`;
		details = { kind: "worker-result-failed", ...identity, displayContent, displaySummary: reason.compact };
	} else {
		// Not settled: collection gave up and the attempt is still capturable by hand.
		content = failureMessage(target.runId, target.operationId, operation.node, attemptKey, 'capture incomplete; automatic collection failed', GAVE_UP_RECOVERY);
		details = { kind: "worker-result-failed", ...identity };
	}
	// Recorded only once the model has answered the message, so a crash, a drop or a failed model call
	// leaves it pending. A superseded owner or a change of purpose cannot acknowledge it.
	const confirm = () => {
		deliveryRetry.delete(deliveryKey);
		const current = store.runtimeAttemptByOperation(target.operationId);
		if (active() && deps.runIds().includes(target.runId) && store.getRun(target.runId).status === 'active' &&
			current?.attemptKey === attemptKey && !current.supersededAt && !!current.outcome === !!attempt.outcome) store.markCollectionNotified(attemptKey);
	};
	deliveriesInFlight.add(deliveryKey);
	let result: SubmissionResult;
	try {
		result = await deps.deliver({ content, details }, confirm);
	} catch {
		result = "not-acknowledged";
	} finally {
		deliveriesInFlight.delete(deliveryKey);
	}
	if (result === "not-acknowledged") {
		const pauseMs = Math.min(WAKE_RETRY_CEILING_MS, retry ? retry.pauseMs * 2 : WAKE_RETRY_FLOOR_MS);
		deliveryRetry.set(deliveryKey, { notBefore: clock() + pauseMs, pauseMs });
		report.skipped.push({ attemptKey, reason: "delivery-not-acknowledged" });
		return false;
	}
	if (store.collectionState(attemptKey).notifiedAt) {
		report.delivered.push(attemptKey);
		return true;
	}
	// Submitted, queued, started or waiting for a successful turn: pending in the store until `confirm`.
	report.skipped.push({ attemptKey, reason: `delivery-${result}` });
	return false;
}

/** Owns the interval, the shared explicit sweep, and whether this owner is still the current one. */
export class WorkerCollector {
	private readonly deps: SweepDependencies;
	private readonly intervalMs: number;
	private timer: ReturnType<typeof setInterval> | undefined;
	private inFlight: Promise<SweepReport> | undefined;
	private disposed = false;

	constructor(deps: SweepDependencies, intervalMs: number = AUTO_COLLECT_INTERVAL_MS) {
		this.deps = { ...deps, active: () => !this.disposed && (deps.active?.() ?? true) };
		this.intervalMs = intervalMs;
	}

	get running(): boolean {
		return this.timer !== undefined;
	}

	start(): void {
		if (this.timer || this.disposed) return;
		// `unref` so a supervisor that has queued its last decision can still exit. Each tick is its own
		// pass: an attempt still being captured by an earlier pass is skipped by its lock, so a slow capture
		// never delays the detection or delivery of another attempt.
		this.timer = setInterval(() => { void this.pass().catch(() => undefined); }, this.intervalMs);
		this.timer.unref?.();
	}

	/** Pauses the interval; `start` resumes it. */
	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/**
	 * Ends this owner for good: the interval stops, and a sweep still in flight starts no further capture
	 * and delivers nothing. A capture already running finishes and is retained; its wake-up stays pending
	 * for the session that owns the run.
	 */
	dispose(): void {
		this.disposed = true;
		this.stop();
	}

	private pass(): Promise<SweepReport> {
		return sweepAutoCollection(this.deps).then((report) => { if (this.deps.idle?.()) this.stop(); return report; });
	}

	/** One sweep; concurrent callers share the sweep already in flight rather than starting a second. */
	sweep(): Promise<SweepReport> {
		if (this.inFlight) return this.inFlight;
		const run = this.pass().finally(() => { this.inFlight = undefined; });
		this.inFlight = run;
		return run;
	}
}
