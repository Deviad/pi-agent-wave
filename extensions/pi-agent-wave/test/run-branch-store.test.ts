import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../sqlite.ts';
import { fixtureAnswer } from './support/review-report.ts';
import { CURRENT_SCHEMA_VERSION, GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';
import { waveRunId } from '../lib/build-worktree.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};
const roleOf = (node: string) => BUILD_GRAPH.nodes.find(n => n.name === node)!.role;

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-store-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'code'), 'original');
	writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

function begin(store: GraphStore, runId: string, node: string) {
	const op = store.next(runId).operations[0]!;
	assert.equal(op.node, node);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { op, attemptKey: identity.attemptKey, identity };
}

function settleResearch(store: GraphStore, runId: string, node: string, verdict?: string) {
	const { attemptKey, identity } = begin(store, runId, node);
	const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, verdict ? `fixture\nVERDICT: ${verdict}` : 'fixture')));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	return attemptKey;
}

function runImplement(store: GraphStore, runId: string, baseDir: string, baseRevision: string, edits: Record<string, string>, ownedPaths: string[]) {
	const { op, attemptKey, identity } = begin(store, runId, 'implement');
	const input = { baseDir, baseRevision, attemptKey, ownedPaths };
	const staged = stageVmDelta(input, { ...input, edits }, new RuntimeContentStore(store.dbPath));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
	return { attemptKey, manifest: staged.manifest, candidateId: store.runtimeAttemptByOperation(op.id)!.candidateId! };
}

