import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, parseKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { automaticView } from './lib/adaptive/automatic-view.ts';
import { draftLines } from './lib/vm-draft.ts';
import { projectWorkerProgress, progressFactsFor } from './lib/worker-progress-projection.ts';
import { LIVE_VIEW_PENDING, liveViewFor, refreshLiveView, streamRunDirectory } from "./lib/live-stream.ts";
import { paneLines } from "./lib/pane-read.ts";
import { RuntimeContentStore } from "./lib/runtime-content.ts";
import type { RuntimeAttempt } from "./lib/runtime-results.ts";
import { turnEndFor } from "./lib/turn-end.ts";
import { runLiveness } from "./lib/liveness.ts";
import { lifecycleFor, workerLifecycle } from "./lib/worker-lifecycle.ts";
import type { GraphStore } from "./store.ts";

/**
 * The session-local numbered agent list: it opens when the first worker of this Pi session registers, appends
 * later registrations with stable numbers, and shows each attempt's details inside the TUI. Numbers are
 * presentation state that lives only as long as the session; nothing here dispatches, cancels, settles,
 * retries or decides work, and nothing depends on a Herdr target still existing.
 */

export const AGENT_LIST_WIDGET = "delegate-graph-agents";
const LIVE_OUTPUT_LINES = 12;
const ANSWER_LIMIT_BYTES = 4 * 1024;
const TASK_LIMIT = 240;

export interface AgentListEntry {
	readonly number: number;
	readonly attemptKey: string;
	readonly runId: string;
	readonly operationId: string;
}

export interface AgentListRow {
	readonly number: number;
	readonly agentName: string;
	readonly node: string;
	readonly state: string;
	readonly model: string;
	readonly activity: string;
	readonly compact?: string;
	readonly progressLabel?: string;
	readonly automatic?: string;
	readonly running: boolean;
	readonly visible: boolean;
	readonly refresh: boolean;
}

export interface AgentDetail {
	readonly number: number;
	readonly agentName: string;
	readonly runId: string;
	readonly runStatus: string;
	readonly operationId: string;
	readonly node: string;
	readonly role: string;
	readonly transport: string;
	readonly model: string;
	readonly processState: string;
	readonly lifecycleDetail: string;
	readonly acceptance: string;
	readonly task: string;
	readonly automatic?: string;
	/** Rendered recent lines of the retained worker stream; empty when no stream exists or nothing renderable arrived. */
	readonly liveOutput: readonly string[];
	readonly liveOutputNote: string | null;
	readonly transcriptWidth?: number;
	/** The retained answer after settlement, bounded; null when none is retained. */
	readonly answer: string | null;
	readonly answerNote: string | null;
}

export interface CancelRunReport {
	readonly runId: string;
	readonly cancelled: readonly string[];
	readonly failed: readonly { agentName: string; error: string }[];
	readonly status: string;
}

/** The one mutation the views may trigger, supplied by the entry point so this module never executes anything itself. */
export interface AgentListActions {
	cancelRun(runId: string): Promise<CancelRunReport>;
}

export interface CancelConfirmation { readonly runId: string; readonly names: readonly string[] }

interface AgentListSession {
	readonly ctx: ExtensionContext;
	readonly store: GraphStore;
	readonly intervalMs: number;
	readonly actions: AgentListActions;
	timer: ReturnType<typeof setInterval> | null;
	unsubscribe: () => void;
	selected: number | null;
	pending: string;
	confirming: CancelConfirmation | null;
	cancelling: boolean;
	/** Settled rows are collapsed into one summary line unless the operator toggles them with s. */
	showSettled: boolean;
	/** The focused row while the operator walks the list with the arrows; null when the list is not focused. */
	cursor: CursorItem | null;
}

/** What the cursor can rest on: a worker's row, or the folded settled summary (Enter unfolds it). */
export type CursorItem = { readonly kind: "row"; readonly number: number } | { readonly kind: "summary" };

