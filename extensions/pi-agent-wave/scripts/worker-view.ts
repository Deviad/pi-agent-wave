import { draftLines } from '../lib/vm-draft.ts';
import { failureDiagnostic } from '../lib/failure-diagnostic.ts';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { readProgress, renderProgress } from '../lib/vm-progress.ts';
import { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { liveViewFor, refreshLiveView } from '../lib/live-stream.ts';
import { terminalText, viewerExitDecision, viewerSidebar, viewerState, viewerTimingsFromEnv } from '../lib/worker-view.ts';

async function display(path: string, key: string): Promise<void> {
	const db = new DatabaseSync(path, { readOnly: true });
	let top: number | undefined, tail = 0, lastCall = 0;
	let previous: string[] = [];
	let dismissRequested = false;
	let phaseKey = '';
	let phaseStartedAt = Date.now();
	const timings = viewerTimingsFromEnv();
	const sidebar = viewerSidebar();
	const input = (data: Buffer) => {
		const key = data.toString();
		if (key === 'g') top = 0;
		if (key === 'G' || key === '\x1b[F') top = undefined;
		if (key === '\x1b[A' || key === 'k') top = Math.max(0, (top ?? tail) - 1);
		if (key === '\x1b[B' || key === 'j') top = Math.min(tail, (top ?? tail) + 1);
		if (key === '\x03' || key === '\r' || key === '\n' || key === 'q') dismissRequested = true;
	};
	try {
		if (process.stdin.isTTY) process.stdin.setRawMode(true);
		process.stdin.on('data', input);
		process.stdin.resume();
		db.exec('PRAGMA busy_timeout=2000');
		const query = db.prepare(`SELECT a.name, a.role, a.selected_model, a.current_task, a.run_directory,
			a.acpx_cancel_script, a.agentfs_session_id, a.last_activity_at, r.started_at, r.superseded_at,
			json_extract(r.outcome_json,'$.kind') AS kind, json_extract(r.outcome_json,'$.exitCode') AS exit_code,
			r.run_id, r.operation_id, r.candidate_id, r.collection_failed_at, r.collection_notified_at,
			json_extract(r.outcome_json,'$.error') AS failure, s.status AS run_status, o.status AS operation_status,
			d.decision, p.state AS advice, b.id AS blocker_id, b.slice_id AS blocker_slice
			FROM runtime_attempts r JOIN agents a ON r.agent_id=a.id AND r.attempt_key=a.acpx_attempt_key
			JOIN state s ON s.run_id=r.run_id JOIN operations o ON o.id=r.operation_id AND o.run_id=r.run_id
			LEFT JOIN runtime_decisions d ON d.attempt_key=r.attempt_key
			LEFT JOIN parked_advice p ON p.attempt_key=r.attempt_key
			LEFT JOIN operations b ON b.run_id=s.run_id AND b.node=s.current_node AND b.round=s.round
				AND b.fix_iteration=s.fix_iteration AND b.status IN ('failed','blocked') AND b.classifier_reason='candidate-rejected'
			WHERE r.attempt_key=? AND a.transport='headless' ORDER BY b.created_at,b.id LIMIT 1`);
		for (;;) {
			const row = query.get(key);
			if (!row) return; // Pruned; no longer anything to follow.
			const now = Date.now();
			const diagnosis = row.kind === 'failed' ? failureDiagnostic(path, {
				runId: String(row.run_id), operationId: String(row.operation_id), attemptKey: key,
			}, String(row.failure)) : undefined;
			const state = viewerState(row, diagnosis && `${diagnosis} | attempt=${key}`);
			const currentPhase = `${state.label}|${state.viewer}`;
			if (currentPhase !== phaseKey) { phaseKey = currentPhase; phaseStartedAt = now; }
			const decision = viewerExitDecision({ label: state.label, viewer: state.viewer }, { elapsedInPhaseMs: now - phaseStartedAt, ...timings });
			if (dismissRequested || decision.action === 'exit') return;
			if (state.timer && typeof row.run_directory === 'string') await refreshLiveView(key, row.run_directory, 30);
			const live = liveViewFor(key);
			const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(String(row.started_at))) / 1000));
			const header = `${state.label}${state.timer ? ` · ${seconds}s` : ''} · ${row.role} · ${row.selected_model}\n${state.detail}`;
			const progress = state.timer && typeof row.run_directory === 'string'
				? readProgress(row.run_directory, String(row.name), key) : undefined;
			const width = process.stdout.columns || 100;
			const height = Math.max(1, (process.stdout.rows || 30) - 9);
			if (progress && progress.calls !== lastCall) { top = undefined; lastCall = progress.calls; }
			const draft = !state.timer || typeof row.run_directory !== 'string' ? previous : draftLines(String(row.run_directory), String(row.name), key, progress, width);
			previous = draft;
			tail = Math.max(0, draft.length - 1 - height);
			const start = 1 + Math.min(top ?? tail, tail);
			const activity = [progress && renderProgress(progress), draft.length
				? [draft[0], state.viewer === 'dismiss' ? 'Draft incomplete' : `↑/↓ scroll · g start · G tail${top === undefined ? '' : ' (paused)'}`, ...draft.slice(start, start + height)].join('\n')
				: live?.lines.length ? live.lines.join('\n') : live?.note].filter(Boolean).join('\n');
			const task = truncateToWidth(terminalText(String(row.current_task)).replaceAll('\n', ' '), width);
			const countdown = decision.reason === 'dismiss-grace'
				? `\nClosing in ${Math.ceil((timings.dismissGraceMs - (now - phaseStartedAt)) / 1000)}s · press Enter or q to close now` : '';
			process.stdout.write('\x1b[2J\x1b[H' + terminalText(`${header}\n${stripVTControlCharacters(task)}\n\n${activity}\n`) + countdown);
			await sidebar(state);
			await sleep(Math.min(decision.delayMs, 250));
		}
	} finally {
		process.stdin.off('data', input);
		if (process.stdin.isTTY) process.stdin.setRawMode(false);
		process.stdin.pause();
		db.close();
		await sidebar();
	}
}

const { WAVE_VIEW_DB, WAVE_VIEW_KEY } = process.env;
if (WAVE_VIEW_DB && WAVE_VIEW_KEY) {
	await display(WAVE_VIEW_DB, WAVE_VIEW_KEY).catch(() => {
		console.log('Viewer unavailable. Use /graph agents in the supervisor.');
	});
}