test('branch build prune: a cancelled run loses its worktree and branch, the story record survives', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('prune-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const branch = git(tree, 'symbolic-ref', '--short', 'HEAD');
		// Accepted work on the branch: a cancelled run's private branch is still disposable.
		const thinker = settleResearch(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths: ['code'] }] } });
		const impl = runImplement(store, runId, tree, git(tree, 'rev-parse', 'HEAD'), { code: 'done' }, ['code']);
		store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply');
		store.cancelRunningOperations(runId, 'operator abandoned the run');
		store.recordLedgerEntry({ story: 'prune-story', topic: 'implement', runId, tier: 'coding', model: MODEL, outcome: 'accepted', task: 'fixture' });
		assert.equal(store.getState(runId).status, 'cancelled');
		const db = new Database(dbPath);
		db.query("UPDATE runs SET updated_at='2020-01-01T00:00:00.000Z' WHERE id=?").run(runId);
		db.close();
		assert.equal(store.prune(1), 1);
		assert.equal(existsSync(tree), false, 'private worktree removed');
		assert.equal(git(repo, 'branch', '--list', branch), '', 'run-owned branch removed');
		assert.equal(git(repo, 'worktree', 'list', '--porcelain').includes(tree), false, 'no stale registration');
		assert.ok(store.storyLedger('prune-story').length > 0, 'the story record outlives the pruned run');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('branch build prune refuses a terminal run whose accepted work is unpublished', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('guard-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const thinker = settleResearch(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths: ['code'] }] } });
		const impl = runImplement(store, runId, tree, git(tree, 'rev-parse', 'HEAD'), { code: 'done' }, ['code']);
		store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply');
		store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' });
		for (const [node, verdict] of [['review', 'PASS'], ['test', 'GREEN'], ['audit', 'PASS']] as const) {
			const key = settleResearch(store, runId, node, verdict);
			store.decideRuntimeCandidate({ attemptKey: key, decision: 'accepted', reason: 'gate', verdict });
		}
		assert.equal(store.getState(runId).status, 'terminal');
		assert.equal(store.buildPublication(runId)?.state, 'pending');
		const db = new Database(dbPath);
		db.query("UPDATE runs SET updated_at='2020-01-01T00:00:00.000Z' WHERE id=?").run(runId);
		db.close();
		assert.equal(store.prune(1), 0, 'unpublished accepted work is never destroyed by prune');
		assert.ok(existsSync(tree), 'worktree kept until publication');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('branch build: whole-tree baseline, commit-on-acceptance, tip as successor base, idempotent recovery', () => {
	const { dir, repo, dbPath, git } = fixture();
	let store = new GraphStore({ dbPath });
	try {
		// The operator's in-progress state: a dirty tracked file, an untracked file, an ignored file.
		writeFileSync(join(repo, 'code'), 'operator edit');
		writeFileSync(join(repo, 'local'), 'private');
		writeFileSync(join(repo, 'ignored.log'), 'never swept in');
		const operatorHead = git(repo, 'rev-parse', 'HEAD');
		const { runId } = store.initRun('branch-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		assert.notEqual(tree, repo);
		const branch = git(tree, 'symbolic-ref', '--short', 'HEAD');
		assert.match(branch, /^feature\//);
		assert.equal(readFileSync(join(tree, 'code'), 'utf8'), 'operator edit');
		assert.equal(readFileSync(join(tree, 'local'), 'utf8'), 'private');
		assert.equal(existsSync(join(tree, 'ignored.log')), false);
		assert.equal(git(tree, 'status', '--porcelain'), '');
		// The operator's checkout is untouched.
		assert.equal(git(repo, 'rev-parse', 'HEAD'), operatorHead);
		assert.ok(git(repo, 'status', '--porcelain').includes('code'));
		const baseline = git(tree, 'rev-parse', 'HEAD');
		assert.equal(waveRunId(git(tree, 'log', '-1', '--format=%B')), runId);

		// thinker_plan admits one implement slice.
		const thinker = settleResearch(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths: ['code'] }] } });

		// First acceptance becomes a real commit with permanent trailers.
		const first = runImplement(store, runId, tree, baseline, { code: 'approved' }, ['code']);
		store.applyRuntimeIntegration(first.attemptKey, first.manifest, 'apply');
		const tip1 = git(tree, 'rev-parse', 'HEAD');
		assert.notEqual(tip1, baseline);
		const body = git(tree, 'log', '-1', '--format=%B');
		assert.ok(body.includes(`Wave-Run: ${runId}`));
		assert.ok(body.includes(`Wave-Candidate: ${first.candidateId}`));
		assert.ok(body.includes(`Wave-Attempt: ${first.attemptKey}`));
		assert.equal(git(tree, 'status', '--porcelain'), '');
		assert.equal(readFileSync(join(tree, 'code'), 'utf8'), 'approved');
		git(tree, 'merge-base', '--is-ancestor', baseline, tip1);

		// Idempotent recovery: re-applying the same accepted candidate never duplicates the commit.
		store.applyRuntimeIntegration(first.attemptKey, first.manifest, 'apply');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), tip1);
		store.close(); store = new GraphStore({ dbPath });
		store.applyRuntimeIntegration(first.attemptKey, first.manifest, 'apply');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), tip1, 'restart reconciles on the candidate trailer');
		store.decideRuntimeCandidate({ attemptKey: first.attemptKey, decision: 'accepted', reason: 'verified' });

		// A failing review opens a fix iteration; the write successor stages against the tip.
		const review = settleResearch(store, runId, 'review', 'FAIL');
		store.decideRuntimeCandidate({ attemptKey: review, decision: 'accepted', reason: 'defects found', verdict: 'FAIL' });
		const second = runImplement(store, runId, tree, tip1, { code: 'refined', new: 'added' }, ['code', 'new']);
		store.applyRuntimeIntegration(second.attemptKey, second.manifest, 'apply');
		const tip2 = git(tree, 'rev-parse', 'HEAD');
		assert.notEqual(tip2, tip1);
		assert.ok(git(tree, 'log', '-1', '--format=%B').includes(`Wave-Candidate: ${second.candidateId}`));
		assert.equal(readFileSync(join(tree, 'code'), 'utf8'), 'refined');
		assert.equal(readFileSync(join(tree, 'new'), 'utf8'), 'added');
		assert.equal(git(tree, 'status', '--porcelain'), '');
		// main never moved; the operator's dirty state is still theirs until publication.
		assert.equal(git(repo, 'rev-parse', 'HEAD'), operatorHead);
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'operator edit');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a seeded v19 store migrates to the current schema preserving rows and immutably settling the examined revision', () => {
	const { dir, repo, dbPath } = fixture();
	const store = new GraphStore({ dbPath });
	let runId: string; let attemptKey: string;
	try {
		runId = store.initRun('seeded-v19', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false}).runId;
		store.buildWorkspace(runId);
		attemptKey = settleResearch(store, runId, 'thinker_plan');
	} finally { store.close(); }
	const tables = ['runs', 'operations', 'runtime_attempts', 'events'] as const;
	const seeded = new Database(dbPath);
	const columnsOf = (db: Database, table: string) => db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name);
	const rowsOf = (db: Database, table: string, columns: readonly string[]) => db.query<Record<string, unknown>, []>(`SELECT ${columns.join(',')} FROM ${table} ORDER BY rowid`).all();
	const before = tables.map(table => [table, columnsOf(seeded, table), rowsOf(seeded, table, columnsOf(seeded, table))] as const);
	seeded.exec('DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (19)');
	seeded.close();
	const migrated = new GraphStore({ dbPath });
	assert.equal(migrated.getRun(runId).story, 'seeded-v19');
	migrated.close();
	const db = new Database(dbPath, { readonly: true });
	assert.equal(db.query<{ version: number }, []>('SELECT MAX(version) AS version FROM schema_version').get()?.version, CURRENT_SCHEMA_VERSION);
	assert.deepEqual(before.map(([table, columns]) => [table, rowsOf(db, table, columns)]), before.map(([table, , rows]) => [table, rows]), 'the migration chain rewrites nothing it did not add');
	assert.ok(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_acceptances'").get(), 'the acceptance proof binding is added, not backfilled');
	assert.ok(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_rollbacks'").get(), 'the rollback intent journal is added, not backfilled');
	assert.ok(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_publications'").get(), 'the publication proof binding is added, not backfilled');
	assert.equal(db.query<{ total: number }, []>('SELECT count(*) AS total FROM branch_publications').get()!.total, 0, 'a historical run claims no publication proof');
	assert.equal(db.query<{ total: number }, []>('SELECT count(*) AS total FROM branch_rollbacks').get()!.total, 0, 'a historical run claims no rollback intent');
	assert.equal(db.query<{ total: number }, []>('SELECT count(*) AS total FROM branch_acceptances').get()!.total, 0, 'a historical acceptance claims no proof');
	db.close();
	const writable = new Database(dbPath);
	assert.throws(() => writable.query('UPDATE runtime_attempts SET examined_revision=? WHERE attempt_key=?').run('f'.repeat(40), attemptKey), /immutable/, 'a settled examined revision is immutable');
	writable.close();
	rmSync(dir, { recursive: true, force: true });
});
