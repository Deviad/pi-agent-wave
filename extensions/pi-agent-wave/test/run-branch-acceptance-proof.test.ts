/**
 * US-008: an accepted candidate needs a proved private commit, not just an applied journal row.
 * A failed commit blocks the decision, an interrupted one is recovered by identity and verified
 * delta, and concurrent acceptances serialize their private index and ref mutations.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Database } from '../sqlite.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';
import { commitBranchAcceptance, type ApprovedChange, type BuildTree } from '../lib/build-worktree.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};
const roleOf = (node: string) => BUILD_GRAPH.nodes.find(n => n.name === node)!.role;
type Git = (root: string, ...args: string[]) => string;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const change = (path: string, text: string): ApprovedChange => ({ path, after: { sha256: sha256(text), bytes: Buffer.byteLength(text) }, mode: 0o644 });

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-proof-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git: Git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'code'), 'original');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

function beginOp(store: GraphStore, runId: string, op: { id: string; node: string }) {
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { attemptKey: identity.attemptKey, identity };
}

function plan(store: GraphStore, runId: string, slices: { id: string; ownedPaths: string[] }[]) {
	const op = store.next(runId).operations.find(o => o.node === 'thinker_plan')!;
	const { attemptKey, identity } = beginOp(store, runId, op);
	const answer = store.retainRuntimeContent(Buffer.from('fixture'));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'planned', payload: { slices: slices.map(s => ({ id: s.id, name: s.id, task: s.id, ownedPaths: s.ownedPaths })) } });
}

function implement(store: GraphStore, runId: string, tree: string, git: Git, edits: Record<string, string>, ownedPaths: string[]) {
	const ops = store.next(runId).operations.filter(o => o.node === 'implement');
	const op = ops.find(o => (JSON.parse(o.owned_paths_json) as string[]).includes(ownedPaths[0]!))!;
	const { attemptKey, identity } = beginOp(store, runId, op);
	const input = { baseDir: tree, baseRevision: git(tree, 'rev-parse', 'HEAD'), attemptKey, ownedPaths };
	const staged = stageVmDelta(input, { ...input, edits }, new RuntimeContentStore(store.dbPath));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision: input.baseRevision } });
	return { attemptKey, manifest: staged.manifest, candidateId: store.runtimeAttemptByOperation(op.id)!.candidateId! };
}

function treeOf(git: Git, repo: string, path: string, baseline: string): BuildTree {
	return { source: repo, path, revision: baseline, branch: git(path, 'symbolic-ref', '--short', 'HEAD'), sourceRef: git(repo, 'symbolic-ref', '-q', 'HEAD'), sourceRevision: git(repo, 'rev-parse', 'HEAD') };
}

const acceptanceCommits = (git: Git, path: string, candidateId: string) =>
	git(path, 'rev-list', 'HEAD').split('\n').filter(Boolean)
		.filter(oid => git(path, 'show', '-s', '--format=%(trailers:key=Wave-Candidate,valueonly)', oid).trim() === candidateId);

const journalState = (dbPath: string, candidateId: string): string | null => {
	const db = new Database(dbPath);
	try {
		return db.query<{ state: string }, [string]>("SELECT state FROM runtime_integrations WHERE json_extract(manifest_json,'$.candidateId')=?").get(candidateId)?.state ?? null;
	} finally { db.close(); }
};

const decisionCount = (dbPath: string, attemptKey: string): number => {
	const db = new Database(dbPath);
	try {
		return db.query<{ total: number }, [string]>('SELECT count(*) AS total FROM runtime_decisions WHERE attempt_key=?').get(attemptKey)!.total;
	} finally { db.close(); }
};

test('a failed acceptance commit blocks the decision until integration recovers', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('proof-lock', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		plan(store, runId, [{ id: 'one', ownedPaths: ['code'] }]);
		const impl = implement(store, runId, tree, git, { code: 'done' }, ['code']);
		// Git cannot take its private index lock: the journal placement stands, the commit does not.
		const gitDir = git(tree, 'rev-parse', '--absolute-git-dir');
		writeFileSync(join(gitDir, 'wave-acceptance-index.lock'), '');
		assert.throws(() => store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply'));
		assert.equal(journalState(dbPath, impl.candidateId), 'applied', 'the placement itself succeeded');
		assert.deepEqual(acceptanceCommits(git, tree, impl.candidateId), [], 'no commit was made');
		assert.throws(() => store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' }), /acceptance commit|proof/i);
		assert.equal(decisionCount(dbPath, impl.attemptKey), 0, 'no decision, successor or retry was recorded');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), baseline);
		rmSync(join(gitDir, 'wave-acceptance-index.lock'));
		assert.equal(store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply').state, 'applied');
		assert.equal(acceptanceCommits(git, tree, impl.candidateId).length, 1, 'exactly one matching commit');
		store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' });
		assert.equal(decisionCount(dbPath, impl.attemptKey), 1);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

/** Places the applied manifest in the worktree while Git's private index lock blocks the commit. */
function placeWithoutCommit(store: GraphStore, git: Git, path: string, impl: { attemptKey: string; manifest: unknown }): void {
	const lock = join(git(path, 'rev-parse', '--absolute-git-dir'), 'wave-acceptance-index.lock');
	writeFileSync(lock, '');
	try { assert.throws(() => store.applyRuntimeIntegration(impl.attemptKey, impl.manifest as never, 'apply')); }
	finally { rmSync(lock, { force: true }); }
}

