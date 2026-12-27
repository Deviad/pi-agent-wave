import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { BUILD_GRAPH } from '../graph-core.ts';
import { GraphStore } from '../store.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { runRootFor, RUN_DIRECTORY_PREFIX } from '../lib/run-directory.ts';
import { captureReplayPin, replayGrant } from '../lib/adaptive/replay-grant.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const model = 'openai-codex/gpt-5.6-sol';

function fixture(t: TestContext, elapsed = 1200, services: string[] = [], startup = 0, verified = true) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'replay-grant-')));
	const dbPath = join(root, 'graph.db');
	let now = Date.UTC(2026, 0, 1);
	const store = new GraphStore({ dbPath, now: () => new Date(now) });
	const db = new DatabaseSync(dbPath);
	t.after(() => { db.close(); store.close(); rmSync(root, { recursive: true }); });
	const { runId } = store.initRun('grant', 'build', 'offline', {
		input: { kind: 'model', model, reason: 'offline' },
		routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact', chain: [model], thinking: 'high', session: true,
			capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })),
	}, undefined, { supervisorSessionId: 'owner' });
	// Seed repository scope without a checkout or Git writes. Runtime registration and retry use the real store.
	db.prepare('UPDATE runs SET dispatch_workspace_root=? WHERE id=?').run(root, runId);
	db.prepare("UPDATE operations SET node='implement', slice_id='timer', read_only=0, owned_paths_json='[\"timer.py\"]' WHERE run_id=?").run(runId);
	db.prepare("UPDATE state SET current_node='implement' WHERE run_id=?").run(runId);
	const op = store.operations(runId, true)[0]!;
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: 'implementer', modelAttempt: 0,
		transientAttempt: 0, selectedModel: model, agent: 'codex' });
	const { attemptKey, sessionName } = identity;
	const attempt = hash(attemptKey);
	const evidence = join(root, 'evidence', runId);
	const directory = join(evidence, `adaptive-${attempt}`);
	const ledger = join(directory, 'adaptive', 'ledger');
	const binding = hash('binding');
	const receipt = JSON.stringify({ binding, previous: binding, record: { kind: 'verified', step: 'first', checks: { status: {} } } });
	const record = JSON.stringify({ binding, previous: verified ? hash(receipt) : binding, record: { kind: 'debit' } });
	const head = hash(record);
	const privateRun = join(runRootFor(dbPath), `${RUN_DIRECTORY_PREFIX}test`);
	const cancel = join(privateRun, 'acpx', 'worker', 'cancel-acpx.sh');
	const proof = join(evidence, 'cleanup-worker.json');
	const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	function settle(beforeRetention = false) {
		const runDirectory = beforeRetention ? privateRun : undefined;
		if (runDirectory) mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
		store.claimDispatch(runId, op.id, 0, 0, services, true);
		now += startup;
		const policyDigest = store.policy(runId).digest;
		const agentId = store.registerAgent({ runId, name: 'worker', node: op.node, role: 'implementer', transport: 'headless', runDirectory,
			policyDigest, selectedModel: model, modelAttempt: 0, currentTask: op.task, acpAgent: identity.agent,
			acpxRecordId: sessionName, acpxSessionId: sessionName, acpxState: 'alive', acpxAttemptKey: attemptKey,
			agentFsSessionId: sessionName, agentFsDbPath: join(root, 'delta.db'), acpxCancelScript: cancel });
		store.beginRuntimeAttempt({ identity, agentId, sessionId: sessionName, requestId: null, policyDigest });
		mkdirSync(ledger, { recursive: true, mode: 0o700 });
		save(join(directory, 'vm.json'), { attempt: attemptKey, model, graphNode: 'implement', readOnly: false,
			workflow: { graph: 'build' }, owned: ['timer.py'], adaptive: { run: runId, operation: op.id,
			automatic: { version: 2, recovery: true, binding: hash('plan'), slice: 'timer' } } });
		save(join(ledger, 'head'), head);
		if (verified) writeFileSync(join(ledger, hash(receipt)), receipt, { mode: 0o600 });
		writeFileSync(join(ledger, head), record, { mode: 0o600 });
		const outcome = { kind: 'failed' as const, exitCode: null, error: 'worker timeout' };
		const settlement = { resultContract: 'runtime-v1', attemptKey, outcome };
		const audit = { schemaVersion: 1, agent: 'worker', attemptKey, settlementSha256: hash(JSON.stringify(settlement)),
			sessionClosureEvidence: 'close-proved', tabAbsent: true, paneAbsent: true, agentAbsent: true, queueOwnerAbsent: true,
			acpxSessionFilesAbsent: true, providerLinksAbsent: true, reportRepairChildAbsent: true, attemptDirectoryAbsent: true,
			ownedProcessesAbsent: true, sessionClosed: true };
		const publish = (dir: string) => {
			save(join(dir, 'runtime-settlement-worker.json'), settlement);
			save(join(dir, 'cleanup-worker.json'), audit);
		};
		publish(runDirectory ?? evidence);
		now += elapsed;
		store.settleRuntimeAttempt({ attemptKey, outcome });
		const pin = captureReplayPin(store, attemptKey);
		if (runDirectory) publish(evidence);
		const settled = store.events(runId).find(event => event.type === 'runtime_attempt_settled');
		assert.ok(settled);
		assert.equal(JSON.parse(settled.payload_json).replayPin, pin);
		return pin;
	}
	function retry() {
		const result = store.retryRuntimeAttempt({ runId, operationId: op.id });
		assert.ok(result.retry);
		now += result.retry.delayMs;
		return store.getOperation(op.id);
	}
	function preflight(fault?: 'missing' | 'registered' | 'foreign') {
		const current = store.getOperation(op.id);
		const launched = { modelAttempt: current.model_attempt, transientAttempt: current.transient_attempts };
		store.claimDispatch(runId, op.id, launched.modelAttempt, launched.transientAttempt, [], true);
		mkdirSync(privateRun, {recursive:true, mode:0o700});
		save(join(privateRun, 'state.json'), { transport: 'headless', run_label: fault === 'foreign' ? 'other' : `${runId}-${op.id}`,
			resources: fault === 'registered' ? [{worker_pid: null}] : [] });
		const input = { runId, operationId:op.id, error:'worker preflight: missing credential', launched };
		const result = fault === 'missing' ? store.retryRuntimeAttempt(input) : store.retryPreflight(input, privateRun);
		assert.ok(result.retry);
		now += result.retry.delayMs;
		return store.getOperation(op.id);
	}
	return { store, op, db, settle, retry, preflight, ledger, proof, cancel, save, expected: { directory, attempt, head, elapsedMs: elapsed + startup } };
}