/** The items in display order the cursor may visit. */
export function visibleItems(rows: readonly AgentListRow[], showSettled: boolean): CursorItem[] {
	const items: CursorItem[] = rows.filter((row) => row.visible || showSettled).map((row) => ({ kind: "row", number: row.number }));
	if (!showSettled && rows.some((row) => !row.visible)) items.push({ kind: "summary" });
	return items;
}

function sameItem(a: CursorItem | null, b: CursorItem): boolean {
	return a !== null && a.kind === b.kind && (a.kind !== "row" || b.kind !== "row" || a.number === b.number);
}

const entries: AgentListEntry[] = [];
let session: AgentListSession | null = null;

/** Decodes a byte prefix without emitting a replacement character for a multi-byte sequence cut at the boundary. */
export function decodePrefix(bytes: Uint8Array): string {
	return new TextDecoder("utf-8").decode(bytes, { stream: true });
}

function shortModel(model: string | null): string {
	return model ? model.slice(model.lastIndexOf("/") + 1) : "?";
}

function truncate(text: string, limit: number): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length > limit ? `${single.slice(0, limit - 1)}…` : single;
}

/** Attempt-only callers cannot establish liveness from the absence of a result. */
export function processLabel(attempt: RuntimeAttempt, cancelScript?: string | null): string {
	return workerLifecycle({
		runStatus: "unknown", operationStatus: "unknown", blocker: "unknown", attempt, collection: null, advice: null,
		...(!attempt.outcome && turnEndFor(cancelScript).ended ? { liveness: { state: "awaiting-collect" } } : {}),
	}).label;
}

/** One liveness probe per run per draw, including when a detail view is open. */
function lifecycleSnapshot(store: GraphStore) {
	const runs = new Map<string, ReturnType<typeof runLiveness>>();
	const states = new Map<string, ReturnType<typeof lifecycleFor>>();
	return (attempt: RuntimeAttempt) => {
		const cached = states.get(attempt.attemptKey);
		if (cached) return cached;
		const live = runs.get(attempt.runId) ?? runLiveness(store, attempt.runId);
		runs.set(attempt.runId, live);
		let evidence = live.get(attempt.operationId);
		// The liveness probe checks existence only. A FIFO is not a published result.
		if (evidence?.state === "awaiting-collect" && !attempt.outcome) {
			const agent = store.agents(attempt.runId).find((row) => row.id === attempt.agentId);
			if (!turnEndFor(agent?.acpx_cancel_script).ended) evidence = undefined;
		}
		const state = lifecycleFor(store, attempt, evidence);
		states.set(attempt.attemptKey, state);
		return state;
	};
}

/**
 * The live view for one agent: its terminal when the transport has one, otherwise the stream its
 * supervisor publishes. Neither branch reads the attempt's capture file.
 */
function liveViewForAgent(agent: { herdr_pane_id?: string | null; acpx_cancel_script?: string | null } | undefined, attemptKey: string, limit: number): { lines: readonly string[]; note: string | null } {
	if (agent?.herdr_pane_id) {
		const rendered = paneLines(agent.herdr_pane_id, limit);
		if (rendered === null) return { lines: [], note: "(the worker's pane could not be read)" };
		return { lines: rendered, note: rendered.length ? null : "(the pane is empty; the worker has rendered nothing yet)" };
	}
	// Every registered worker carries a cancel script (the store refuses an incomplete provenance set), so a
	// worker with no pane always has a run directory that either publishes a stream or says why it does not.
	const cached = liveViewFor(attemptKey);
	// A view that has not been read yet is pending rather than empty: the refresh is asynchronous, and
	// reporting "nothing" for it would read as "the worker did nothing".
	return cached ?? { lines: [], note: LIVE_VIEW_PENDING };
}

