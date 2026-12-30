import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-parallel-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'seed'), 'seed');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

type Op = ReturnType<GraphStore['next']>['operations'][number];

function beginOp(store: GraphStore, runId: string, op: Op) {
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { op, attemptKey: identity.attemptKey, identity };
}

function settleResearchAt(store: GraphStore, runId: string, node: string, verdict?: string) {
	const op = store.next(runId).operations.find(o => o.node === node)!;
	assert.ok(op, `expected ${node} operation`);
	const { attemptKey, identity } = beginOp(store, runId, op);
	const answer = store.retainRuntimeContent(Buffer.from(verdict ? `fixture\nVERDICT: ${verdict}` : 'fixture'));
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

const owning = (ops: readonly Op[], path: string) => ops.find(op => (JSON.parse(op.owned_paths_json) as string[]).includes(path))!;

test('parallel disjoint writers share one branch: acceptances commit in sequence, tip carries both', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('parallel-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		const thinker = settleResearchAt(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [
			{ id: 'front', name: 'frontend', task: 'frontend', ownedPaths: ['frontend'] },
			{ id: 'back', name: 'backend', task: 'backend', ownedPaths: ['backend'] },
		] } });
		const implOps = store.next(runId).operations.filter(op => op.node === 'implement');
		assert.equal(implOps.length, 2, 'fan-out dispatches both writers');
		// Both workers examine the same baseline tip and run concurrently in their own VMs.
		const front = implementOp(store, runId, tree, baseline, owning(implOps, 'frontend'), { frontend: 'ui' }, ['frontend']);
		const back = implementOp(store, runId, tree, baseline, owning(implOps, 'backend'), { backend: 'api' }, ['backend']);
		acceptImplement(store, front);
		const tip1 = git(tree, 'rev-parse', 'HEAD');
		acceptImplement(store, back);
		const tip2 = git(tree, 'rev-parse', 'HEAD');
		assert.notEqual(tip1, baseline);
		assert.notEqual(tip2, tip1);
		assert.equal(git(tree, 'show', `${tip2}:frontend`), 'ui');
		assert.equal(git(tree, 'show', `${tip2}:backend`), 'api');
		assert.equal(git(tree, 'rev-list', '--count', `${baseline}..${tip2}`), '2', 'one commit per acceptance, no merge step');
		assert.ok(git(tree, 'log', '-1', '--format=%B', tip1).includes(`Wave-Candidate: ${front.candidateId}`));
		assert.ok(git(tree, 'log', '-1', '--format=%B', tip2).includes(`Wave-Candidate: ${back.candidateId}`));
		assert.equal(git(tree, 'status', '--porcelain'), '', 'worktree clean after sequential acceptances');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the overlap gate refuses an overlapping parallel write before launch', () => {
	const { dir, repo, dbPath } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('overlap-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		store.buildWorkspace(runId);
		const thinker = settleResearchAt(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [
			{ id: 'one', name: 'src', task: 'src', ownedPaths: ['src'] },
			{ id: 'two', name: 'lib', task: 'lib', ownedPaths: ['lib'] },
		] } });
		const ops = store.next(runId).operations.filter(op => op.node === 'implement');
		const srcOp = owning(ops, 'src');
		const libOp = owning(ops, 'lib');
		beginOp(store, runId, srcOp); // first writer running
		assert.deepEqual(store.parallelWriteOverlap(runId, libOp.id, ['src/a']), ['src/a'], 'nested overlap refused');
		assert.deepEqual(store.parallelWriteOverlap(runId, libOp.id, ['src']), ['src'], 'exact overlap refused');
		assert.deepEqual(store.parallelWriteOverlap(runId, libOp.id, ['lib']), [], 'disjoint ownership passes');
		assert.deepEqual(store.parallelWriteOverlap(runId, srcOp.id, ['src']), [], 'an operation never overlaps itself');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a verdict goes stale when the tip advances past its examined revision; publication refuses a stale audit', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('stale-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const thinker = settleResearchAt(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths: ['code'] }] } });
		const implOp = store.next(runId).operations.find(op => op.node === 'implement')!;
		const impl = implementOp(store, runId, tree, git(tree, 'rev-parse', 'HEAD'), implOp, { code: 'done' }, ['code']);
		acceptImplement(store, impl);
		const tip1 = git(tree, 'rev-parse', 'HEAD');
		// Registration records the examined tip; re-recording the same value is idempotent.
		const reviewOp = store.next(runId).operations.find(op => op.node === 'review')!;
		assert.ok(reviewOp, 'review follows the accepted implementation');
		const review = beginOp(store, runId, reviewOp);
		store.recordExaminedRevision(review.attemptKey, tip1);
		assert.throws(() => store.recordExaminedRevision(review.attemptKey, 'f'.repeat(40)), /already recorded/);
		assert.throws(() => store.recordExaminedRevision(review.attemptKey, 'not-a-hash'), /full commit hash/);
		const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, review.attemptKey, 'fixture\nVERDICT: PASS')));
		store.settleRuntimeAttempt({ attemptKey: review.attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: review.identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
		assert.throws(() => store.recordExaminedRevision(review.attemptKey, tip1), /already settled/);
		store.decideRuntimeCandidate({ attemptKey: review.attemptKey, decision: 'accepted', reason: 'gate', verdict: 'PASS' });
		assert.deepEqual(store.staleVerdicts(runId), [], 'fresh verdict is not stale');
		// A later acceptance advances the tip past the examined revision.
		git(tree, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'later acceptance');
		const stale = store.staleVerdicts(runId);
		assert.equal(stale.length, 1);
		assert.equal(stale[0]!.attemptKey, review.attemptKey);
		assert.equal(stale[0]!.examinedRevision, tip1);
		// The remaining gates examine the moved tip and stay fresh; only the superseded verdict is stale.
		for (const [node, verdict] of [['test', 'GREEN'], ['audit', 'PASS']] as const) {
			const gateOp = store.next(runId).operations.find(op => op.node === node)!;
			assert.ok(gateOp, `expected ${node} operation`);
			const gate = beginOp(store, runId, gateOp);
			const text = store.retainRuntimeContent(Buffer.from(`fixture\nVERDICT: ${verdict}`));
			store.settleRuntimeAttempt({ attemptKey: gate.attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: gate.identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer: text, sources: [] } });
			store.decideRuntimeCandidate({ attemptKey: gate.attemptKey, decision: 'accepted', reason: 'gate', verdict });
		}
		assert.deepEqual(store.staleVerdicts(runId).map(v => v.attemptKey), [review.attemptKey], 'only the superseded verdict stays stale');
		assert.equal(store.getState(runId).status, 'terminal');
		// US-010: every required gate must cover the tip, so the stale review blocks publication even
		// though test and audit examined the moved tip. The superseded verdict stays readable history.
		assert.deepEqual(store.gateStatus(runId)!.gates.map(g => [g.node, g.state]), [['review', 'stale'], ['test', 'fresh'], ['audit', 'fresh']]);
		assert.equal(store.buildPublication(runId), null, 'a stale review cannot gate publication');
		// The tip moves under the audited revision: publication must refuse the stale audit.
		git(tree, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'tip moved under audit');
		assert.equal(store.buildPublication(runId), null, 'a stale audit cannot gate publication');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