test('A20: interrupt before any verified step settles without a replay pin', t => {
	const f = fixture(t, 700, [], 0, false);
	assert.equal(f.settle(), undefined);
	assert.equal(f.store.getOperation(f.op.id).transient_attempts, 0);
});

test('A20: replay debits the entire interval from the launcher claim, not registration', t => {
	const f = fixture(t, 700, [], 450);
	assert.ok(f.settle());
	assert.deepEqual(replayGrant(f.store, f.retry(), true), f.expected);
	assert.equal(fixture(t, 700, [], -50).settle(), undefined);
});

test('A24: a proven preflight refusal can retry without a replay grant or recovery permission', t => {
	const f = fixture(t);
	assert.equal(replayGrant(f.store, f.preflight(), false), undefined);
	assert.equal(replayGrant(f.store, f.preflight(), false), undefined);
});

for (const fault of ['registered', 'foreign', 'missing'] as const) test(`A24: refuse ambiguous preflight: ${fault}`, t => {
	const f = fixture(t);
	assert.throws(() => replayGrant(f.store, f.preflight(fault), true), /adaptive_replay/);
});

test('A17: settlement pins private archive once; retry uses the pin and charges graph time', t => {
	const f = fixture(t);
	assert.equal(replayGrant(f.store, f.op, false), undefined);
	assert.ok(f.settle(true));
	const retry = f.retry();
	assert.deepEqual(replayGrant(f.store, retry, true), f.expected);
	assert.throws(() => replayGrant(f.store, f.op, true));
	assert.throws(() => replayGrant(f.store, retry, false));
	const changed = hash(JSON.stringify({ kind: 'changed' }));
	f.save(join(f.ledger, changed), { kind: 'changed' });
	f.save(join(f.ledger, 'head'), changed);
	assert.throws(() => replayGrant(f.store, retry, true), /retained evidence/);
});

test('A20: absence of a retained settlement pin never funds a fresh attempt', t => {
	const f = fixture(t);
	f.settle();
	f.db.prepare("UPDATE events SET payload_json=json_remove(payload_json,'$.replayPin') WHERE type='runtime_attempt_settled'").run();
	const op = f.retry();
	assert.throws(() => replayGrant(f.store, op, true), /no settlement pin/);
});

for (const fault of ['cleanup', 'unsafe directory', 'active attempt', 'ledger', 'no charge', 'services', 'repeated', 'missing prior']) {
	test(`A20: refuse ${fault}`, t => {
		const f = fixture(t, fault === 'no charge' ? 0 : 500, fault === 'services' ? ['service'] : []);
		const pin = f.settle();
		if (fault === 'no charge' || fault === 'services') assert.equal(pin, undefined);
		else assert.ok(pin);
		let op = f.retry();
		if (fault === 'cleanup') f.save(f.proof, { sessionClosed: false });
		if (fault === 'unsafe directory') chmodSync(f.ledger, 0o755);
		if (fault === 'active attempt') mkdirSync(join(f.cancel, '..'), { recursive: true });
		if (fault === 'ledger') f.save(join(f.ledger, f.expected.head), {});
		if (fault === 'repeated') {
			f.db.prepare('UPDATE operations SET transient_attempts=2 WHERE id=?').run(op.id);
			op = f.store.getOperation(op.id);
		}
		if (fault === 'missing prior') t.mock.method(f.store, 'priorAutomaticAttempt', () => undefined);
		assert.throws(() => replayGrant(f.store, op, true), /adaptive_replay/);
	});
}