test('a commit made before its proof was recorded is recovered once, and retrying keeps one commit', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('proof-recover', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const path = store.buildWorkspace(runId)!;
		const baseline = git(path, 'rev-parse', 'HEAD');
		plan(store, runId, [{ id: 'one', ownedPaths: ['code'] }]);
		const impl = implement(store, runId, path, git, { code: 'done' }, ['code']);
		placeWithoutCommit(store, git, path, impl);
		// The commit exists; the process died before its identity was recorded.
		const orphan = commitBranchAcceptance(treeOf(git, repo, path, baseline), runId, impl.candidateId, impl.attemptKey, [change('code', 'done')]);
		assert.equal(store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply').state, 'applied');
		assert.deepEqual(acceptanceCommits(git, path, impl.candidateId), [orphan], 'the reachable commit is recovered, not duplicated');
		store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply');
		assert.equal(acceptanceCommits(git, path, impl.candidateId).length, 1, 'a repeated integration adds no second delta');
		store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' });
		assert.equal(git(path, 'show', 'HEAD:code'), 'done');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an earlier acceptance is recovered even when it is no longer the tip', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('proof-buried', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const path = store.buildWorkspace(runId)!;
		const baseline = git(path, 'rev-parse', 'HEAD');
		plan(store, runId, [{ id: 'front', ownedPaths: ['front'] }, { id: 'back', ownedPaths: ['back'] }]);
		const front = implement(store, runId, path, git, { front: 'ui' }, ['front']);
		const back = implement(store, runId, path, git, { back: 'api' }, ['back']);
		placeWithoutCommit(store, git, path, front);
		placeWithoutCommit(store, git, path, back);
		const tree = treeOf(git, repo, path, baseline);
		const first = commitBranchAcceptance(tree, runId, front.candidateId, front.attemptKey, [change('front', 'ui')]);
		const second = commitBranchAcceptance(tree, runId, back.candidateId, back.attemptKey, [change('back', 'api')]);
		assert.notEqual(git(path, 'rev-parse', 'HEAD'), first);
		store.applyRuntimeIntegration(front.attemptKey, front.manifest, 'apply');
		assert.deepEqual(acceptanceCommits(git, path, front.candidateId), [first]);
		assert.equal(git(path, 'rev-parse', 'HEAD'), second, 'recovering an earlier acceptance never moves the tip');
		store.decideRuntimeCandidate({ attemptKey: front.attemptKey, decision: 'accepted', reason: 'verified' });
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

/** A commit carrying this candidate's trailers but a delta of the caller's choosing. */
function strayCommit(git: Git, path: string, runId: string, candidateId: string, attemptKey: string, files: Record<string, string>): string {
	const parent = git(path, 'rev-parse', 'HEAD');
	for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
	const index = join(git(path, 'rev-parse', '--absolute-git-dir'), 'stray-index');
	const env = { ...process.env, GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 'stray', GIT_AUTHOR_EMAIL: 'stray@localhost', GIT_COMMITTER_NAME: 'stray', GIT_COMMITTER_EMAIL: 'stray@localhost' };
	const run = (...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8', env }).trim();
	try {
		run('read-tree', parent);
		for (const name of Object.keys(files)) {
			const oid = run('hash-object', '-w', '--', join(path, name));
			run('update-index', '--add', '--cacheinfo', `100644,${oid},${name}`);
		}
		const written = run('write-tree');
		const oid = run('commit-tree', written, '-p', parent, '-m', `Wave acceptance ${candidateId}`, '-m', `Wave-Run: ${runId}\nWave-Candidate: ${candidateId}\nWave-Attempt: ${attemptKey}`);
		run('update-ref', `refs/heads/${git(path, 'symbolic-ref', '--short', 'HEAD')}`, oid, parent);
		run('read-tree', oid);
		return oid;
	} finally { rmSync(index, { force: true }); }
}

test('duplicate or mismatched acceptance proof parks instead of authorizing a decision', () => {
	for (const kind of ['duplicate', 'mismatch'] as const) {
		const { dir, repo, dbPath, git } = fixture();
		const store = new GraphStore({ dbPath });
		try {
			const { runId } = store.initRun(`proof-${kind}`, 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
			const path = store.buildWorkspace(runId)!;
			plan(store, runId, [{ id: 'one', ownedPaths: ['code'] }]);
			const impl = implement(store, runId, path, git, { code: 'done' }, ['code']);
			placeWithoutCommit(store, git, path, impl);
			if (kind === 'duplicate') {
				strayCommit(git, path, runId, impl.candidateId, impl.attemptKey, { code: 'done' });
				strayCommit(git, path, runId, impl.candidateId, impl.attemptKey, { code: 'done' });
			} else {
				strayCommit(git, path, runId, impl.candidateId, impl.attemptKey, { code: 'done', smuggled: 'extra' });
			}
			assert.throws(() => store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply'), /duplicate|delta|manifest/i);
			assert.throws(() => store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' }), /acceptance commit|proof/i);
			assert.equal(decisionCount(dbPath, impl.attemptKey), 0);
		} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
	}
});

test('concurrent acceptance commits serialize: no mixed commit and no doubled delta', async () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('proof-race', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const path = store.buildWorkspace(runId)!;
		const baseline = git(path, 'rev-parse', 'HEAD');
		const tree = treeOf(git, repo, path, baseline);
		writeFileSync(join(path, 'front'), 'ui');
		writeFileSync(join(path, 'back'), 'api');
		const driver = fileURLToPath(new URL('./support/branch-acceptance-race.ts', import.meta.url));
		const launch = (candidate: string, file: string, text: string) => new Promise<{ code: number; out: string; err: string }>(resolve => {
			const child = spawn(process.execPath, ['--experimental-strip-types', driver, JSON.stringify(tree), runId, candidate, `attempt-${candidate}`, JSON.stringify([change(file, text)])], { stdio: ['ignore', 'pipe', 'pipe'] });
			let out = '', err = '';
			child.stdout.on('data', d => { out += d; });
			child.stderr.on('data', d => { err += d; });
			child.on('close', code => resolve({ code: code ?? -1, out: out.trim(), err }));
		});
		const [a, b] = await Promise.all([launch('cand-front', 'front', 'ui'), launch('cand-back', 'back', 'api')]);
		assert.equal(a.code, 0, a.err);
		assert.equal(b.code, 0, b.err);
		assert.notEqual(a.out, b.out, 'two distinct commits');
		const added = git(path, 'rev-list', `${baseline}..HEAD`).split('\n').filter(Boolean);
		assert.equal(added.length, 2, 'exactly one commit per candidate');
		for (const [oid, file] of [[a.out, 'front'], [b.out, 'back']] as const) {
			const paths = git(path, 'diff-tree', '-r', '--no-commit-id', '--name-only', oid).split('\n').filter(Boolean);
			assert.deepEqual(paths, [file], 'each commit carries only its own approved path');
		}
		assert.equal(git(path, 'show', 'HEAD:front'), 'ui');
		assert.equal(git(path, 'show', 'HEAD:back'), 'api');
		// Retrying either candidate in its own process proves the same commit again.
		const again = await launch('cand-front', 'front', 'ui');
		assert.equal(again.code, 0, again.err);
		assert.equal(again.out, a.out, 'a retry proves the existing commit');
		assert.equal(git(path, 'rev-list', `${baseline}..HEAD`).split('\n').filter(Boolean).length, 2);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
