import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { workspaceLink } from '../lib/workspace-link.ts';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GraphStore } from '../store.ts';
import { Database } from '../sqlite.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';

const model = 'openai-codex/gpt-5.6-sol';
const error = 'connection reset by provider';
const interrupted = { kind: 'interrupted', reason: error } as const;

function fixture(t: TestContext, workspaceModel: 'projection' | 'branch' = 'projection', readable = false) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'checkpoint-retry-')));
	const repo = join(root, 'repo');
	const store = new GraphStore({ dbPath: join(root, 'graph.db') });
	t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
	execFileSync('git', ['init', '-q', '-b', 'main', repo]);
	execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
	const sourcePath = join(root, 'fixture');
	if (readable) writeFileSync(sourcePath, 'fixture');
	const inputs = readable ? [{ name: 'fixture', sourcePath, modelReadable: true, ...store.retainRuntimeContent(readFileSync(sourcePath)) }] : [];
	const { runId } = store.initRun('checkpoint', 'build', 'Implement', {
		input: { kind: 'model', model, reason: 'offline' },
		routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })),
	}, undefined, { dispatchWorkspaceRoot: repo, workspaceModel, inputs, adaptiveBuild: { version: 2, mode: 'off' }, implementationSpec: false });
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

const grant = (attemptKey: string) => ({ attemptKey, workspaceTools: true });
const probe = join(import.meta.dirname, 'support/vm/workspace_link_probe.py');

function seal(attempt: string, journal: string) {
	return execFileSync('python3', ['-B', probe, 'retain', attempt, journal], { encoding: 'utf8' }).trim();
}

test('a grant cannot substitute for an approved readable input', t => {
	const { store, runId, operationId, begin } = fixture(t);
	const first = begin();
	assert.equal(workspaceLink(store, runId, operationId, first, grant(first)), null);
});

test('supervisor callbacks require a registered, separately granted attempt and private journal', t => {
	const { store, runId, operationId, begin } = fixture(t, 'projection', true);
	const bind = (key: string, permission?: ReturnType<typeof grant>) => workspaceLink(store, runId, operationId, key, permission);
	assert.equal(bind('unknown', grant('unknown')), null);
	const first = begin();
	assert.equal(bind(first), null);
	assert.equal(bind(first, { attemptKey: first, workspaceTools: false }), null);
	const link = bind(first, grant(first));
	assert.ok(link);
	assert.equal(link.previous(first), null);
	assert.equal(statSync(dirname(link.journal)).mode & 0o777, 0o700);
	const head = seal(first, link.journal);
	assert.throws(() => link.publish('foreign', head));
	link.publish(first, head);
	store.settleRuntimeAttempt({ attemptKey: first, outcome: interrupted });
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	assert.throws(() => link.publish(first, head));
	const second = begin();
	assert.equal(bind(second, grant(first)), null);
	const next = bind(second, grant(second));
	assert.ok(next);
	assert.notEqual(next.journal, link.journal);
	assert.equal(next.previous(first), null);
	assert.deepEqual(next.previous(second), { sourceAttemptKey: first, head, journal: link.journal });
	rmSync(link.journal, { recursive: true });
	assert.equal(next.previous(second), null);
	symlinkSync(dirname(link.journal), link.journal);
	assert.equal(next.previous(second), null);
	rmSync(link.journal);
	mkdirSync(link.journal, { mode: 0o700 });
	store.settleRuntimeAttempt({ attemptKey: second, outcome: interrupted });
	assert.equal(next.previous(second), null);
});

const guest = { skip: !process.env.WAVE_TEST_IMAGE_DIR };

test('Python seal and clean guest recovery across a registered GraphStore retry', guest, t => retryProbe(t, 'recover'));
test('revoking the replacement after guest verification blocks recovery despite a valid graph pin', guest, t => retryProbe(t, 'revoke'));

