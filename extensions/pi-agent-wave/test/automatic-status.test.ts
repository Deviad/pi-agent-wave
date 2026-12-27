import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { renderStatus } from '../commands.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { automaticView, type AutomaticFacts } from '../lib/adaptive/automatic-view.ts';
import { GraphStore } from '../store.ts';

const model = 'openai-codex/gpt-5.6-sol';

function fixture(t: TestContext, optOut = false) {
	const home = mkdtempSync(join(tmpdir(), 'automatic-status-'));
	const dbPath = join(home, 'graph.db');
	const previous = process.env;
	process.env = { PATH: previous.PATH, HOME: home, PI_CODING_AGENT_DIR: home, DELEGATE_GRAPH_DB: dbPath };
	const store = new GraphStore({ dbPath });
	t.after(() => { store.close(); process.env = previous; rmSync(home, { recursive: true, force: true }); });
	const { runId } = store.initRun('demo', 'build', 'Plan', {
		input: { kind: 'model', model, reason: 'test' },
		routes: [{ role: 'thinker', tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null }],
	}, undefined, optOut ? { adaptiveBuild: { version: 2, mode: 'off' } } : {});
	const operation = store.next(runId).operations[0];
	const status = (audience: 'model' | 'display' = 'display') => renderStatus(store, runId, { audience, processes: () => [] });
	return { home, store, runId, operation, status };
}

test('status shows frozen opt-out before registration and after the last operation without advancing', t => {
	const { store, runId, operation, status } = fixture(t, true);
	const before = store.operations(runId);
	const expected = automaticView(store.automaticView(runId, operation.id));
	assert.ok(expected && status().includes(`${operation.id} | ${expected}`));
	assert.equal(status(), status('model'));
	assert.deepEqual(store.operations(runId), before);
	const next = store.next(runId);
	t.mock.method(store, 'next', () => ({ ...next, operations: [] }));
	assert.ok(status().includes(expected));
});

test('historical status adds no plan', t => {
	const { store, status } = fixture(t);
	t.mock.method(store, 'automaticView', () => undefined);
	assert.doesNotMatch(status(), /pending approval/);
});

test('only display adds matching live counters to the operation plan', t => {
	const { home, store, runId, operation, status } = fixture(t);
	const facts: AutomaticFacts = { mode: 'auto', reason: 'compatible', storyId: 'us-013', steps: ['red', 'green'], pending: 2, recovery: 'reverify' };
	t.mock.method(store, 'automaticView', (run: string, id?: string) => run === runId && id === operation.id ? facts : undefined);
	const name = 'dg-thinker';
	const runDirectory = join(home, 'runs', 'delegate-graph-herdr-progress');
	const dir = join(runDirectory, 'acpx', name);
	mkdirSync(dir, { recursive: true });
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: operation.id, role: 'thinker', modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
	const agentId = store.registerAgent({ runId, runDirectory, name, node: operation.node, role: 'thinker', transport: 'headless',
		selectedModel: model, modelAttempt: 0, currentTask: operation.task, acpAgent: identity.agent, acpxRecordId: 'record',
		acpxSessionId: 'session', acpxState: 'alive', acpxAttemptKey: identity.attemptKey, agentFsSessionId: 'session',
		agentFsDbPath: join(dir, 'delta.db'), acpxCancelScript: join(dir, 'cancel-acpx.sh') });
	store.beginRuntimeAttempt({ identity, sessionId: 'session', requestId: null, policyDigest: store.policy(runId).digest, agentId });
	const at = Date.now();
	const progress = { sequence: 1, at, calls: 1, phase: 'provider', snapshot: 'inline', reads: 0, repeats: 0, correction: false, reason: null,
		adaptive: { step: 'green', event: 'step_started', verified: 1, verifiedAt: at, queued: null, callsLeft: 1, timeLeft: 1 } } as const;
	const publish = (key: string) => writeFileSync(join(dir, 'vm-progress.json'), JSON.stringify({ ...progress, attempt: createHash('sha256').update(key).digest('hex') }), { mode: 0o600 });
	publish(identity.attemptKey);
	assert.ok(status().includes(`${operation.id} | ${automaticView(facts, progress)}`));
	assert.ok(status('model').includes(`${operation.id} | ${automaticView(facts)}`));
	publish('prior');
	assert.ok(status().includes(`${operation.id} | ${automaticView(facts)}`));
});