/** Reads every running entry's live view into the cache. Asynchronous and bounded, so it never blocks a redraw. */
export async function refreshAgentListLiveViews(store: GraphStore): Promise<void> {
	for (const entry of entries) {
		try {
			const attempt = store.runtimeAttempt(entry.attemptKey);
			if (attempt.processState !== "running") continue;
			const agent = attempt.agentId ? store.agents(entry.runId).find((row) => row.id === attempt.agentId) : undefined;
			if (agent?.herdr_pane_id) continue;
			await refreshLiveView(entry.attemptKey, streamRunDirectory(agent?.acpx_cancel_script), LIVE_OUTPUT_LINES);
		} catch { /* a view that cannot be read keeps the last one it had */ }
	}
}

/** Reads the running workers' live views and repaints. The read only ever adds to what is already shown. */
function refreshThenDraw(store: GraphStore): void {
	void refreshAgentListLiveViews(store).then(() => { if (session) draw(); }).catch(() => {});
}

/** Everything the detail view shows for one attempt, read from the worker's pane or published stream, and retained content. */
export function attemptDetail(store: GraphStore, entry: AgentListEntry, snapshot = lifecycleSnapshot(store)): AgentDetail {
	const attempt = store.runtimeAttempt(entry.attemptKey);
	const lifecycle = snapshot(attempt);
	const operation = store.getOperation(entry.operationId);
	const state = store.getState(entry.runId);
	const agent = attempt.agentId ? store.agents(entry.runId).find((row) => row.id === attempt.agentId) : undefined;
	const live = liveViewForAgent(agent, entry.attemptKey, LIVE_OUTPUT_LINES);
	const now = Date.now();
	let independentReview = false;
	try { independentReview = store.review(entry.runId) !== undefined; } catch { /* review identity unreadable */ }
	// Historical agents without a private VM directory have only the legacy live stream.
	const view = lifecycle.timer && agent?.transport === 'headless' && agent.run_directory
		? projectWorkerProgress(progressFactsFor(agent, attempt, independentReview, { supervisorSessionId: store.getRun(entry.runId).supervisor_session_id }), now) : undefined;
	const milestone = view?.progress ?? null;
	const automatic = automaticView(store.automaticView?.(entry.runId, entry.operationId), view?.progress);
	const width = Math.max(1, (process.stdout.columns || 80) - 2);
	const draft = milestone && agent?.run_directory ? draftLines(agent.run_directory, agent.name, entry.attemptKey, milestone, width) : [];
	const liveOutput = draft.length ? [milestone?.phase === 'failed' ? draft[0] : `LIVE · ${draft[0]}`, ...draft.slice(1).slice(-LIVE_OUTPUT_LINES)] : live.lines;
	const liveOutputNote = view?.detail ?? live.note;
	let answer: string | null = null;
	let answerNote: string | null = null;
	const retained = attempt.candidate?.answer ?? null;
	if (retained && retained.bytes > 0) {
		const content = new RuntimeContentStore(store.dbPath);
		// A prefix, never the whole answer: a long answer must not take the rest of the detail view down with it.
		answer = decodePrefix(content.readSlice(retained, 0, ANSWER_LIMIT_BYTES));
		if (retained.bytes > ANSWER_LIMIT_BYTES) answerNote = `(showing the first ${ANSWER_LIMIT_BYTES} of ${retained.bytes} bytes)`;
	} else if (lifecycle.timer) {
		answerNote = "(no answer yet: the worker is still running)";
	} else {
		answerNote = "(no retained answer for this attempt)";
	}
	return {
		number: entry.number,
		agentName: agent?.name ?? entry.operationId,
		runId: entry.runId,
		runStatus: state.status,
		operationId: entry.operationId,
		node: operation.node,
		role: agent?.role ?? operation.node,
		transport: agent?.transport ?? "?",
		model: agent?.selected_model ?? "?",
		processState: lifecycle.label,
		lifecycleDetail: lifecycle.detail,
		acceptance: attempt.acceptance,
		task: automatic ? '' : truncate(operation.task, TASK_LIMIT),
		...(automatic ? { automatic } : {}),
		liveOutput,
		liveOutputNote,
		...(draft.length ? { transcriptWidth: width } : {}),
		answer,
		answerNote,
	};
}

