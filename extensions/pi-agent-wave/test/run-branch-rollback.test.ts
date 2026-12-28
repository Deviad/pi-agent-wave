import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../sqlite.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';
import { RuntimeIntegration } from '../lib/runtime-integration.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};
const roleOf = (node: string) => BUILD_GRAPH.nodes.find(n => n.name === node)!.role;
type Op = ReturnType<GraphStore['next']>['operations'][number];

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-rollback-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'seed'), 'seed');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

function beginOp(store: GraphStore, runId: string, op: Op) {
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { op, attemptKey: identity.attemptKey, identity };
}

function settleResearchAt(store: GraphStore, runId: string, node: string) {
	const op = store.next(runId).operations.find(o => o.node === node)!;
	const { attemptKey, identity } = beginOp(store, runId, op);
	const answer = store.retainRuntimeContent(Buffer.from('fixture'));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	return attemptKey;
}

function implementOp(store: GraphStore, runId: string, tree: string, baseRevision: string, op: Op, edits: Record<string, string>, ownedPaths: string[]) {
	const { attemptKey, identity } = beginOp(store, runId, op);
	const input = { baseDir: tree, baseRevision, attemptKey, ownedPaths };
	const staged = stageVmDelta(input, { ...input, edits }, new RuntimeContentStore(store.dbPath));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
	return { op, attemptKey, manifest: staged.manifest, candidateId: store.runtimeAttemptByOperation(op.id)!.candidateId! };
}

const owning = (ops: readonly Op[], path: string) => ops.find(op => (JSON.parse(op.owned_paths_json) as string[]).includes(path))!;

/** Two disjoint acceptances on one branch, front first. */
function twoAcceptances(store: GraphStore, runId: string, tree: string, git: (root: string, ...args: string[]) => string) {
	const baseline = git(tree, 'rev-parse', 'HEAD');
	const thinker = settleResearchAt(store, runId, 'thinker_plan');
	store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [
		{ id: 'front', name: 'frontend', task: 'frontend', ownedPaths: ['frontend'] },
		{ id: 'back', name: 'backend', task: 'backend', ownedPaths: ['backend'] },
	] } });
	const ops = store.next(runId).operations.filter(op => op.node === 'implement');
	const front = implementOp(store, runId, tree, baseline, owning(ops, 'frontend'), { frontend: 'ui' }, ['frontend']);
	const back = implementOp(store, runId, tree, baseline, owning(ops, 'backend'), { backend: 'api' }, ['backend']);
	store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'apply');
	const first = git(tree, 'rev-parse', 'HEAD');
	store.applyRuntimeIntegration(back.attemptKey, back.manifest, 'apply');
	return { baseline, first, front, back };
}

const journalState = (dbPath: string, workspace: string, candidateId: string) => {
	const journal = new RuntimeIntegration(dbPath);
	try { return journal.forCandidate(workspace, candidateId)?.state ?? null; } finally { journal.close(); }
};

const rollbackIntents = (dbPath: string) => {
	const db = new Database(dbPath, { readonly: true });
	try {
		if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_rollbacks'").get()) return [];
		return db.query<{ candidate_id: string; state: string; commit_oid: string; parent_oid: string }, []>('SELECT candidate_id,state,commit_oid,parent_oid FROM branch_rollbacks ORDER BY rowid').all();
	} finally { db.close(); }
};

