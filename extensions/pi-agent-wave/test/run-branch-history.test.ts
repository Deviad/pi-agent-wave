import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureAnswer } from './support/review-report.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};
const roleOf = (node: string) => BUILD_GRAPH.nodes.find(n => n.name === node)!.role;
type Git = (root: string, ...args: string[]) => string;
type Op = ReturnType<GraphStore['next']>['operations'][number];

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-history-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git: Git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'seed'), 'seed');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

/** Commits as the operator would, with no Wave trailers unless the caller supplies them. */
function operatorCommit(git: Git, root: string, message: string, files: Record<string, string> = {}) {
	for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
	git(root, 'add', '--all', '--', '.');
	git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
	return git(root, 'rev-parse', 'HEAD');
}

function beginOp(store: GraphStore, runId: string, op: Op) {
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { op, attemptKey: identity.attemptKey, identity };
}

function settleResearchAt(store: GraphStore, runId: string, node: string, verdict?: string) {
	const op = store.next(runId).operations.find(o => o.node === node)!;
	assert.ok(op, `expected ${node} operation`);
	const { attemptKey, identity } = beginOp(store, runId, op);
	const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, verdict ? `fixture\nVERDICT: ${verdict}` : 'fixture')));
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

function acceptImplement(store: GraphStore, impl: ReturnType<typeof implementOp>) {
	store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply');
	store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' });
}

function gates(store: GraphStore, runId: string) {
	for (const [node, verdict] of [['review', 'PASS'], ['test', 'GREEN'], ['audit', 'PASS']] as const) {
		const key = settleResearchAt(store, runId, node, verdict);
		store.decideRuntimeCandidate({ attemptKey: key, decision: 'accepted', reason: 'gate', verdict });
	}
}

const owning = (ops: readonly Op[], path: string) => ops.find(op => (JSON.parse(op.owned_paths_json) as string[]).includes(path))!;

/** One run with a single accepted, change-bearing implementation; gates are run by the caller. */
function singleSlice(store: GraphStore, runId: string, tree: string, git: Git) {
	const thinker = settleResearchAt(store, runId, 'thinker_plan');
	store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths: ['feature'] }] } });
	const op = store.next(runId).operations.find(o => o.node === 'implement')!;
	const impl = implementOp(store, runId, tree, git(tree, 'rev-parse', 'HEAD'), op, { feature: 'done' }, ['feature']);
	acceptImplement(store, impl);
	return impl;
}

test('US-004: two disjoint accepted slices publish together, in either acceptance order', () => {
	for (const order of [['frontend', 'backend'], ['backend', 'frontend']] as const) {
		const { dir, repo, dbPath, git } = fixture();
		const store = new GraphStore({ dbPath });
		try {
			const { runId } = store.initRun(`two-slices-${order[0]}`, 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
			const tree = store.buildWorkspace(runId)!;
			const baseline = git(tree, 'rev-parse', 'HEAD');
			const thinker = settleResearchAt(store, runId, 'thinker_plan');
			store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [
				{ id: 'front', name: 'frontend', task: 'frontend', ownedPaths: ['frontend'] },
				{ id: 'back', name: 'backend', task: 'backend', ownedPaths: ['backend'] },
			] } });
			const ops = store.next(runId).operations.filter(op => op.node === 'implement');
			assert.equal(ops.length, 2);
			const front = implementOp(store, runId, tree, baseline, owning(ops, 'frontend'), { frontend: 'ui' }, ['frontend']);
			const back = implementOp(store, runId, tree, baseline, owning(ops, 'backend'), { backend: 'api' }, ['backend']);
			const byPath = { frontend: front, backend: back } as const;
			for (const path of order) acceptImplement(store, byPath[path]);
			gates(store, runId);
			const tip = git(tree, 'rev-parse', 'HEAD');
			assert.equal(git(tree, 'rev-list', '--count', `${baseline}..${tip}`), '2', 'one commit per accepted slice');
			const publication = store.publishBuild(runId)!;
			assert.equal(publication.state, 'applied', publication.error ?? '');
			assert.equal(git(repo, 'rev-parse', 'main'), tip, 'the source ref lands on the audited tip');
			assert.equal(readFileSync(join(repo, 'frontend'), 'utf8'), 'ui', 'both slices reach the checkout');
			assert.equal(readFileSync(join(repo, 'backend'), 'utf8'), 'api');
			assert.equal(store.publishBuild(runId)!.state, 'applied', 'retry is a no-op');
			assert.equal(git(repo, 'rev-list', '--count', `${baseline}..main`), '2', 'retry creates no extra commit');
		} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
	}
});

