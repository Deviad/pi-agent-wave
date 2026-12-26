import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphStore } from '../store.ts';
import { Database } from '../sqlite.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';

const model = 'openai-codex/gpt-5.6-sol';
const error = 'connection reset by provider';
const interrupted = { kind: 'interrupted', reason: error } as const;

function fixture(t: TestContext, workspaceModel: 'projection' | 'branch' = 'projection') {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'checkpoint-retry-')));
	const repo = join(root, 'repo');
	const store = new GraphStore({ dbPath: join(root, 'graph.db') });
	t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
	execFileSync('git', ['init', '-q', '-b', 'main', repo]);
	execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
	const { runId } = store.initRun('checkpoint', 'build', 'Implement', {
		input: { kind: 'model', model, reason: 'offline' },
		routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })),
	}, undefined, { dispatchWorkspaceRoot: repo, workspaceModel });
	store.buildWorkspace(runId);
	function register(operationId: string) {
		const op = store.getOperation(operationId);
		const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: BUILD_GRAPH.nodes.find(n => n.name === op.node)!.role,
			modelAttempt: op.model_attempt, transientAttempt: op.transient_attempts, selectedModel: model, agent: 'codex' });
		store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
		return identity.attemptKey;
	}
	const plan = register(store.next(runId).operations[0]!.id);
	store.settleRuntimeAttempt({ attemptKey: plan, outcome: { kind: 'exited', exitCode: 0 }, candidate: { kind: 'research', answer: store.retainRuntimeContent(Buffer.from('Plan')), sources: [] } });
	store.decideRuntimeCandidate({ attemptKey: plan, decision: 'accepted', reason: 'reviewed', payload: { slices: [{ id: 'one', name: 'one', task: 'Implement', ownedPaths: ['note.md'] }] } });
	const operationId = store.next(runId).operations[0]!.id;
	return { store, runId, operationId, begin: () => register(operationId), source: (key: string) => store.workspaceRecoverySource(runId, operationId, key) };
}

test('only the registered running replacement sees its direct interrupted predecessor after restart', t => {
	const { store, runId, operationId, begin, source } = fixture(t);
	const first = begin();
	assert.equal(source(first), null);
	store.settleRuntimeAttempt({ attemptKey: first, outcome: interrupted });
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	assert.equal(source(first), null);
	const second = begin();
	const reopened = new GraphStore({ dbPath: store.dbPath });
	t.after(() => reopened.close());
	const events = store.events(runId);
	assert.equal(reopened.workspaceRecoverySource(runId, operationId, second), first);
	assert.deepEqual(store.events(runId), events);
	assert.equal(store.workspaceRecoverySource('foreign', operationId, second), null);
	assert.equal(store.workspaceRecoverySource(runId, 'foreign', second), null);
	assert.equal(source(first), null);
	store.settleRuntimeAttempt({ attemptKey: second, outcome: interrupted });
	assert.equal(source(second), null);
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	const third = begin();
	assert.equal(source(third), second);
	const db = new Database(store.dbPath);
	try {
		db.query("DELETE FROM events WHERE operation_id=? AND type='retry' AND json_extract(payload_json,'$.previousAttemptKey')=?").run(operationId, second);
		assert.equal(source(third), null);
	} finally { db.close(); }
});

test('interruption with a retained candidate cannot supply checkpoint evidence', t => {
	const { store, runId, operationId, begin, source } = fixture(t);
	const answer = store.retainRuntimeContent(Buffer.from('Partial'));
	store.settleRuntimeAttempt({ attemptKey: begin(), outcome: interrupted, candidate: { kind: 'coding', answer, artifacts: [answer], baseRevision: 'base' } });
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	assert.equal(source(begin()), null);
});

test('current round and active state are required even with an intact retry edge', t => {
	const { store, runId, operationId, begin, source } = fixture(t);
	const first = begin();
	store.settleRuntimeAttempt({ attemptKey: first, outcome: interrupted });
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	const second = begin();
	assert.equal(source(second), first);
	const db = new Database(store.dbPath);
	try {
		db.query('UPDATE state SET round=round+1 WHERE run_id=?').run(runId);
		assert.equal(source(second), null);
		db.query("UPDATE state SET round=round-1, status='blocked' WHERE run_id=?").run(runId);
		assert.equal(source(second), null);
	} finally { db.close(); }
});

for (const outcome of [{ kind: 'failed', exitCode: 1, error }, { kind: 'exited', exitCode: 0 }] as const) {
	test(`no recovery from ${outcome.kind} even after legal retry`, t => {
		const { store, runId, operationId, begin, source } = fixture(t);
		store.settleRuntimeAttempt({ attemptKey: begin(), outcome });
		assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
		assert.equal(source(begin()), null);
	});
}

for (const excluded of ['branch', 'services', 'launch gap'] as const) {
	test(`no recovery for ${excluded}`, t => {
		const { store, runId, operationId, begin, source } = fixture(t, excluded === 'branch' ? 'branch' : 'projection');
		if (excluded === 'services') store.claimDispatch(runId, operationId, 0, 0, ['service']);
		store.settleRuntimeAttempt({ attemptKey: begin(), outcome: interrupted });
		assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
		if (excluded === 'launch gap') assert.ok(store.retryRuntimeAttempt({ runId, operationId, error, launched: { modelAttempt: 0, transientAttempt: 1 } }).retry);
		assert.equal(source(begin()), null);
	});
}
