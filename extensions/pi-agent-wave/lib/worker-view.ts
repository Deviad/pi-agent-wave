import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { SQLOutputValue } from 'node:sqlite';
import { readProcessTable, workerLiveness } from './liveness.ts';
import { turnEndFor } from './turn-end.ts';
import { rejectedBlocker, workerLifecycle } from './worker-lifecycle.ts';

interface Viewer { workspace: string; db: string; key: string; role: string }
type Command = (...args: string[]) => Promise<string>;

export function viewerLabel(view: Viewer): string {
	const id = createHash('sha256').update(JSON.stringify([view.db, view.key])).digest('hex').slice(0, 16);
	return `Wave ${view.role} ${id}`;
}

export function terminalText(text: string): string {
	return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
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

export async function ensureViewer(view: Viewer, run: Command): Promise<boolean> {
	let created: string | undefined;
	try {
		const label = viewerLabel(view);
		const { tabs } = JSON.parse(await run('tab', 'list', '--workspace', view.workspace)).result;
		if (!Array.isArray(tabs)) return false;
		if (tabs.some(tab => tab.label === label)) return true;
		const script = fileURLToPath(new URL('../scripts/worker-view.ts', import.meta.url));
		const { tab, root_pane } = JSON.parse(await run('tab', 'create', '--workspace', view.workspace,
			'--no-focus', '--cwd', '/', '--label', label, '--env', `WAVE_VIEW_NODE=${process.execPath}`,
			'--env', `WAVE_VIEW_SCRIPT=${script}`, '--env', `WAVE_VIEW_DB=${view.db}`, '--env', `WAVE_VIEW_KEY=${view.key}`)).result;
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
const opening = new Map<string, Promise<boolean>>();
export function openWorkerViewer(db: string, key: string, role: string): Promise<boolean> {
	const { HERDR_ENV, HERDR_WORKSPACE_ID: workspace, HERDR_BIN_PATH: bin, HERDR_TAB_ID } = process.env;
	if (HERDR_ENV !== '1' || !workspace || !HERDR_TAB_ID || !bin || !isAbsolute(bin)) return Promise.resolve(false);
	const view = { workspace, db, key, role };
	const id = workspace + ':' + viewerLabel(view);
	const pending = opening.get(id);
	if (pending) return pending;
	const result = ensureViewer(view, async (...args) => (await launch(bin, args, { timeout: 2500 })).stdout);
	opening.set(id, result);
	return result.finally(() => opening.delete(id));
}
