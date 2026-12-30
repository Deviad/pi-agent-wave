import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exampleReport, fixtureAnswer } from './support/review-report.ts';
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
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-e2e-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'code'), 'base');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	let clock = new Date('2026-01-01T00:00:00.000Z');
	return { dir, repo, dbPath, git, now: () => clock, advance: (days: number) => { clock = new Date(clock.getTime() + days * 86_400_000); } };
}

test('independent review cannot accept a bare revision and PASS', () => {
	const { dir, repo, dbPath } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		writeFileSync(join(repo, 'code'), 'changed');
		const { runId } = store.initRun('review', 'build', 'inspect code', POLICY, undefined, { dispatchWorkspaceRoot: repo, reviewPaths: ['code'], evidenceOnly: true });
		const { attemptKey, identity } = beginOp(store, runId, store.next(runId).operations[0]!);
		const answer = store.retainRuntimeContent(Buffer.from(`REVISION: ${store.review(runId)!.revision}\nVERDICT: PASS`));
		store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
		assert.throws(() => store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'gate', verdict: 'PASS' }), /review_report/);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const design of [true, false]) test(`independent evidence-only ${design ? 'design' : 'incomplete implementation'} closes its revision`, () => {
	const { dir, repo, dbPath } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		writeFileSync(join(repo, 'code'), design ? 'Design: preserve empty input' : 'return input');
		const { runId } = store.initRun('review', 'build', 'Preserve empty input', POLICY, undefined, { dispatchWorkspaceRoot: repo, reviewPaths: ['code'], evidenceOnly: true });
		const op = store.next(runId).operations[0]!;
		const { attemptKey, identity } = beginOp(store, runId, op);
		const context = store.reviewerContext(runId, op.id, attemptKey)!;
		const report = exampleReport(context, design ? 'clean' : 'gap');
		const verdict = design ? 'PASS' : 'FAIL';
		const answer = store.retainRuntimeContent(Buffer.from(`${JSON.stringify(report)}\nREVISION: ${context.revision}\nVERDICT: ${verdict}`));
		store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
		const result = store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'checked selected evidence', verdict });
		assert.equal(result.state.status, 'terminal');
		assert.equal(store.reviewStatus(runId)?.verdict, verdict);
		assert.equal(store.operations(runId).length, 1);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

type Op = ReturnType<GraphStore['next']>['operations'][number];

function beginOp(store: GraphStore, runId: string, op: Op) {
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { op, attemptKey: identity.attemptKey, identity };
}

function research(store: GraphStore, runId: string, op: Op, verdict?: string) {
	const { attemptKey, identity } = beginOp(store, runId, op);
	const answer = store.retainRuntimeContent(Buffer.from(verdict ? `fixture\nVERDICT: ${verdict}` : 'fixture'));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	return attemptKey;
}

function plan(store: GraphStore, runId: string, slices: { id: string; name: string; task: string; ownedPaths: string[] }[]) {
	const op = store.next(runId).operations.find(o => o.node === 'thinker_plan')!;
	const attemptKey = research(store, runId, op);
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'planned', payload: { slices } });
}

/** One accepted, applied implementation writing `edits` from the current branch tip. */
function implement(store: GraphStore, runId: string, tree: string, edits: Record<string, string>, ownedPaths: string[]) {
	const op = store.next(runId).operations.find(o => o.node === 'implement' && (JSON.parse(o.owned_paths_json) as string[]).some(p => ownedPaths.includes(p)))!;
	assert.ok(op, 'expected an implement operation owning the requested paths');
	const { attemptKey, identity } = beginOp(store, runId, op);
	const baseRevision = execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
	const input = { baseDir: tree, baseRevision, attemptKey, ownedPaths };
	const staged = stageVmDelta(input, { ...input, edits }, new RuntimeContentStore(store.dbPath));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
	store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'verified' });
	return attemptKey;
}

function gate(store: GraphStore, runId: string, tree: string, node: 'review' | 'test' | 'audit', verdict: string) {
	const op = store.next(runId).operations.find(o => o.node === node)!;
	assert.ok(op, `expected a ${node} operation`);
	const { attemptKey, identity } = beginOp(store, runId, op);
	// The worker records what it examined while running; settlement then freezes it.
	store.recordExaminedRevision(attemptKey, execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
	const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, `fixture\nVERDICT: ${verdict}`)));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'gate', verdict });
	return attemptKey;
}

