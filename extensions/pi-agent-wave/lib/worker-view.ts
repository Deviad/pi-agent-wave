import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

interface Viewer { workspace: string; db: string; key: string; role: string }
type Command = (...args: string[]) => Promise<string>;

export function viewerLabel(view: Viewer): string {
	const id = createHash('sha256').update(JSON.stringify([view.db, view.key])).digest('hex').slice(0, 16);
	return `Wave ${view.role} ${id}`;
}

export function terminalText(text: string): string {
	return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

export function viewerState(kind: unknown, candidate: unknown, failure: unknown) {
	if (kind === 'exited' && candidate) return 'captured';
	return kind || failure ? 'failed' : 'running';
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
