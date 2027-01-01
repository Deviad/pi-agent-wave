import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { SQLOutputValue } from 'node:sqlite';
import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { automaticView, type AutomaticFacts } from './adaptive/automatic-view.ts';
import type { VmProgress } from './vm-progress.ts';
import { readProcessTable, workerLiveness } from './liveness.ts';
import { turnEndFor } from './turn-end.ts';
import { rejectedBlocker, workerLifecycle } from './worker-lifecycle.ts';

export interface Viewer { workspace?: string; db: string; key: string; role: string }
type Command = (...args: string[]) => Promise<string>;

export function viewerLabel(view: Viewer): string {
	const id = createHash('sha256').update(JSON.stringify([view.db, view.key])).digest('hex').slice(0, 16);
	return `Wave ${view.role} ${id}`;
}

export function renderViewerFrame(rows: string[]): string {
	const body = rows.map((row) => `${row.replace(/[\r\n]+/g, '\n').replace(/\n/g, '\x1b[K\n')}\x1b[K`).join('\n');
	return `\x1b[H${body}\x1b[J`;
}

export function terminalText(text: string): string {
	return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

export function viewerPlan(facts: AutomaticFacts | undefined, progress: Pick<VmProgress, 'adaptive'> | undefined, width: number): string[] | undefined {
	const line = automaticView(facts, progress);
	return line ? wrapTextWithAnsi(line, Math.max(1, width)) : undefined;
}

export function viewerState(row: Record<string, SQLOutputValue>, diagnosis?: string) {
	const text = (value: SQLOutputValue) => typeof value === 'string' ? value : null;
	const liveness = row.kind || row.collection_failed_at || row.operation_status !== 'running' ? undefined : workerLiveness({
		acpx_cancel_script: text(row.acpx_cancel_script), agentfs_session_id: text(row.agentfs_session_id),
		last_activity_at: text(row.last_activity_at) ?? '',
	}, readProcessTable, Date.now());
	return workerLifecycle({
		runStatus: text(row.run_status) ?? 'unknown', operationStatus: text(row.operation_status) ?? 'unknown',
		liveness: liveness?.state === 'awaiting-collect' && !turnEndFor(text(row.acpx_cancel_script)).ended ? undefined : liveness,
		attempt: {
			outcome: row.kind ? { kind: String(row.kind), exitCode: typeof row.exit_code === 'number' ? row.exit_code : null } : null,
			candidateId: text(row.candidate_id), supersededAt: text(row.superseded_at),
			decision: row.decision ? { decision: String(row.decision) } : null,
		},
		diagnosis, collection: { failedAt: text(row.collection_failed_at), notifiedAt: text(row.collection_notified_at) },
		advice: row.advice ? { state: String(row.advice) } : null,
		blocker: row.blocker_id ? rejectedBlocker(String(row.blocker_id), text(row.blocker_slice)) : 'unknown',
	});
}

export async function ensureViewer(view: Viewer & { workspace: string }, run: Command): Promise<boolean> {
	let created: string | undefined;
	try {
		const label = viewerLabel(view);
		const { tabs } = JSON.parse(await run('tab', 'list', '--workspace', view.workspace)).result;
		if (!Array.isArray(tabs)) return false;
		if (tabs.some(tab => tab.label === label)) return true;
		const script = fileURLToPath(new URL('../scripts/worker-view.ts', import.meta.url));
		const role = view.role.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 18) || 'worker';
		const agent = `wave-${role}-${label.slice(-8)}`;
		const { tab, root_pane } = JSON.parse(await run('tab', 'create', '--workspace', view.workspace,
			'--no-focus', '--cwd', '/', '--label', label, '--env', `WAVE_VIEW_NODE=${process.execPath}`,
			'--env', `WAVE_VIEW_SCRIPT=${script}`, '--env', `WAVE_VIEW_DB=${view.db}`, '--env', `WAVE_VIEW_KEY=${view.key}`,
			'--env', `WAVE_VIEW_AGENT=${agent}`)).result;
		if (typeof tab?.tab_id !== 'string' || !tab.tab_id) return false;
		created = tab.tab_id;
		if (typeof root_pane?.pane_id !== 'string' || !root_pane.pane_id) throw new Error('missing viewer pane');
		// Replacing the fresh shell lets exit close just this pane, never a reused or split tab.
		await run('pane', 'run', root_pane.pane_id, 'exec "$WAVE_VIEW_NODE" --experimental-strip-types "$WAVE_VIEW_SCRIPT"');
		return true;
	} catch {
		if (created) await run('tab', 'close', created).catch(() => undefined);
		return false;
	}
}

const launch = promisify(execFile);