test('US-009: an out-of-order rollback refuses before any journal, index or checkout change', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('rollback-order', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const { front, back } = twoAcceptances(store, runId, tree, git);
		writeFileSync(join(tree, 'operator-notes.txt'), 'private');
		const before = {
			tip: git(tree, 'rev-parse', 'HEAD'),
			index: git(tree, 'ls-files', '-s'),
			status: git(tree, 'status', '--porcelain'),
			frontend: readFileSync(join(tree, 'frontend'), 'utf8'),
			backend: readFileSync(join(tree, 'backend'), 'utf8'),
			frontState: journalState(dbPath, tree, front.candidateId),
			backState: journalState(dbPath, tree, back.candidateId),
		};
		for (const attempt of [1, 2]) {
			assert.throws(() => store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'rollback'), /tip|later acceptances/i, `refusal ${attempt}`);
			assert.equal(git(tree, 'rev-parse', 'HEAD'), before.tip, 'private HEAD untouched');
			assert.equal(git(tree, 'ls-files', '-s'), before.index, 'index untouched');
			assert.equal(git(tree, 'status', '--porcelain'), before.status, 'checkout untouched');
			assert.equal(readFileSync(join(tree, 'frontend'), 'utf8'), before.frontend);
			assert.equal(readFileSync(join(tree, 'backend'), 'utf8'), before.backend);
			assert.equal(journalState(dbPath, tree, front.candidateId), before.frontState, 'journal untouched');
			assert.equal(journalState(dbPath, tree, back.candidateId), before.backState);
			assert.deepEqual(rollbackIntents(dbPath), [], 'no rollback intent is recorded for a refusal');
		}
		assert.equal(readFileSync(join(tree, 'operator-notes.txt'), 'utf8'), 'private');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-009: rolling back newest first succeeds and repeating it changes nothing', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('rollback-ordered', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const { baseline, first, front, back } = twoAcceptances(store, runId, tree, git);
		writeFileSync(join(tree, 'operator-notes.txt'), 'private');

		assert.equal(store.applyRuntimeIntegration(back.attemptKey, back.manifest, 'rollback').state, 'rolled_back');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), first, 'only the newest acceptance is removed');
		assert.equal(existsSync(join(tree, 'backend')), false);
		assert.equal(readFileSync(join(tree, 'frontend'), 'utf8'), 'ui');
		const afterBack = { tip: git(tree, 'rev-parse', 'HEAD'), index: git(tree, 'ls-files', '-s') };
		store.applyRuntimeIntegration(back.attemptKey, back.manifest, 'rollback');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), afterBack.tip, 'a repeated rollback is idempotent');
		assert.equal(git(tree, 'ls-files', '-s'), afterBack.index);
		assert.equal(journalState(dbPath, tree, back.candidateId), 'rolled_back');

		assert.equal(store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'rollback').state, 'rolled_back');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), baseline, 'the branch is back at its baseline');
		assert.equal(existsSync(join(tree, 'frontend')), false);
		assert.equal(readFileSync(join(tree, 'seed'), 'utf8'), 'seed');
		store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'rollback');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), baseline);
		assert.equal(readFileSync(join(tree, 'operator-notes.txt'), 'utf8'), 'private', 'unrelated operator work survives');
		assert.deepEqual(rollbackIntents(dbPath).map(row => row.state), ['done', 'done']);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-009: an interruption after the journal completes is finished on reopen, once', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	let runId = ''; let tree = ''; let front: ReturnType<typeof implementOp> | undefined; let baseline = '';
	try {
		runId = store.initRun('rollback-interrupted', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false}).runId;
		tree = store.buildWorkspace(runId)!;
		const thinker = settleResearchAt(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'front', name: 'frontend', task: 'frontend', ownedPaths: ['frontend'] }] } });
		baseline = git(tree, 'rev-parse', 'HEAD');
		const op = store.next(runId).operations.find(o => o.node === 'implement')!;
		front = implementOp(store, runId, tree, baseline, op, { frontend: 'ui' }, ['frontend']);
		store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'apply');
		const accepted = git(tree, 'rev-parse', 'HEAD');
		writeFileSync(join(tree, 'operator-notes.txt'), 'private');

		// The ref cannot move: Git's own ref lock is held by somebody else.
		const gitDir = git(tree, 'rev-parse', '--absolute-git-dir');
		const commonDir = git(tree, 'rev-parse', '--git-common-dir');
		const branch = git(tree, 'symbolic-ref', '--short', 'HEAD');
		const refsDir = join(commonDir.startsWith('/') ? commonDir : join(gitDir, commonDir), 'refs', 'heads');
		const lock = join(refsDir, `${branch}.lock`);
		mkdirSync(refsDir, { recursive: true });
		writeFileSync(lock, '');
		try {
			assert.throws(() => store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'rollback'));
		} finally { rmSync(lock, { force: true }); }
		assert.equal(git(tree, 'rev-parse', 'HEAD'), accepted, 'the commit is still on the branch');
		assert.equal(journalState(dbPath, tree, front.candidateId), 'rolled_back', 'the placement was already undone');
		const pending = rollbackIntents(dbPath);
		assert.equal(pending.length, 1);
		assert.equal(pending[0]!.state, 'intent');
		assert.equal(pending[0]!.commit_oid, accepted);
		assert.equal(pending[0]!.parent_oid, baseline);
	} finally { store.close(); }

	// Reopening finishes only the identified transition.
	const reopened = new GraphStore({ dbPath });
	try {
		assert.equal(git(tree, 'rev-parse', 'HEAD'), baseline, 'recovery completes the recorded ref transition');
		assert.equal(existsSync(join(tree, 'frontend')), false);
		assert.equal(readFileSync(join(tree, 'operator-notes.txt'), 'utf8'), 'private');
		assert.deepEqual(rollbackIntents(dbPath).map(row => row.state), ['done']);
	} finally { reopened.close(); }
	const again = new GraphStore({ dbPath });
	try { assert.equal(git(tree, 'rev-parse', 'HEAD'), baseline, 'a second reopen changes nothing'); } finally { again.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-009: an interruption before the journal completes parks without removing the commit', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	let tree = '';
	try {
		const { runId } = store.initRun('rollback-conflict', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		tree = store.buildWorkspace(runId)!;
		const thinker = settleResearchAt(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'front', name: 'frontend', task: 'frontend', ownedPaths: ['frontend'] }] } });
		const baseline = git(tree, 'rev-parse', 'HEAD');
		const op = store.next(runId).operations.find(o => o.node === 'implement')!;
		const front = implementOp(store, runId, tree, baseline, op, { frontend: 'ui' }, ['frontend']);
		store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'apply');
		const accepted = git(tree, 'rev-parse', 'HEAD');
		// A later operator edit makes the placement un-undoable: the undo must not overwrite it.
		writeFileSync(join(tree, 'frontend'), 'operator rewrite');
		assert.throws(() => store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'rollback'));
		assert.equal(readFileSync(join(tree, 'frontend'), 'utf8'), 'operator rewrite', 'the operator edit is never overwritten');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), accepted, 'the acceptance commit is still present');
		assert.notEqual(journalState(dbPath, tree, front.candidateId), 'rolled_back', 'a still-present change is not marked rolled back');
	} finally { store.close(); }
	const reopened = new GraphStore({ dbPath });
	try {
		const pending = rollbackIntents(dbPath).filter(row => row.state !== 'done');
		for (const intent of pending) assert.notEqual(git(tree, 'rev-parse', 'HEAD'), intent.parent_oid, 'recovery never removes a commit whose placement survives');
	} finally { reopened.close(); rmSync(dir, { recursive: true, force: true }); }
});