/** One list row per entry; a missing attempt is shown as such rather than dropped, so numbers stay stable. */
export function listRows(store: GraphStore): AgentListRow[] {
	const snapshot = lifecycleSnapshot(store);
	const now = Date.now();
	return entries.map((entry) => {
		try {
			const attempt = store.runtimeAttempt(entry.attemptKey);
			const agent = attempt.agentId ? store.agents(entry.runId).find((row) => row.id === attempt.agentId) : undefined;
			const lifecycle = snapshot(attempt);
			let activity = lifecycle.detail;
			const facts = store.automaticView?.(entry.runId, entry.operationId);
			let progressLabel: string | undefined;
			let sample;
			if (lifecycle.timer) {
				const live = liveViewForAgent(agent, entry.attemptKey, 1);
				let independentReview = false;
				try { independentReview = store.review(entry.runId) !== undefined; } catch { /* review identity unreadable */ }
				const view = agent?.transport === 'headless' && agent.run_directory
					? projectWorkerProgress(progressFactsFor(agent, attempt, independentReview, { supervisorSessionId: store.getRun(entry.runId).supervisor_session_id }), now) : undefined;
				sample = view?.progress;
				progressLabel = view?.compact;
				const progress = view?.summary ?? (facts ? 'no progress reported' : live.lines.at(-1) ?? live.note ?? "(no output yet)");
				activity = `${activity} | ${progress}`;
			}
			return {
				automatic: automaticView(facts, sample),
				number: entry.number, agentName: agent?.name ?? entry.operationId, node: store.getOperation(entry.operationId).node,
				state: lifecycle.label, model: shortModel(agent?.selected_model ?? null), activity, compact: lifecycle.compact, progressLabel,
				running: lifecycle.timer, visible: lifecycle.visible, refresh: lifecycle.refresh,
			};
		} catch (error) {
			return { number: entry.number, agentName: entry.operationId, node: "?", state: `unavailable (${error instanceof Error ? error.message : String(error)})`, model: "?", activity: "", running: false, visible: true, refresh: false };
		}
	});
}

export const LIST_KEYS = "keys: Enter opens the running worker or focuses the list, up/down move, number then Enter opens by number, s shows or hides settled, r refresh, q close, Esc cancels the run's workers";
export const FOCUSED_KEYS = "focused: up/down move, Enter opens, q unfocuses, Esc cancels the run's workers";

/** The one line settled workers fold into; their numbers stay valid and still open details. */
export function renderSettledSummary(rows: readonly AgentListRow[]): string | null {
	const settled = rows.filter((row) => !row.visible);
	return settled.length ? `settled (${settled.length}): ${settled.map((row) => row.number).join(", ")} | s shows them` : null;
}
export const DETAIL_KEYS = "keys: q back to list, r refresh, Esc cancels the run's workers";

/** The confirmation the operator must answer before anything is cancelled; it names every worker it would stop. */
export function renderCancelConfirmation(confirmation: CancelConfirmation, cancelling = false): string[] {
	const workers = `${confirmation.names.length} running worker${confirmation.names.length === 1 ? "" : "s"}: ${confirmation.names.join(", ")}`;
	return [cancelling ? `cancelling run ${confirmation.runId}: ${workers} | please wait` : `cancel run ${confirmation.runId}? ${workers} | Enter confirms, q or Esc aborts`];
}

/** A key repeat (kitty protocol event type 2) of a key that acts once must not act again; arrows may repeat. */
export function isKeyRepeat(data: string): boolean {
	return /;\d+:2[u~]$/.test(data);
}

