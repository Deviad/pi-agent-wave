import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GraphStore } from '../store.ts';

function privateDirectory(path: string): void {
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
		throw new Error('Unsafe workspace journal directory');
	}
}

function journalPath(store: GraphStore, runId: string, source: string, createParent: boolean): string {
	if (!/^run_[a-f0-9-]+$/.test(runId)) throw new Error('Invalid workspace run');
	let dir = dirname(store.dbPath);
	for (const part of ['evidence', runId]) {
		dir = join(dir, part);
		if (createParent) mkdirSync(dir, { recursive: true, mode: 0o700 });
		privateDirectory(dir);
	}
	const path = join(dir, `workspace-journal-${createHash('sha256').update(source).digest('hex')}`);
	// Python creates the journal exclusively. Only an existing private journal can be pinned or recovered.
	if (!createParent) privateDirectory(path);
	return path;
}

/** Trusted supervisor only. The manual dispatch grant is not inferred from registration or a pin. */
export function workspaceLink(store: GraphStore, runId: string, operationId: string, attemptKey: string,
	grant?: { readonly attemptKey: string; readonly workspaceTools: boolean }) {
	if (grant?.workspaceTools !== true || grant.attemptKey !== attemptKey) return null;
	const attempt = store.runtimeAttemptByOperation(operationId);
	if (!attempt || attempt.runId !== runId || attempt.attemptKey !== attemptKey || attempt.processState !== 'running') return null;
	const op = store.getOperation(operationId);
	if (op.node !== 'implement' || op.read_only || op.command_json !== null || !op.owned_paths_json ||
		!JSON.parse(op.owned_paths_json).length || store.workspaceModel(runId) !== 'projection' ||
		!store.runInputs(runId).some(input => input.modelReadable)) return null;
	return {
		journal: journalPath(store, runId, attemptKey, true),
		publish(current: string, head: string) {
			if (current !== attemptKey) throw new Error('Foreign workspace attempt');
			journalPath(store, runId, attemptKey, false);
			store.retainWorkspacePin(runId, operationId, attemptKey, head);
		},
		previous(current: string) {
			if (current !== attemptKey) return null;
			const pin = store.workspaceRecoveryPin(runId, operationId, attemptKey);
			if (!pin) return null;
			try { return { ...pin, journal: journalPath(store, runId, pin.sourceAttemptKey, false) }; }
			catch { return null; }
		},
	};
}
