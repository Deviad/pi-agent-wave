import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureAnswer } from './support/review-report.ts';
import { GraphStore } from '../store.ts';
import { renderStatus } from '../commands.ts';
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
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-gates-')));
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

/** A gate that examines the tip it was dispatched against; registration records that binding once. */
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

test('US-010: a gate with no accepted verdict blocks publication and status names it', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('missing-gate', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		plan(store, runId);
		implement(store, runId, tree, 'done');
		gate(store, runId, tree, 'review', 'PASS');
		gate(store, runId, tree, 'test', 'GREEN');
		// The audit worker is dispatched and settles, but no accepted verdict is recorded for it.
		const auditOp = store.next(runId).operations.find(o => o.node === 'audit')!;
		const audit = beginOp(store, runId, auditOp);
		const answer = store.retainRuntimeContent(Buffer.from('fixture\nVERDICT: PASS'));
		store.settleRuntimeAttempt({ attemptKey: audit.attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: audit.identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
		const tip = git(tree, 'rev-parse', 'HEAD');
		const gates = store.gateStatus(runId)!;
		assert.equal(gates.tip, tip);
		assert.deepEqual(gates.gates.map(g => [g.node, g.state]), [['review', 'fresh'], ['test', 'fresh'], ['audit', 'missing']]);
		assert.equal(store.buildPublication(runId), null, 'fresh review and test alone do not authorize publication');
		assert.throws(() => store.publishBuild(runId), /audit/, 'the blocking node is named');
		const status = renderStatus(store, runId);
		assert.match(status, /gates .*audit=missing/, 'status names the node and the missing value');
		assert.match(status, new RegExp(tip.slice(0, 12)), 'status names the current tip');
		assert.match(status, /fresh run required/, 'status names the next safe action');
		assert.equal(git(repo, 'status', '--porcelain'), '', 'nothing published');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-010: a stale review, test or audit each refuses publication even when the audit is fresh', () => {
	for (const staleNode of ['review', 'test', 'audit'] as const) {
		const { dir, repo, dbPath, git } = fixture();
		const store = new GraphStore({ dbPath });
		try {
			const { runId } = store.initRun(`stale-${staleNode}`, 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
			const tree = store.buildWorkspace(runId)!;
			plan(store, runId);
			implement(store, runId, tree, 'done');
			const examined = git(tree, 'rev-parse', 'HEAD');
			gate(store, runId, tree, 'review', 'PASS');
			gate(store, runId, tree, 'test', 'GREEN');
			gate(store, runId, tree, 'audit', 'PASS');
			assert.equal(store.buildPublication(runId)?.state, 'pending', 'a fresh chain publishes');
			// A real later change on the run branch moves the tip past the examined revision.
			writeFileSync(join(tree, 'later'), 'later acceptance');
			git(tree, 'add', 'later');
			git(tree, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'later acceptance');
			const tip = git(tree, 'rev-parse', 'HEAD');
			assert.notEqual(tip, examined);
			const gates = store.gateStatus(runId)!;
			assert.equal(gates.tip, tip);
			assert.deepEqual(gates.gates.map(g => g.state), ['stale', 'stale', 'stale']);
			assert.ok(gates.blockers.some(b => b.includes(staleNode) && b.includes(examined.slice(0, 12))), `${staleNode} blocker names its examined revision`);
			assert.equal(store.buildPublication(runId), null);
			assert.throws(() => store.publishBuild(runId), new RegExp(staleNode));
			const status = renderStatus(store, runId);
			assert.match(status, new RegExp(`${staleNode}=stale@${examined.slice(0, 12)}`));
			assert.match(status, /fresh run required/);
			assert.equal(store.getState(runId).status, 'terminal', 'the terminal graph is not reopened');
		} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
	}
});

test('US-010: a real failed test, accepted fix and fresh gates publish; old verdicts stay history without vetoing', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('fix-chain', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		plan(store, runId);
		implement(store, runId, tree, 'first');
		const firstTip = git(tree, 'rev-parse', 'HEAD');
		const oldReview = gate(store, runId, tree, 'review', 'PASS');
		const failedTest = gate(store, runId, tree, 'test', 'NOT_OK');
		assert.equal(store.getState(runId).currentNode, 'implement', 'the failed test sends the graph back to implement');
		implement(store, runId, tree, 'fixed');
		const fixedTip = git(tree, 'rev-parse', 'HEAD');
		assert.notEqual(fixedTip, firstTip);
		assert.equal(git(tree, 'show', 'HEAD:code'), 'fixed');
		gate(store, runId, tree, 'review', 'PASS');
		gate(store, runId, tree, 'test', 'GREEN');
		gate(store, runId, tree, 'audit', 'PASS');
		assert.equal(store.getState(runId).status, 'terminal');
		const gates = store.gateStatus(runId)!;
		assert.deepEqual(gates.gates.map(g => [g.node, g.state]), [['review', 'fresh'], ['test', 'fresh'], ['audit', 'fresh']]);
		assert.deepEqual(gates.blockers, [], 'the superseded verdicts do not veto the passing chain');
		// History is still readable: the earlier review PASS and the failed test remain recorded.
		const history = store.staleVerdicts(runId).map(v => v.attemptKey);
		assert.ok(history.includes(oldReview), 'the superseded review verdict stays visible as history');
		assert.ok(history.includes(failedTest), 'the failed test stays visible as history');
		assert.equal(store.buildPublication(runId)?.state, 'pending');
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied');
		assert.equal(git(repo, 'show', 'HEAD:code'), 'fixed', 'the fixed revision is what publishes');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