/** The running workers of a run, as the operator would name them; empty when nothing is running. */
export function runningWorkerNames(store: GraphStore, runId: string): string[] {
	const agents = store.agents(runId);
	return store.operations(runId, true).filter((operation) => operation.status === "running").map((operation) => agents.find((agent) => agent.id === operation.agent_id)?.name ?? operation.id);
}

export function renderAgentList(rows: readonly AgentListRow[], pending: string, confirmation: CancelConfirmation | null = null, showSettled = false, cursor: CursorItem | null = null, cancelling = false, width = process.stdout.columns || 80): string[] {
	const lines = [`agents (${rows.length}) | ${cursor ? FOCUSED_KEYS : LIST_KEYS}`];
	const mark = (item: CursorItem) => (cursor ? (sameItem(cursor, item) ? "\u203a " : "  ") : "");
	for (const row of rows) if (row.visible || showSettled) {
		const prefix = `${mark({ kind: 'row', number: row.number })}${row.number}. `;
		const identity = `${row.agentName} | ${row.node} | ${row.state} | ${row.model}`;
		const priority = row.compact ?? row.progressLabel;
		const text = `${prefix}${priority ? `${priority} | ` : ''}${identity} | ${row.activity}`;
		lines.push(priority || row.automatic ? truncateToWidth(text, width) : text);
		if (row.automatic) lines.push(...wrapTextWithAnsi(row.automatic, width));
	}
	if (!showSettled) { const summary = renderSettledSummary(rows); if (summary) lines.push(`${mark({ kind: "summary" })}${summary}`); }
	if (pending) lines.push(`selecting: ${pending}_ (Enter opens, Esc clears)`);
	if (confirmation) lines.push(...renderCancelConfirmation(confirmation, cancelling));
	return lines;
}

export function renderAgentDetail(detail: AgentDetail, confirmation: CancelConfirmation | null = null, cancelling = false, width = process.stdout.columns || 80): string[] {
	const lines = [
		`agent ${detail.number}: ${detail.agentName} | ${DETAIL_KEYS}`,
		`run ${detail.runId} (${detail.runStatus}) | operation ${detail.operationId}`,
		`node ${detail.node} | role ${detail.role} | transport ${detail.transport} | model ${detail.model}`,
		`process ${detail.processState} | acceptance ${detail.acceptance}`,
		...(detail.lifecycleDetail.includes('\n') ? wrapTextWithAnsi(detail.lifecycleDetail, width) : [detail.lifecycleDetail]),
		...(detail.automatic ? wrapTextWithAnsi(detail.automatic, width) : [`task: ${detail.task}`]),
		"live output:",
	];
	const append = (line: string) => {
		const parts = detail.transcriptWidth ? wrapTextWithAnsi(line, detail.transcriptWidth) : [line];
		for (const part of parts) lines.push(`  ${part}`);
	};
	if (detail.liveOutputNote) append(detail.liveOutputNote);
	for (const line of detail.liveOutput) append(line);
	lines.push("retained answer:");
	if (detail.answer !== null) for (const line of detail.answer.split("\n")) lines.push(`  ${line}`);
	if (detail.answerNote) lines.push(`  ${detail.answerNote}`);
	if (confirmation) lines.push(...renderCancelConfirmation(confirmation, cancelling));
	return lines;
}

/** Settlement and advice events also repaint an open widget after polling stops. */
export function refreshAgentList(): void {
	draw();
}

