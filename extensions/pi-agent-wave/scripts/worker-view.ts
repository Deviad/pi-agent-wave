import { draftControls, draftHeading, draftViewport, readDraft, updateDraftView, type DraftView } from '../lib/vm-draft.ts';
import { presentFailure } from '../lib/proposal-diagnostic.ts';
import { truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { projectWorkerProgress } from '../lib/worker-progress-projection.ts';
import { readRetainedProgressSample } from '../lib/vm-progress.ts';
import { DatabaseSync } from 'node:sqlite';
import { GraphStore } from '../store.ts';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { liveViewFor, refreshLiveView } from '../lib/live-stream.ts';
import { renderViewerFrame, terminalText, viewerExitDecision, viewerPlan, viewerSidebar, viewerState, viewerTimingsFromEnv } from '../lib/worker-view.ts';

async function display(path: string, key: string): Promise<void> {
	const db = new DatabaseSync(path, { readOnly: true });
	let store: Pick<GraphStore, 'automaticView' | 'close'> | undefined;
	let view: DraftView | undefined;
	let layout: { width: number; height: number } | undefined;
	let dismissRequested = false;
	let phaseKey = '';
	let phaseStartedAt = Date.now();
	const timings = viewerTimingsFromEnv();
	const sidebar = viewerSidebar();
	const input = (data: Buffer) => {
		const key = data.toString();
		if (view && layout) view = draftViewport(view, layout.width, layout.height).navigate(key);
		if (key === '\x03' || key === '\r' || key === '\n' || key === 'q') dismissRequested = true;
	};
	try {
		if (process.stdin.isTTY) process.stdin.setRawMode(true);
		process.stdin.on('data', input);
		process.stdin.resume();
		db.exec('PRAGMA busy_timeout=2000');
		if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automatic_runs'").get()) {
			store = GraphStore.openForViewing(path);
		}
		const query = db.prepare(`SELECT a.name, a.role, a.selected_model, a.current_task, a.run_directory,
			a.acpx_cancel_script, a.agentfs_session_id, a.last_activity_at, r.started_at, r.superseded_at,
			json_extract(r.outcome_json,'$.kind') AS kind, json_extract(r.outcome_json,'$.exitCode') AS exit_code,
			r.run_id, r.operation_id, r.candidate_id, r.collection_failed_at, r.collection_notified_at, runs.supervisor_session_id,
			EXISTS(SELECT 1 FROM graphs g WHERE g.run_id=r.run_id AND json_extract(g.definition_json,'$.review') IS NOT NULL) AS independent_review,
			json_extract(r.outcome_json,'$.error') AS failure, s.status AS run_status, o.status AS operation_status,
			d.decision, p.state AS advice, b.id AS blocker_id, b.slice_id AS blocker_slice
			FROM runtime_attempts r JOIN agents a ON r.agent_id=a.id AND r.attempt_key=a.acpx_attempt_key
			JOIN runs ON runs.id=r.run_id JOIN state s ON s.run_id=r.run_id JOIN operations o ON o.id=r.operation_id AND o.run_id=r.run_id
			LEFT JOIN runtime_decisions d ON d.attempt_key=r.attempt_key
			LEFT JOIN parked_advice p ON p.attempt_key=r.attempt_key
			LEFT JOIN operations b ON b.run_id=s.run_id AND b.node=s.current_node AND b.round=s.round
				AND b.fix_iteration=s.fix_iteration AND b.status IN ('failed','blocked') AND b.classifier_reason='candidate-rejected'
			WHERE r.attempt_key=? AND a.transport='headless' ORDER BY b.created_at,b.id LIMIT 1`);
		for (;;) {
			const row = query.get(key);
			if (!row) return; // Pruned; no longer anything to follow.
			const now = Date.now();
			const liveSampleDir = typeof row.run_directory === 'string' ? { directory: row.run_directory, name: String(row.name) } : undefined;
			const planFacts = store?.automaticView(String(row.run_id), String(row.operation_id));
			const diagnosis = row.kind === 'failed' ? presentFailure(path, {
				runId: String(row.run_id), operationId: String(row.operation_id), attemptKey: key,
			}, String(row.failure), planFacts, liveSampleDir) : undefined;
			const state = viewerState(row, diagnosis && !diagnosis.compact ? `${diagnosis.display} | attempt=${key}` : undefined);
			const currentPhase = `${state.label}|${state.viewer}`;
			if (currentPhase !== phaseKey) { phaseKey = currentPhase; phaseStartedAt = now; }
			const decision = viewerExitDecision({ label: state.label, viewer: state.viewer }, { elapsedInPhaseMs: now - phaseStartedAt, ...timings });
			if (dismissRequested || decision.action === 'exit') return;
			if (state.timer && typeof row.run_directory === 'string') await refreshLiveView(key, row.run_directory, 30);
			const live = liveViewFor(key);
			const seconds = Math.max(0, Math.floor((now - Date.parse(String(row.started_at))) / 1000));
			const header = `${state.label}${state.timer ? ` · ${seconds}s` : ''} · ${row.role} · ${row.selected_model}\n${state.detail}`;
			const progressView = state.timer && typeof row.run_directory === 'string'
				? projectWorkerProgress({
					directory: row.run_directory, name: String(row.name), attemptKey: key,
					headless: true, running: state.timer && !row.superseded_at,
					supervisorSessionId: row.supervisor_session_id === null ? null : String(row.supervisor_session_id),
					launchedAt: Date.parse(String(row.started_at)), independentReview: row.independent_review === 1,
				}, now)
				: undefined;
			const progress = progressView?.progress;
			const planProgress = progress ?? readRetainedProgressSample(path, { runId: String(row.run_id), attemptKey: key }, now, liveSampleDir);
			const width = process.stdout.columns || 160;
			const incomplete = state.viewer === 'dismiss' || progress?.phase === 'failed';
			const draft = state.timer && typeof row.run_directory === 'string'
				? readDraft(row.run_directory, String(row.name), key, progress) : incomplete ? view?.live : undefined;
			view = draft ? updateDraftView(view, draft, incomplete) : undefined;
			layout = undefined;
			const plan = viewerPlan(planFacts, planProgress, width);
			const task = plan ? '' : truncateToWidth(terminalText(String(row.current_task)).replaceAll('\n', ' '), width);
			const countdown = decision.reason === 'dismiss-grace'
				? `Closing in ${Math.ceil((timings.dismissGraceMs - (now - phaseStartedAt)) / 1000)}s · press Enter or q to close now` : '';
			const wrap = (text: string) => wrapTextWithAnsi(terminalText(text), width);
			const rows = diagnosis?.compact && state.label === 'Failed'
				? [...wrap(`${diagnosis.display}\n${header}`), stripVTControlCharacters(truncateToWidth(terminalText(`attempt=${key}`), width))]
				: wrap(header);
			rows.push(...(plan ?? [stripVTControlCharacters(task)]));
			const footer = countdown ? wrap(countdown) : [];
			if (progressView) {
				rows.push(truncateToWidth(progressView.compact, width));
				rows.push(...wrap(progressView.detail));
			}
			if (view) {
				rows.push(...wrap(draftHeading(view.live, incomplete, now)), ...wrap(incomplete ? 'Draft incomplete' : draftControls(view)));
				// Reserve the final newline so a full frame doesn't scroll the identity off screen.
				const height = Math.max(1, (process.stdout.rows || 30) - rows.length - footer.length - 1);
				if (!incomplete) layout = { width, height };
				rows.push(...draftViewport(view, width, height).lines);
			} else if (live) rows.push(...wrap(live.lines.length ? live.lines.join('\n') : live.note ?? ''));
			const frameLines = [...rows, ...footer];
			process.stdout.write(process.stdout.isTTY ? renderViewerFrame(frameLines) : frameLines.join('\n') + '\n');
			await sidebar(state);
			await sleep(Math.min(decision.delayMs, 250));
		}
	} finally {
		process.stdin.off('data', input);
		if (process.stdin.isTTY) process.stdin.setRawMode(false);
		process.stdin.pause();
		store?.close();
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
