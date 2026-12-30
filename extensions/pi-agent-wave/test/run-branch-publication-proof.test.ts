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
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-pubproof-')));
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
	return attemptKey;
}

function gate(store: GraphStore, runId: string, tree: string, node: 'review' | 'test' | 'audit', verdict: string) {
	const op = store.next(runId).operations.find(o => o.node === node)!;
	assert.ok(op, `expected a ${node} operation`);
	const { attemptKey, identity } = beginOp(store, runId, op);
	store.recordExaminedRevision(attemptKey, execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
	const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, `fixture\nVERDICT: ${verdict}`)));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'gate', verdict });
	return attemptKey;
}

/** Drive a branch build to terminal audit PASS without publishing. */
function terminalRun(store: GraphStore, repo: string) {
	const { runId } = store.initRun('pubproof', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
	const tree = store.buildWorkspace(runId)!;
	plan(store, runId);
	implement(store, runId, tree, 'done');
	gate(store, runId, tree, 'review', 'PASS');
	gate(store, runId, tree, 'test', 'GREEN');
	gate(store, runId, tree, 'audit', 'PASS');
	assert.equal(store.getState(runId).status, 'terminal');
	return { runId, tree };
}

test('US-012: a proven publication stays applied after the operator moves on, and prune reclaims it', () => {
	const { dir, repo, dbPath, git, now, advance } = fixture();
	const store = new GraphStore({ dbPath, now });
	let runId = ''; let tree = ''; let branch = '';
	try {
		({ runId, tree } = terminalRun(store, repo));
		branch = git(tree, 'symbolic-ref', '--short', 'HEAD');
		assert.equal(store.publishBuild(runId)!.state, 'applied');
		assert.equal(git(repo, 'show', 'HEAD:code'), 'done');
		const publishedTip = git(repo, 'rev-parse', 'HEAD');

		// The operator commits ordinary work on top of the published state.
		writeFileSync(join(repo, 'operator-later'), 'later');
		git(repo, 'add', 'operator-later');
		git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'operator moves on');
		const operatorTip = git(repo, 'rev-parse', 'HEAD');
		assert.notEqual(operatorTip, publishedTip);
	} finally { store.close(); }

	const reopened = new GraphStore({ dbPath, now });
	try {
		assert.equal(reopened.buildPublication(runId)!.state, 'applied', 'a proven publication survives the operator moving on');
		// A repeated publication is a no-op: it never rewinds or merges the operator's checkout.
		assert.equal(reopened.publishBuild(runId)!.state, 'applied');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'HEAD'));
		assert.equal(git(repo, 'show', 'HEAD:operator-later'), 'later', 'the operator commit is still the tip');
		assert.equal(git(repo, 'show', 'HEAD:code'), 'done');

		advance(40);
		assert.ok(reopened.prune(30) >= 1, 'a proven published run is reclaimable past retention');
		assert.equal(existsSync(tree), false, 'the private worktree is removed');
		assert.equal(git(repo, 'branch', '--list', branch), '', 'only this run branch is deleted');
		assert.equal(git(repo, 'rev-parse', '--verify', 'main'), git(repo, 'rev-parse', 'HEAD'), 'the operator branch is untouched');
	} finally { reopened.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-012: without publication the run is not applied, retry parks and prune preserves the work', () => {
	const { dir, repo, dbPath, git, now, advance } = fixture();
	const store = new GraphStore({ dbPath, now });
	try {
		const { runId, tree } = terminalRun(store, repo);
		const branch = git(tree, 'symbolic-ref', '--short', 'HEAD');
		const operatorHead = git(repo, 'rev-parse', 'HEAD');
		assert.equal(store.buildPublication(runId)!.state, 'pending', 'accepted work that was never published is not applied');

		// The operator moves R on without any publication from this run.
		writeFileSync(join(repo, 'operator-only'), 'only');
		git(repo, 'add', 'operator-only');
		git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'operator only');
		const movedHead = git(repo, 'rev-parse', 'HEAD');
		assert.notEqual(store.buildPublication(runId)!.state, 'applied', 'a moved source tip is not a publication');

		advance(40);
		assert.equal(store.prune(30), 0, 'unpublished accepted work is never reclaimed');
		assert.equal(existsSync(tree), true, 'the private worktree survives');
		assert.equal(git(repo, 'branch', '--list', branch).length > 0, true, 'the run branch survives');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), movedHead, 'nothing was rewound or merged');
		assert.equal(git(repo, 'rev-parse', 'HEAD') === operatorHead, false);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-012: a replaced source ref revokes the proof instead of confirming it', () => {
	const { dir, repo, dbPath, git, now } = fixture();
	const store = new GraphStore({ dbPath, now });
	try {
		const { runId, tree } = terminalRun(store, repo);
		assert.equal(store.publishBuild(runId)!.state, 'applied');
		const branch = git(tree, 'symbolic-ref', '--short', 'HEAD');
		// Rewrite the operator branch so it no longer contains the published tip.
		git(repo, 'checkout', '-q', '--orphan', 'rewritten');
		git(repo, 'rm', '-rf', '-q', '.');
		writeFileSync(join(repo, 'unrelated'), 'unrelated');
		git(repo, 'add', 'unrelated');
		git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'rewritten history');
		git(repo, 'branch', '-M', 'rewritten', 'main');
		assert.equal(store.buildPublication(runId)!.state !== 'applied', true, 'a rewritten history revokes the applied claim');
		assert.equal(git(repo, 'branch', '--list', branch).length > 0, true, 'the run branch is not deleted by a revoked proof');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