function draw(): void {
	const current = session;
	if (!current) return;
	let content: string[];
	let refresh: boolean;
	const entry = entries.find((item) => item.number === current.selected);
	if (entry) {
		const snapshot = lifecycleSnapshot(current.store);
		try { content = renderAgentDetail(attemptDetail(current.store, entry, snapshot), current.confirming, current.cancelling); }
		catch (error) { content = [`agent ${entry.number}: details unavailable (${error instanceof Error ? error.message : String(error)}) | ${DETAIL_KEYS}`, ...(current.confirming ? renderCancelConfirmation(current.confirming, current.cancelling) : [])]; }
		refresh = entries.some((item) => {
			try { return snapshot(current.store.runtimeAttempt(item.attemptKey)).refresh; } catch { return false; }
		});
	} else {
		current.selected = null;
		const rows = listRows(current.store);
		refresh = rows.some((row) => row.refresh);
		// The cursor follows the worker, not the position: a row that folded away moves the cursor to the summary.
		if (current.cursor) {
			const items = visibleItems(rows, current.showSettled);
			if (!items.some((item) => sameItem(current.cursor, item))) current.cursor = items.find((item) => item.kind === "summary") ?? items[0] ?? null;
		}
		content = renderAgentList(rows, current.pending, current.confirming, current.showSettled, current.cursor, current.cancelling);
	}
	current.ctx.ui.setWidget(AGENT_LIST_WIDGET, content);
	if (refresh) ensureTimer();
	else if (current.timer) { clearInterval(current.timer); current.timer = null; }
}

function ensureTimer(): void {
	const current = session;
	if (!current || current.timer) return;
	// Each tick reads the running workers' live views before redrawing, so the renderers stay synchronous
	// and the terminal cannot be blocked by a worker, a socket or a `herdr` process.
	const tick = async (): Promise<void> => {
		const active = session;
		if (!active) return;
		await refreshAgentListLiveViews(active.store);
		if (session === active) draw();
	};
	const timer = setInterval(() => { void tick(); }, current.intervalMs);
	timer.unref?.();
	current.timer = timer;
}

/** Closes the view: widget, input subscription and timer go away; the entries and their numbers stay for reopening. */
export function closeAgentList(reason: string): void {
	const current = session;
	if (!current) return;
	session = null;
	if (current.timer) clearInterval(current.timer);
	current.unsubscribe();
	current.ctx.ui.setWidget(AGENT_LIST_WIDGET, undefined);
	current.ctx.ui.notify(`agent list closed (${reason})`, "info");
}