test('US-004: a trailer-less commit below a valid acceptance cannot ride along', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('smuggled-below', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		const impl = singleSlice(store, runId, tree, git);
		const acceptance = git(tree, 'rev-parse', 'HEAD');
		// Rebuild the branch with an unexplained commit underneath the genuine acceptance.
		git(tree, 'reset', '--hard', baseline);
		operatorCommit(git, tree, 'plain operator work', { sneak: 'unaccepted' });
		git(tree, 'cherry-pick', acceptance);
		assert.ok(git(tree, 'log', '-1', '--format=%B').includes(`Wave-Candidate: ${impl.candidateId}`));
		gates(store, runId);
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', 'an unexplained commit must park publication');
		assert.equal(git(repo, 'rev-parse', 'main'), before, 'the source ref never moved');
		assert.ok(!existsSync(join(repo, 'sneak')), 'unaccepted work never reaches the checkout');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-004: a duplicate acceptance commit for one candidate parks', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('duplicate-candidate', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const impl = singleSlice(store, runId, tree, git);
		operatorCommit(git, tree, `Wave acceptance ${impl.candidateId}\n\nWave-Run: ${runId}\nWave-Candidate: ${impl.candidateId}\nWave-Attempt: ${impl.attemptKey}`, { extra: 'twice' });
		gates(store, runId);
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', 'one candidate cannot authorize two commits');
		assert.equal(git(repo, 'rev-parse', 'main'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-004: a merge commit on the run branch parks', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('merged-branch', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		singleSlice(store, runId, tree, git);
		git(tree, 'checkout', '-q', '-b', 'side', baseline);
		operatorCommit(git, tree, 'side work', { side: 'file' });
		git(tree, 'checkout', '-q', '-');
		git(tree, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'merge', '--no-ff', '-qm', 'merge side', 'side');
		gates(store, runId);
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', 'a merge is not an acceptance chain');
		assert.equal(git(repo, 'rev-parse', 'main'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-004: an acceptance naming another run parks', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('foreign-run', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		const impl = singleSlice(store, runId, tree, git);
		git(tree, 'reset', '--hard', baseline);
		operatorCommit(git, tree, `Wave acceptance ${impl.candidateId}\n\nWave-Run: run_other\nWave-Candidate: ${impl.candidateId}\nWave-Attempt: ${impl.attemptKey}`, { feature: 'done' });
		gates(store, runId);
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', "another run's acceptance is not authority here");
		assert.equal(git(repo, 'rev-parse', 'main'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-004: trailer text quoted in a commit body is not authorization', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('quoted-trailer', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		const impl = singleSlice(store, runId, tree, git);
		git(tree, 'reset', '--hard', baseline);
		// The candidate id appears only as prose in a middle paragraph; the final paragraph is prose,
		// so Git's own trailer parser sees no trailer block at all.
		operatorCommit(git, tree, `unrelated change\n\nWe reviewed Wave-Candidate: ${impl.candidateId} and Wave-Run: ${runId} earlier.\n\nThis paragraph is ordinary prose, not trailers.`, { feature: 'done' });
		gates(store, runId);
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', 'matching text in a body must never authorize publication');
		assert.equal(git(repo, 'rev-parse', 'main'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-004: an accepted candidate whose commit is absent parks', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('missing-commit', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		const thinker = settleResearchAt(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [
			{ id: 'front', name: 'frontend', task: 'frontend', ownedPaths: ['frontend'] },
			{ id: 'back', name: 'backend', task: 'backend', ownedPaths: ['backend'] },
		] } });
		const ops = store.next(runId).operations.filter(op => op.node === 'implement');
		const front = implementOp(store, runId, tree, baseline, owning(ops, 'frontend'), { frontend: 'ui' }, ['frontend']);
		const back = implementOp(store, runId, tree, baseline, owning(ops, 'backend'), { backend: 'api' }, ['backend']);
		acceptImplement(store, front);
		const first = git(tree, 'rev-parse', 'HEAD');
		acceptImplement(store, back);
		git(tree, 'reset', '--hard', first); // the second acceptance's commit is gone
		gates(store, runId);
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', 'every accepted slice must be present');
		assert.equal(git(repo, 'rev-parse', 'main'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-004: a later fix to the same file after a failed gate publishes the final content', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('fix-after-fail', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		const thinker = settleResearchAt(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths: ['code'] }] } });
		const first = implementOp(store, runId, tree, baseline, store.next(runId).operations.find(o => o.node === 'implement')!, { code: 'v1' }, ['code']);
		acceptImplement(store, first);
		const review = settleResearchAt(store, runId, 'review', 'FAIL');
		store.decideRuntimeCandidate({ attemptKey: review, decision: 'accepted', reason: 'defects', verdict: 'FAIL' });
		const fixOp = store.next(runId).operations.find(o => o.node === 'implement')!;
		const fix = implementOp(store, runId, tree, git(tree, 'rev-parse', 'HEAD'), fixOp, { code: 'v2' }, ['code']);
		acceptImplement(store, fix);
		gates(store, runId);
		const tip = git(tree, 'rev-parse', 'HEAD');
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'v2', 'the accepted fix, not the superseded draft');
		assert.equal(git(repo, 'rev-parse', 'main'), tip);
		assert.equal(git(tree, 'rev-list', '--count', `${baseline}..${tip}`), '2', 'draft and fix are both accepted history');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
