import { draftLines } from '../lib/vm-draft.ts';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { readProgress, renderProgress } from '../lib/vm-progress.ts';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { liveViewFor, refreshLiveView } from '../lib/live-stream.ts';
import { terminalText, viewerState } from '../lib/worker-view.ts';

async function display(path: string, key: string): Promise<boolean> {
	const db = new DatabaseSync(path, { readOnly: true });
	let top: number | undefined, tail = 0, lastCall = 0;
	let previous: string[] = [];
	const input = (data: Buffer) => {
		const key = data.toString();
		if (key === 'g') top = 0;
		if (key === 'G' || key === '\x1b[F') top = undefined;
		if (key === '\x1b[A' || key === 'k') top = Math.max(0, (top ?? tail) - 1);
		if (key === '\x1b[B' || key === 'j') top = Math.min(tail, (top ?? tail) + 1);
		if (key === '\x03') process.kill(process.pid, 'SIGINT');
	};
	try {
		if (process.stdin.isTTY) process.stdin.setRawMode(true).on('data', input);
		db.exec('PRAGMA busy_timeout=2000');
		const query = db.prepare(`SELECT a.name, a.role, a.selected_model, a.current_task, a.run_directory,
			r.started_at, json_extract(r.outcome_json,'$.kind') AS kind, r.candidate_id, r.collection_failed_at,
			COALESCE(json_extract(r.outcome_json,'$.error'), r.collection_failure) AS reason
			FROM runtime_attempts r JOIN agents a ON r.agent_id=a.id AND r.attempt_key=a.acpx_attempt_key
			WHERE r.attempt_key=? AND a.transport='headless'`);
		for (;;) {
			const row = query.get(key);
			if (!row) return true; // Pruned; no longer anything to follow.
			const state = viewerState(row.kind, row.candidate_id, row.collection_failed_at);
			if (state === 'captured') return true;
			if (state === 'running' && typeof row.run_directory === 'string') await refreshLiveView(key, row.run_directory, 30);
			const live = liveViewFor(key);
			const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(String(row.started_at))) / 1000));
			const header = `${row.role} · ${row.selected_model} · ${state} · ${seconds}s`;
			const progress = state === 'running' && typeof row.run_directory === 'string'
				? readProgress(row.run_directory, String(row.name), key) : undefined;
			const width = process.stdout.columns || 100;
			const height = Math.max(1, (process.stdout.rows || 30) - 8);
			if (progress && progress.calls !== lastCall) { top = undefined; lastCall = progress.calls; }
			const draft = state === 'failed' ? previous : draftLines(String(row.run_directory), String(row.name), key, progress, width);
			previous = draft;
			tail = Math.max(0, draft.length - 1 - height);
			const start = 1 + Math.min(top ?? tail, tail);
			const activity = [progress && renderProgress(progress), draft.length
				? [draft[0], state === 'failed' ? 'Draft incomplete' : `↑/↓ scroll · g start · G tail${top === undefined ? '' : ' (paused)'}`, ...draft.slice(start, start + height)].join('\n')
				: live?.lines.length ? live.lines.join('\n') : live?.note].filter(Boolean).join('\n');
			const reason = state === 'failed' ? `\n${String(row.reason ?? row.kind).slice(0, 1000)}` : '';
			process.stdout.write('\x1b[2J\x1b[H' + terminalText(`${header}\n${truncateToWidth(terminalText(String(row.current_task)).replaceAll('\n', ' '), width)}\n\n${activity}${reason}\n`));
			if (state === 'failed') return false;
			await sleep(1000);
		}
	} finally {
		if (process.stdin.isTTY) { process.stdin.off('data', input); process.stdin.setRawMode(false).pause(); }
		db.close();
	}
}

const { WAVE_VIEW_DB, WAVE_VIEW_KEY } = process.env;
if (WAVE_VIEW_DB && WAVE_VIEW_KEY) {
	const closed = await display(WAVE_VIEW_DB, WAVE_VIEW_KEY).catch(() => {
		console.log('Viewer unavailable. Use /graph agents in the supervisor.');
		return false;
	});
	if (!closed) {
		console.log('Press Enter to dismiss this view.');
		process.stdin.once('data', () => process.stdin.pause()).resume();
	}
}