function handleInput(data: string): { consume: true } | undefined {
	const current = session;
	if (!current) return undefined;
	// The list opens unprompted, so it must never steal keys from a message the operator is composing: keys
	// reach the list only while the editor is empty (2026-09-13 terminal proof: digits, r and q vanished from a
	// typed /graph command).
	if (current.ctx.ui.getEditorText?.()) return undefined;
	// Under the kitty keyboard protocol a terminal may report the release of a key as well as its press, and the
	// release still matches the key (2026-09-13: one Escape press showed the cancel prompt and its release
	// aborted it). Releases are never actions here.
	if (isKeyRelease(data)) return undefined;
	if (isKeyRepeat(data) && !matchesKey(data, "up") && !matchesKey(data, "down")) return { consume: true };
	// A cancellation in flight cannot be aborted or confirmed twice; keys are answered, not acted on, until it reports.
	if (current.cancelling && (matchesKey(data, "escape") || matchesKey(data, "enter") || parseKey(data) === "q")) {
		current.ctx.ui.notify(`cancellation of run ${current.confirming?.runId ?? "?"} is in progress; wait for its report`, "info");
		return { consume: true };
	}
	// Keys are matched through pi-tui so the CSI-u encodings Pi enables (Escape as an escape sequence, not a
	// bare byte) are recognised the same as their legacy forms (2026-09-13 terminal proof: a bare-byte compare
	// let Escape fall through to the editor).
	const key = parseKey(data) ?? data;
	if (/^[0-9]$/.test(key)) {
		if (current.selected !== null) return undefined;
		current.pending += key;
		draw();
		return { consume: true };
	}
	if (matchesKey(data, "enter")) {
		if (current.confirming) { confirmCancellation(current); return { consume: true }; }
		if (current.pending) {
			const number = Number(current.pending);
			current.pending = "";
			if (entries.some((entry) => entry.number === number)) current.selected = number;
			else current.ctx.ui.notify(`no agent ${number} in the list`, "warning");
			draw();
			return { consume: true };
		}
		if (current.selected !== null) return { consume: true };
		// Preserve the sole-running-worker shortcut; pending rows remain selectable without a clock.
		if (current.cursor) {
			if (current.cursor.kind === "row") current.selected = current.cursor.number;
			else { current.showSettled = true; const first = listRows(current.store).find((row) => !row.visible); current.cursor = first ? { kind: "row", number: first.number } : null; }
			draw();
			return { consume: true };
		}
		const visible = listRows(current.store).filter((row) => row.visible);
		const running = visible.filter((row) => row.running);
		if (running.length === 1) current.selected = running[0]!.number;
		else if (visible.length === 1) current.selected = visible[0]!.number;
		else {
			if (!running.length) current.ctx.ui.notify("no running worker to open; type a settled worker's number to see its details", "info");
			if (visible.length) current.cursor = { kind: "row", number: (running[0] ?? visible[0])!.number };
		}
		draw();
		return { consume: true };
	}
	if (matchesKey(data, "up") || matchesKey(data, "down")) {
		if (!current.cursor || current.selected !== null) return undefined;
		const items = visibleItems(listRows(current.store), current.showSettled);
		const index = items.findIndex((item) => sameItem(current.cursor, item));
		const next = Math.min(items.length - 1, Math.max(0, (index < 0 ? 0 : index) + (matchesKey(data, "down") ? 1 : -1)));
		current.cursor = items[next] ?? null;
		draw();
		return { consume: true };
	}
	if (matchesKey(data, "escape")) {
		// Escape is the cancel key (operator decision 2026-09-13): it clears a pending number, aborts a pending
		// confirmation, or asks to cancel every running worker of the run in view. It never closes the view; q does.
		if (current.pending) { current.pending = ""; draw(); return { consume: true }; }
		if (current.confirming) { abortCancellation(current); return { consume: true }; }
		const runId = targetRunId(current);
		if (!runId) { current.ctx.ui.notify("no run in the list to cancel", "warning"); return { consume: true }; }
		const names = runningWorkerNames(current.store, runId);
		if (["terminal", "cancelled"].includes(current.store.getState(runId).status)) { current.ctx.ui.notify(`run ${runId} has no running workers to cancel`, "info"); return { consume: true }; }
		current.confirming = { runId, names };
		draw();
		return { consume: true };
	}
	if (key === "q") {
		if (current.pending) { current.pending = ""; draw(); return { consume: true }; }
		if (current.confirming) { abortCancellation(current); return { consume: true }; }
		if (current.selected !== null) { current.selected = null; draw(); return { consume: true }; }
		if (current.cursor) { current.cursor = null; draw(); return { consume: true }; }
		closeAgentList("closed by operator");
		return { consume: true };
	}
	if (key === "r") { draw(); return { consume: true }; }
	if (key === "s") { current.showSettled = !current.showSettled; draw(); return { consume: true }; }
	return undefined;
}

/** The run the operator is looking at: the selected worker's run, otherwise the most recently registered one. */
function targetRunId(current: AgentListSession): string | null {
	const entry = current.selected !== null ? entries.find((item) => item.number === current.selected) : entries.at(-1);
	return entry?.runId ?? null;
}

function abortCancellation(current: AgentListSession): void {
	const runId = current.confirming?.runId;
	current.confirming = null;
	draw();
	if (runId) current.ctx.ui.notify(`cancellation of run ${runId} aborted; nothing was cancelled`, "info");
}