async function retryProbe(t: TestContext, action: 'recover' | 'revoke') {
	const { store, runId, operationId, begin } = fixture(t, 'projection', true);
	const first = begin();
	const link = workspaceLink(store, runId, operationId, first, grant(first));
	assert.ok(link);
	const head = seal(first, link.journal);
	link.publish(first, head);
	store.settleRuntimeAttempt({ attemptKey: first, outcome: interrupted });
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	const second = begin();
	const next = workspaceLink(store, runId, operationId, second, grant(second));
	assert.ok(next);
	const events = store.events(runId);
	const child = spawn('python3', ['-B', probe, action, second, next.journal], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 120000 });
	const closed = once(child, 'close');
	const lines = createInterface({ input: child.stdout });
	const outcomes: string[] = [];
	try {
		for await (const line of lines) {
			if (line.startsWith('sealed:')) {
				assert.equal(action, 'recover');
				next.publish(second, line.slice('sealed:'.length));
				outcomes.push('sealed');
			} else if (line === 'restored' || line === 'revoked') outcomes.push(line);
			else {
				assert.equal(line, second);
				child.stdin.write(`${JSON.stringify(next.previous(line))}\n`);
			}
		}
		assert.deepEqual(await closed, [0, null]);
		assert.deepEqual(outcomes, action === 'recover' ? ['sealed', 'restored'] : ['revoked']);
		if (action === 'revoke') assert.throws(() => statSync(next.journal), { code: 'ENOENT' });
		assert.equal(next.previous(second)?.head, head);
	} finally { child.kill(); }
	assert.deepEqual(store.events(runId), events);
	assert.equal(store.runtimeAttempt(second).candidate, null);
	assert.equal(store.runtimeAttempt(second).decision, null);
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

test('supervisor head survives restart only for the registered direct replacement', t => {
	const { store, runId, operationId, begin } = fixture(t);
	const first = begin();
	const head = createHash('sha256').update('independent observation').digest('hex');
	const retain = (digest: string) => store.retainWorkspacePin(runId, operationId, first, digest);
	assert.throws(() => retain('bad'), /digest/);
	assert.throws(() => store.retainWorkspacePin('foreign', operationId, first, head), /source/);
	retain(head);
	retain(head);
	assert.throws(() => retain('0'.repeat(64)), /conflict/);
	assert.equal(store.workspaceRecoveryPin(runId, operationId, first), null);
	store.settleRuntimeAttempt({ attemptKey: first, outcome: interrupted });
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	assert.equal(store.workspaceRecoveryPin(runId, operationId, first), null);
	assert.throws(() => retain(head), /source/);
	const second = begin();
	const reopened = new GraphStore({ dbPath: store.dbPath });
	t.after(() => reopened.close());
	const lookup = () => reopened.workspaceRecoveryPin(runId, operationId, second);
	const events = store.events(runId);
	assert.deepEqual(lookup(), { sourceAttemptKey: first, head });
	assert.equal(reopened.workspaceRecoveryPin(runId, 'foreign', second), null);
	assert.deepEqual(store.events(runId), events);
	assert.equal(store.runtimeAttempt(second).candidate, null);
	store.settleRuntimeAttempt({ attemptKey: second, outcome: interrupted });
	assert.equal(lookup(), null);
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	const third = begin();
	assert.equal(store.workspaceRecoverySource(runId, operationId, third), second);
	assert.equal(store.workspaceRecoveryPin(runId, operationId, third), null);
});

test('pin evidence is private and fails closed on tampering or symlink substitution', t => {
	const { store, runId, operationId, begin } = fixture(t);
	const first = begin();
	const head = 'a'.repeat(64);
	store.settleRuntimeAttempt({ attemptKey: first, outcome: interrupted });
	store.retainWorkspacePin(runId, operationId, first, head);
	assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
	const second = begin();
	const lookup = () => store.workspaceRecoveryPin(runId, operationId, second);
	assert.equal(lookup()?.head, head);
	const dir = join(dirname(store.dbPath), 'evidence', runId);
	const path = join(dir, readdirSync(dir).find(name => name.startsWith('workspace-pin-'))!);
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.equal(statSync(path).mode & 0o777, 0o400);
	chmodSync(dir, 0o755);
	assert.equal(lookup(), null);
	chmodSync(dir, 0o700);
	const bytes = readFileSync(path, 'utf8');
	chmodSync(path, 0o600);
	assert.equal(lookup(), null);
	writeFileSync(path, `${bytes}extra`);
	chmodSync(path, 0o400);
	assert.equal(lookup(), null);
	chmodSync(path, 0o600);
	writeFileSync(path, bytes.replace(head, 'b'.repeat(64)));
	chmodSync(path, 0o400);
	assert.equal(lookup(), null);
	rmSync(path);
	writeFileSync(`${path}.copy`, bytes, { mode: 0o400 });
	symlinkSync(`${path}.copy`, path);
	assert.equal(lookup(), null);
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
		const first = begin();
		const retain = () => store.retainWorkspacePin(runId, operationId, first, 'a'.repeat(64));
		if (excluded === 'launch gap') retain();
		else assert.throws(retain, /source/);
		store.settleRuntimeAttempt({ attemptKey: first, outcome: interrupted });
		assert.ok(store.retryRuntimeAttempt({ runId, operationId }).retry);
		if (excluded === 'launch gap') assert.ok(store.retryRuntimeAttempt({ runId, operationId, error, launched: { modelAttempt: 0, transientAttempt: 1 } }).retry);
		assert.equal(source(begin()), null);
	});
}
