import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentRow, GraphStore } from "../store.ts";
import type { CollectionNotificationTarget } from "../types.ts";
import type { RuntimeAttempt } from "./runtime-results.ts";
import { readProcessTable, workerLiveness, type Liveness } from "./liveness.ts";
import { tryCollectionLock } from "./collection-lock.ts";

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
/** How long a submitted wake-up may go unacknowledged by the session before it counts as not delivered. */
export const WAKE_ACK_TIMEOUT_MS = 5000;
/** The first and the longest pause before a wake-up the session did not acknowledge is submitted again. */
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

/** What the sweep learned about one registered attempt before deciding whether to collect it. */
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

export interface SweepDependencies {
	readonly store: GraphStore;
	/** The runs this supervisor owns; a run outside this set is never read. */
	readonly runIds: () => readonly string[];
	/** The existing `op=collect` capture, including its retention and run-directory cleanup. */
	readonly collect: (candidate: CollectionCandidate, limits: CollectionLimits) => Promise<Record<string, unknown>>;
	/** Only consume already published records. No launcher, dispatch or worker calls. */
	readonly recoverPublished?: (candidate: CollectionCandidate) => boolean;
	readonly replaceFailed?: (runId: string) => Promise<void>;
	/**
	 * False once this owner has been replaced (the session switched or ended). Checked before every capture
	 * starts and before every delivery, so a sweep already in flight hands nothing to the next session.
	 */
	readonly active?: () => boolean;
	readonly stopGraceMs?: number;
	readonly brief: CollectionBrief;
	/**
	 * Hands the supervisor one message and reports whether the session took it. `false` means it was not
	 * acknowledged (rejected, or no confirmation in time): the wake-up then stays pending and is submitted
	 * again later. Returning from a call that merely started a submission is not an acknowledgement.
	 */
	readonly deliver: (message: string) => boolean | Promise<boolean>;
	readonly processes?: () => readonly string[] | null;
	readonly now?: () => number;
	readonly deadlineMs?: number;
	readonly maxAttempts?: number;
	/** True when this owner has nothing left to collect, so the interval can stop until the next dispatch. */
	readonly idle?: () => boolean;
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

/**
 * Acknowledgements for submitted wake-ups. Pi's `sendUserMessage` returns before the session has accepted
 * the prompt and reports a rejection (compaction in progress, no model, no credential) only to its own error
 * handler, so its return proves nothing. The session's own events do: an `input` event that carries a
 * streaming behaviour means the message is being queued behind the running turn, and `before_agent_start`
 * with the message as its prompt means a turn started on it. The extension forwards both to `acknowledge`.
 */
export class WakeAcknowledgements {
	private readonly waiting = new Map<string, ((accepted: boolean) => void)[]>();

	/** Submits through `send` and resolves true once `acknowledge(message)` is called, false after `timeoutMs`. */
	submit(message: string, send: (message: string) => void, timeoutMs: number = WAKE_ACK_TIMEOUT_MS): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			let settle: (accepted: boolean) => void = () => {};
			const timer = setTimeout(() => settle(false), timeoutMs);
			timer.unref?.();
			settle = (accepted) => {
				clearTimeout(timer);
				const rest = (this.waiting.get(message) ?? []).filter((entry) => entry !== settle);
				if (rest.length) this.waiting.set(message, rest); else this.waiting.delete(message);
				resolve(accepted);
			};
			this.waiting.set(message, [...(this.waiting.get(message) ?? []), settle]);
			try { send(message); } catch { settle(false); }
		});
	}

	/** The session took a message with this text; the oldest submission of it is acknowledged. */
	acknowledge(text: string): void {
		this.waiting.get(text)?.[0]?.(true);
	}
}

/** Wake-ups being submitted right now, and when one the session did not acknowledge may be submitted again. */
const deliveriesInFlight = new Set<string>();
const deliveryRetry = new Map<string, { notBefore: number; pauseMs: number }>();