/** Runs the confirmed cancellation through the injected action, reports the outcome, and redraws whatever remains. */
function confirmCancellation(current: AgentListSession): void {
	const confirmation = current.confirming;
	if (!confirmation || current.cancelling) return;
	current.cancelling = true;
	draw();
	current.actions.cancelRun(confirmation.runId).then((report) => {
		const failures = report.failed.length ? `; ${report.failed.length} could not be confirmed stopped: ${report.failed.map((item) => `${item.agentName} (${item.error})`).join("; ")}` : "";
		current.ctx.ui.notify(`run ${report.runId} ${report.status}: cancelled ${report.cancelled.length} worker${report.cancelled.length === 1 ? "" : "s"}${report.cancelled.length ? ` (${report.cancelled.join(", ")})` : ""}${failures}`, report.failed.length ? "warning" : "info");
	}).catch((error: unknown) => {
		current.ctx.ui.notify(`cancellation of run ${confirmation.runId} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
	}).finally(() => {
		if (session === current) { current.cancelling = false; current.confirming = null; draw(); }
	});
}

function open(store: GraphStore, ctx: ExtensionContext, intervalMs: number, actions: AgentListActions): void {
	if (session) return;
	const unsubscribe = ctx.ui.onTerminalInput(handleInput);
	session = { ctx, store, intervalMs, actions, timer: null, unsubscribe, selected: null, pending: "", confirming: null, cancelling: false, showSettled: false, cursor: null };
	draw();
}

function registerEntry({ attemptKey, runId, operationId }: Omit<AgentListEntry, "number">): void {
	if (!entries.some((entry) => entry.attemptKey === attemptKey)) {
		entries.push({ number: entries.length + 1, attemptKey, runId, operationId });
	}
}

/** Rebuild the session index without opening a widget or launching a viewer. */
export function restoreAgentList(store: GraphStore, runIds: readonly string[]): void {
	for (const runId of runIds) {
		for (const operation of store.operations(runId, true)) {
			const attempt = store.runtimeAttemptByOperation(operation.id);
			if (attempt) registerEntry(attempt);
		}
	}
}

/**
 * Called after a worker registered successfully in this session. Appends the attempt (once) with the next
 * number. Dedicated viewers leave a closed list on demand; fallback registration opens it.
 * Non-TUI contexts get nothing: no widget, no subscription, no timer.
 */
export function noteRegisteredAttempt(store: GraphStore, ctx: ExtensionContext, registration: { attemptKey: string; runId: string; operationId: string }, intervalMs: number, actions: AgentListActions, autoOpen = true): void {
	if (ctx.mode !== "tui") return;
	registerEntry(registration);
	if (session) { draw(); refreshThenDraw(store); return; }
	if (!autoOpen) return;
	open(store, ctx, intervalMs, actions);
	// Paint from what is known now, then enrich: waiting for the refresh would leave a newly registered
	// worker out of the list until the next interval, and the read is only ever an addition to the view.
	refreshThenDraw(store);
}

/** Explicit reopening of the overview for the attempts this session has seen; nothing to show is reported, not invented. */
export function reopenAgentList(store: GraphStore, ctx: ExtensionContext, intervalMs: number, actions: AgentListActions): boolean {
	if (ctx.mode !== "tui" || !entries.length) return false;
	if (session) { session.selected = null; session.pending = ""; session.confirming = null; draw(); refreshThenDraw(store); return true; }
	open(store, ctx, intervalMs, actions);
	refreshThenDraw(store);
	return true;
}

/** Read-only view of the session state, for tests and diagnostics. */
export function agentListState(): { entries: readonly AgentListEntry[]; open: boolean; selected: number | null; pending: string; timerActive: boolean; confirming: CancelConfirmation | null; showSettled: boolean; cursor: CursorItem | null } {
	return { entries: [...entries], open: session !== null, selected: session?.selected ?? null, pending: session?.pending ?? "", timerActive: session !== null && session.timer !== null, confirming: session?.confirming ?? null, showSettled: session?.showSettled ?? false, cursor: session?.cursor ?? null };
}

/** Test-only: forgets every entry and closes the view without notifying. */
export function resetAgentListForTests(): void {
	const current = session;
	session = null;
	if (current) { if (current.timer) clearInterval(current.timer); current.unsubscribe(); current.ctx.ui.setWidget(AGENT_LIST_WIDGET, undefined); }
	entries.length = 0;
}