/** Only the standalone viewer may report its own pane, never the supervisor or VM worker. */
export function viewerSidebar() {
	const { HERDR_ENV, HERDR_PANE_ID: pane, HERDR_BIN_PATH: bin, WAVE_VIEW_AGENT: agent } = process.env;
	let previous: 'working' | 'blocked' | 'unknown' | undefined;
	return async (state?: ReturnType<typeof viewerState>) => {
		if (HERDR_ENV !== '1' || !pane || !bin || !isAbsolute(bin) || !agent) return;
		const status = !state ? undefined : state.timer ? 'working' : state.viewer === 'dismiss' ? 'blocked' : 'unknown';
		if (status === previous) return;
		previous = status;
		const identity = [pane, '--source', 'pi-agent-wave-viewer', '--agent', agent];
		const args = status ? ['report-agent', ...identity, '--state', status] : ['release-agent', ...identity];
		try { await launch(bin, ['pane', ...args], { timeout: 750 }); }
		catch { /* The tab remains useful on Herdr versions without lifecycle reporting. */ }
	};
}

const opening = new Map<string, Promise<boolean>>();
export function openWorkerViewer(db: string, key: string, role: string): Promise<boolean> {
	const { HERDR_ENV, HERDR_WORKSPACE_ID: workspace, HERDR_BIN_PATH: bin, HERDR_TAB_ID } = process.env;
	if (HERDR_ENV !== '1' || !workspace || !HERDR_TAB_ID || !bin || !isAbsolute(bin)) return Promise.resolve(false);
	const view: Viewer & { workspace: string } = { workspace, db, key, role };
	const id = workspace + ':' + viewerLabel(view);
	const pending = opening.get(id);
	if (pending) return pending;
	const result = ensureViewer(view, async (...args) => (await launch(bin, args, { timeout: 2500 })).stdout);
	opening.set(id, result);
	return result.finally(() => opening.delete(id));
}

/** Exact Herdr viewer labels for the headless attempts in `agents`, mapped to the owning agent name. */
export function expectedHeadlessViewerLabels(
	dbPath: string,
	agents: readonly { name: string; transport?: string | null; role?: string | null; acpx_attempt_key?: string | null }[],
): Map<string, string> {
	const labels = new Map<string, string>();
	if (!dbPath) return labels;
	for (const agent of agents) {
		if (agent.transport !== 'headless') continue;
		if (typeof agent.role !== 'string' || !agent.role) continue;
		if (typeof agent.acpx_attempt_key !== 'string' || !agent.acpx_attempt_key) continue;
		labels.set(viewerLabel({ db: dbPath, key: agent.acpx_attempt_key, role: agent.role }), agent.name);
	}
	return labels;
}

export type ViewerExitDecision =
	| { readonly action: 'exit'; readonly reason: string }
	| { readonly action: 'wait'; readonly delayMs: number; readonly reason: string };

export interface ViewerExitTiming {
	readonly elapsedInPhaseMs: number;
	readonly pollMs?: number;
	readonly dismissGraceMs?: number;
	readonly staleGraceMs?: number;
}

const DEFAULT_DISMISS_GRACE_MS = 120_000;
const DEFAULT_STALE_GRACE_MS = 600_000;

function nonNegativeMs(value: number | undefined, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function viewerExitDecision(
	state: { label: string; viewer: 'refresh' | 'dismiss' | 'close' },
	timing: ViewerExitTiming,
): ViewerExitDecision {
	const pollMs = Math.max(1, nonNegativeMs(timing.pollMs, 1000));
	const elapsed = Math.max(0, timing.elapsedInPhaseMs);
	if (state.viewer === 'close' || state.label === 'Cancelled') {
		return { action: 'exit', reason: 'terminal-close-state' };
	}
	if (state.viewer === 'dismiss') {
		const grace = nonNegativeMs(timing.dismissGraceMs, DEFAULT_DISMISS_GRACE_MS);
		const remaining = grace - elapsed;
		if (remaining <= 0) return { action: 'exit', reason: 'dismiss-grace-expired' };
		return { action: 'wait', delayMs: Math.min(pollMs, remaining), reason: 'dismiss-grace' };
	}
	if (state.viewer === 'refresh' && state.label !== 'Running') {
		const grace = nonNegativeMs(timing.staleGraceMs, DEFAULT_STALE_GRACE_MS);
		const remaining = grace - elapsed;
		if (remaining <= 0) return { action: 'exit', reason: 'stale-view-timeout' };
		return { action: 'wait', delayMs: Math.min(pollMs, remaining), reason: 'stale-refresh-wait' };
	}
	return { action: 'wait', delayMs: pollMs, reason: 'running' };
}

function envMs(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === '') return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function viewerTimingsFromEnv(): { pollMs: number; dismissGraceMs: number; staleGraceMs: number } {
	return {
		pollMs: Math.max(5, envMs('WAVE_VIEW_POLL_MS', 1000)),
		dismissGraceMs: envMs('WAVE_VIEW_DISMISS_GRACE_MS', DEFAULT_DISMISS_GRACE_MS),
		staleGraceMs: envMs('WAVE_VIEW_STALE_GRACE_MS', DEFAULT_STALE_GRACE_MS),
	};
}
