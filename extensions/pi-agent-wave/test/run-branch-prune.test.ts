import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-prune-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'seed'), 'seed');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	let clock = new Date('2026-01-01T00:00:00.000Z');
	return { dir, repo, dbPath, git, now: () => clock, advance: (days: number) => { clock = new Date(clock.getTime() + days * 86_400_000); } };
}

type Op = ReturnType<GraphStore['next']>['operations'][number];

function beginOp(store: GraphStore, runId: string, op: Op) {
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { op, attemptKey: identity.attemptKey, identity };
}

function plan(store: GraphStore, runId: string) {
	const op = store.next(runId).operations.find(o => o.node === 'thinker_plan')!;
	const { attemptKey, identity } = beginOp(store, runId, op);
	const answer = store.retainRuntimeContent(Buffer.from('fixture'));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'code', task: 'code', ownedPaths: ['code'] }] } });
}

function implement(store: GraphStore, runId: string, tree: string, text: string) {
	const op = store.next(runId).operations.find(o => o.node === 'implement')!;
	assert.ok(op, 'expected an implement operation');
	const { attemptKey, identity } = beginOp(store, runId, op);
	const baseRevision = execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
	const input = { baseDir: tree, baseRevision, attemptKey, ownedPaths: ['code'] };
	const staged = stageVmDelta(input, { ...input, edits: { code: text } }, new RuntimeContentStore(store.dbPath));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
	store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'verified' });
}

function gate(store: GraphStore, runId: string, tree: string, node: 'review' | 'test' | 'audit', verdict: string) {
	const op = store.next(runId).operations.find(o => o.node === node)!;
	assert.ok(op, `expected a ${node} operation`);
	const { attemptKey, identity } = beginOp(store, runId, op);
	store.recordExaminedRevision(attemptKey, execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
	const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, `fixture\nVERDICT: ${verdict}`)));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'gate', verdict });
}

function terminalRun(store: GraphStore, repo: string, story: string) {
	const { runId } = store.initRun(story, 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
	const tree = store.buildWorkspace(runId)!;
	plan(store, runId);
	implement(store, runId, tree, 'done');
	gate(store, runId, tree, 'review', 'PASS');
	gate(store, runId, tree, 'test', 'GREEN');
	gate(store, runId, tree, 'audit', 'PASS');
	assert.equal(store.getState(runId).status, 'terminal');
	return { runId, tree, branch: execFileSync('git', ['-C', tree, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim() };
}

test('US-013: prune reclaims only identified published work and leaves unrelated refs alone', () => {
	const { dir, repo, dbPath, git, now, advance } = fixture();
	const store = new GraphStore({ dbPath, now });
	try {
		// An unrelated operator branch that no run owns.
		git(repo, 'branch', 'operator-unrelated');
		const unrelatedTip = git(repo, 'rev-parse', 'operator-unrelated');

		const published = terminalRun(store, repo, 'published');
		assert.equal(store.publishBuild(published.runId)!.state, 'applied');

		// A cancelled run with no accepted work: reclaimable.
		const { runId: cancelledId } = store.initRun('cancelled', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const cancelledTree = store.buildWorkspace(cancelledId)!;
		const cancelledBranch = git(cancelledTree, 'symbolic-ref', '--short', 'HEAD');
		store.cancelRunningOperations(cancelledId, 'operator stopped');

		// An unpublished terminal run: its accepted work must survive.
		const unpublished = terminalRun(store, repo, 'unpublished');

		// A private directory already gone must not block the identified disposal.
		rmSync(published.tree, { recursive: true, force: true });
		assert.equal(existsSync(published.tree), false);

		advance(40);
		assert.deepEqual(store.pruneRetentionDiagnostics(30).map(d => d.runId).sort(), [unpublished.runId].sort(), 'only the unpublished run is reported as retained');
		const pruned = store.prune(30);
		assert.ok(pruned >= 2, 'the published and cancelled runs are reclaimed');
		assert.equal(existsSync(unpublished.tree), true, 'unpublished accepted work survives');
		assert.equal(git(repo, 'branch', '--list', unpublished.branch).length > 0, true, 'its branch survives');
		assert.equal(git(repo, 'branch', '--list', published.branch), '', 'the published run branch is deleted');
		assert.equal(git(repo, 'branch', '--list', cancelledBranch), '', 'the cancelled run branch is deleted');
		assert.equal(git(repo, 'rev-parse', 'operator-unrelated'), unrelatedTip, 'the unrelated branch is untouched');
		assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'HEAD'), 'the operator checkout is untouched');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-013: a missing or moved run branch retains the record with a run-specific diagnostic', () => {
	const { dir, repo, dbPath, git, now, advance } = fixture();
	const store = new GraphStore({ dbPath, now });
	try {
		const missing = terminalRun(store, repo, 'missing-ref');
		assert.equal(store.publishBuild(missing.runId)!.state, 'applied');
		const moved = terminalRun(store, repo, 'moved-tip');
		assert.equal(store.publishBuild(moved.runId)!.state, 'applied');
		// Delete one run ref outright (it is checked out in a worktree, so the ref itself is removed);
		// move the other past its recorded proof tip.
		git(repo, 'update-ref', '-d', `refs/heads/${missing.branch}`);
		git(moved.tree, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'tip moved past the proof');
		advance(40);
		const diagnostics = store.pruneRetentionDiagnostics(30);
		const byRun = new Map(diagnostics.map(d => [d.runId, d.reason]));
		assert.ok(byRun.get(missing.runId)?.includes(missing.branch), 'the missing-ref run names its branch');
		assert.ok(byRun.get(moved.runId), 'the moved-tip run is reported');
		assert.equal(store.prune(30), 0, 'uncertain records are never reclaimed');
		assert.equal(existsSync(missing.tree), true, 'the worktree survives an uncertain proof');
		assert.equal(existsSync(moved.tree), true);
		assert.equal(git(repo, 'branch', '--list', moved.branch).length > 0, true, 'the moved branch is not deleted');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-013: a replaced source ref or an inaccessible repository retains the record', () => {
	const { dir, repo, dbPath, git, now, advance } = fixture();
	const store = new GraphStore({ dbPath, now });
	try {
		const replaced = terminalRun(store, repo, 'replaced-source');
		assert.equal(store.publishBuild(replaced.runId)!.state, 'applied');
		const inaccessible = terminalRun(store, repo, 'inaccessible');
		assert.equal(store.publishBuild(inaccessible.runId)!.state, 'applied');
		// Rewrite main so it no longer contains the published tip.
		git(repo, 'checkout', '-q', '--orphan', 'rewritten');
		git(repo, 'rm', '-rf', '-q', '.');
		writeFileSync(join(repo, 'unrelated'), 'unrelated');
		git(repo, 'add', 'unrelated');
		git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'rewritten');
		git(repo, 'branch', '-M', 'rewritten', 'main');
		advance(40);
		const replacedReason = store.pruneRetentionDiagnostics(30).find(d => d.runId === replaced.runId)?.reason;
		assert.ok(replacedReason, 'the replaced-source run is reported');
		assert.equal(store.prune(30), 0, 'a revoked proof never authorizes disposal');
		assert.equal(git(repo, 'branch', '--list', replaced.branch).length > 0, true);
		assert.equal(git(repo, 'branch', '--list', inaccessible.branch).length > 0, true);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