test('US-016: end-to-end branch build — dirty baseline, parallel work, failed test, fix, fresh gates, park, publish, prune', () => {
	const { dir, repo, dbPath, git, now, advance } = fixture();
	// The operator's in-progress work: a dirty tracked file and an untracked input.
	writeFileSync(join(repo, 'code'), 'draft');
	writeFileSync(join(repo, 'notes.txt'), 'operator notes');
	const store = new GraphStore({ dbPath, now });
	let runId = ''; let tree = ''; let branch = '';
	try {
		({ runId } = store.initRun('e2e-branch', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false}));
		tree = store.buildWorkspace(runId)!;
		branch = git(tree, 'symbolic-ref', '--short', 'HEAD');
		// The baseline adopted both the dirty tracked file and the untracked input.
		assert.equal(git(tree, 'show', 'HEAD:code'), 'draft');
		assert.equal(git(tree, 'show', 'HEAD:notes.txt'), 'operator notes');

		plan(store, runId, [
			{ id: 'front', name: 'frontend', task: 'frontend', ownedPaths: ['frontend'] },
			{ id: 'back', name: 'backend', task: 'backend', ownedPaths: ['backend'] },
		]);
		// Two disjoint implementations from the same base, both accepted and applied.
		implement(store, runId, tree, { frontend: 'ui' }, ['frontend']);
		implement(store, runId, tree, { backend: 'api' }, ['backend']);
		assert.equal(git(tree, 'show', 'HEAD:frontend'), 'ui');
		assert.equal(git(tree, 'show', 'HEAD:backend'), 'api');
		assert.equal(git(tree, 'show', 'HEAD:code'), 'draft', 'the adopted dirty file is still the baseline content');

		// A real failed test sends the graph back to implement; the fix is accepted.
		gate(store, runId, tree, 'review', 'PASS');
		const failedTest = gate(store, runId, tree, 'test', 'NOT_OK');
		assert.equal(store.getState(runId).status !== 'terminal', true, 'a failed test does not terminate the run');
		// The failed test opens a new round for the whole fan-out; both writers report again.
		implement(store, runId, tree, { frontend: 'ui' }, ['frontend']);
		implement(store, runId, tree, { backend: 'api-fixed' }, ['backend']);
		gate(store, runId, tree, 'review', 'PASS');
		gate(store, runId, tree, 'test', 'GREEN');
		gate(store, runId, tree, 'audit', 'PASS');
		assert.equal(store.getState(runId).status, 'terminal');
		assert.ok(store.staleVerdicts(runId).some(v => v.attemptKey === failedTest), 'the failed verdict stays visible as history');
		assert.deepEqual(store.gateStatus(runId)!.gates.map(g => g.state), ['fresh', 'fresh', 'fresh']);

		// The operator switches away: publication parks without touching anything.
		const operatorHead = git(repo, 'rev-parse', 'HEAD');
		git(repo, 'checkout', '-q', '-b', 'release');
		assert.equal(store.publishBuild(runId)!.state, 'needs_reconciliation');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), operatorHead, 'nothing published while switched away');
		assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'release');

		// Switching back lets the same accepted audit publish; no second decision is needed.
		git(repo, 'checkout', '-q', 'main');
		assert.equal(store.publishBuild(runId)!.state, 'applied');
		assert.equal(git(repo, 'show', 'HEAD:frontend'), 'ui');
		assert.equal(git(repo, 'show', 'HEAD:backend'), 'api-fixed');
		assert.equal(git(repo, 'show', 'HEAD:code'), 'draft');
		assert.equal(git(repo, 'show', 'HEAD:notes.txt'), 'operator notes');
		assert.equal(git(repo, 'status', '--porcelain'), '', 'the adopted local state is committed, not left dirty');

		// A repeated publication after the operator moves on is a no-op.
		writeFileSync(join(repo, 'later'), 'later');
		git(repo, 'add', 'later');
		git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'operator moves on');
		assert.equal(store.publishBuild(runId)!.state, 'applied');
		assert.equal(git(repo, 'show', 'HEAD:later'), 'later');
	} finally { store.close(); }

	const reopened = new GraphStore({ dbPath, now });
	try {
		assert.equal(reopened.buildPublication(runId)!.state, 'applied', 'the proof survives reopen');
		advance(40);
		assert.ok(reopened.prune(30) >= 1, 'the proven published run is reclaimable');
		assert.equal(existsSync(tree), false, 'the private worktree is removed');
		assert.equal(git(repo, 'branch', '--list', branch), '', 'only the run branch is deleted');
		assert.equal(git(repo, 'show', 'HEAD:backend'), 'api-fixed', 'published work survives prune');
		assert.equal(git(repo, 'branch', '--list', 'release').length > 0, true, 'the operator branch is untouched');
	} finally { reopened.close(); rmSync(dir, { recursive: true, force: true }); }
});