/** A bounded prefix of the retained answer, cut on a character boundary, with what was left out stated. */
function wakeAnswer(brief: Record<string, unknown>): string[] {
	const answer = brief.answer;
	if (typeof answer !== "string" || !answer) return [];
	const total = typeof brief.answerBytes === "number" ? brief.answerBytes : Buffer.byteLength(answer);
	let shown = answer;
	if (Buffer.byteLength(shown) > WAKE_ANSWER_BYTES) {
		shown = Buffer.from(shown).subarray(0, WAKE_ANSWER_BYTES).toString("utf8").replace(/\uFFFD+$/, "");
	}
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
export function captureMessage(runId: string, operationId: string, attempt: RuntimeAttempt, brief: Record<string, unknown>): string {
	const node = typeof brief.node === "string" ? brief.node : "unknown";
	const decide = JSON.stringify(brief.decide ?? { op: "decide", runId, operationId });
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

const CAPTURE_RECOVERY = "op=collect retries the capture by hand; if it fails again, op=retry replaces the attempt, and op=resolve retry applies once the run parks.";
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
		let status: string;
		try { status = deps.store.getRun(runId).status; } catch { continue; }
		// A run that is parked, cancelled or terminal is never captured into, but its already-captured outcome
		// still has to be marked so a later sweep cannot wake it.
		owned.push(runId);
		if (status !== "active") continue;
		const agents = deps.store.agents(runId);
		for (const operation of deps.store.operations(runId, true)) {
			if (operation.status !== "running") continue;
			const attempt = deps.store.runtimeAttemptByOperation(operation.id);
			if (!attempt || attempt.outcome || attempt.supersededAt) continue;
			const agent = agents.find((candidate) => candidate.id === operation.agent_id) ?? agents.find((candidate) => candidate.acpx_attempt_key === attempt.attemptKey);
			if (!agent) continue;
			const attemptDirectory = attemptDirectoryOf(agent);
			if (!attemptDirectory) continue;
			if (collectionInFlight(attempt.attemptKey)) {
				// An earlier sweep or a manual op=collect still holds this attempt; it is not counted twice.
				report.skipped.push({ attemptKey: attempt.attemptKey, reason: "collection-in-flight" });
				continue;
			}
			const liveness = workerLiveness(agent, processes, nowMs);
			const hasResultFile = existsSync(join(attemptDirectory, "worker-result.json"));
			if (!isCompletionSignal(liveness, hasResultFile)) {
				// A slow worker and a refused process table are both left running; the deadline counts from the
				// first completion signal, never from dispatch, so a long turn is never mistaken for a stall.
				report.skipped.push({ attemptKey: attempt.attemptKey, reason: `liveness-${liveness.state}` });
				continue;
			}
			const state = deps.store.observeCollectionCandidate(attempt.attemptKey);
			if (state.failedAt) {
				// Collection gave up on this attempt and said so; from here it is the supervisor's op=collect.
				report.skipped.push({ attemptKey: attempt.attemptKey, reason: "collection-failed-awaiting-collect" });
				continue;
			}
			const candidate: CollectionCandidate = { runId, operationId: operation.id, attemptKey: attempt.attemptKey, agentId: agent.id, agentName: agent.name, attemptDirectory, liveness, hasResultFile };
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
			await deps.replaceFailed(runId);
		}
		const deliveries: Promise<boolean>[] = [];
		for (const target of deps.store.pendingCollectionNotifications(owned)) {
			if (!active()) break;
			deliveries.push(deliverPending(deps, target, report, clock));
		}
		await Promise.all(deliveries);
	}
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
	const current = deps.store.runtimeAttempt(attemptKey);
	if (current.outcome || current.supersededAt) {
		unlock();
		report.skipped.push({ attemptKey, reason: "settled-by-another-collector" });
		return;
	}
	const counted = deps.store.countCollectionAttempt(attemptKey);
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
	if (outcome.ok) {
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
	const { attemptKey, runId, operationId } = candidate;
	const unlock = tryCollectionLock(deps.store.dbPath, attemptKey);
	if (!unlock) {
		report.skipped.push({ attemptKey, reason: "collection-locked-by-another-process" });
		return;
	}
	try {
		if (deps.active?.() === false || !deps.runIds().includes(runId) || deps.store.getRun(runId).status !== "active") return;
		const current = deps.store.runtimeAttemptByOperation(operationId);
		if (!current || current.attemptKey !== attemptKey || current.outcome || current.supersededAt || deps.store.collectionState(attemptKey).failedAt) return;
		try {
			deps.recoverPublished?.(candidate);
		} catch (error) {
			reason += `; published settlement recovery refused: ${error instanceof Error ? error.message : String(error)}`;
		}
		// Disposal may throw after the durable settlement. Never issue a second, conflicting outcome.
		if (deps.store.runtimeAttempt(attemptKey).outcome) report.collected.push(attemptKey);
		else failCollection(deps, report, candidate, reason, now);
	} finally { unlock(); }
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
 * Wakes the owner for one attempt and records the delivery once the session has acknowledged it. A
 * superseded attempt or a run that is no longer active is marked notified without a message: a late signal
 * must never revive or advance work that no longer exists. A wake-up the session did not acknowledge stays
 * pending and is submitted again after a growing pause, so a rejected prompt (Pi refuses one during
 * compaction) delays the wake-up instead of losing it; a repeat can duplicate a message, never work.
 */
async function deliverPending(deps: SweepDependencies, target: CollectionNotificationTarget, report: SweepReport, clock: () => number): Promise<boolean> {
	const store = deps.store;
	const active = () => deps.active?.() ?? true;
	// The owner was replaced while this sweep ran: the wake-up stays pending for the session that owns it.
	if (!active()) return false;
	const attemptKey = target.attemptKey;
	if (deliveriesInFlight.has(attemptKey)) return false;
	const retry = deliveryRetry.get(attemptKey);
	if (retry && clock() < retry.notBefore) return false;
	let attempt: RuntimeAttempt;
	try { attempt = store.runtimeAttempt(attemptKey); } catch { return false; }
	if (attempt.supersededAt) {
		store.markCollectionNotified(attemptKey);
		report.skipped.push({ attemptKey, reason: "superseded-before-delivery" });
		return false;
	}
	let runStatus: string;
	try { runStatus = store.getRun(target.runId).status; } catch { return false; }
	if (runStatus !== "active") {
		store.markCollectionNotified(attemptKey);
		report.skipped.push({ attemptKey, reason: `run-${runStatus}-before-delivery` });
		return false;
	}
	const operation = store.getOperation(target.operationId);
	let message: string;
	if (attempt.candidate) {
		message = captureMessage(target.runId, target.operationId, attempt, deps.brief(target.runId, target.operationId, attempt));
	} else if (attempt.outcome) {
		message = failureMessage(target.runId, target.operationId, operation.node, attemptKey, attempt.outcome.kind === "failed" ? attempt.outcome.error : `worker ${attempt.processState} with no candidate`, CAPTURE_RECOVERY);
	} else {
		// Not settled: collection gave up and the attempt is still capturable by hand.
		message = failureMessage(target.runId, target.operationId, operation.node, attemptKey, store.collectionState(attemptKey).failure ?? "automatic collection failed", GAVE_UP_RECOVERY);
	}
	deliveriesInFlight.add(attemptKey);
	let accepted = false;
	try {
		accepted = await deps.deliver(message);
	} catch {
		accepted = false;
	} finally {
		deliveriesInFlight.delete(attemptKey);
	}
	if (!accepted) {
		const pauseMs = Math.min(WAKE_RETRY_CEILING_MS, retry ? retry.pauseMs * 2 : WAKE_RETRY_FLOOR_MS);
		deliveryRetry.set(attemptKey, { notBefore: clock() + pauseMs, pauseMs });
		report.skipped.push({ attemptKey, reason: "delivery-not-acknowledged" });
		return false;
	}
	deliveryRetry.delete(attemptKey);
	// Recorded only after the session acknowledged the message, so a crash or a rejection leaves it pending.
	// An owner replaced during the wait still gets its record: the message did reach the session it was for.
	store.markCollectionNotified(attemptKey);
	report.delivered.push(attemptKey);
	return true;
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
