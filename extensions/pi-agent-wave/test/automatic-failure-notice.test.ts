import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { Database } from '../sqlite.ts';
import { automaticView, type AutomaticFacts } from '../lib/adaptive/automatic-view.ts';
import { presentFailure } from '../lib/proposal-diagnostic.ts';
import { lifecycleFor } from '../lib/worker-lifecycle.ts';
import { deliverParked } from '../lib/parked-delivery.ts';
import { readRetainedProgressSample } from '../lib/vm-progress.ts';
import { viewerPlan } from '../lib/worker-view.ts';
import { SupervisorMessenger, type SupervisorMessage } from '../lib/supervisor-messages.ts';
import { GraphStore } from '../store.ts';

const facts: AutomaticFacts = {
	mode: 'auto', reason: 'compatible', storyId: 'us-013', steps: ['red', 'green'],
	stepStories: { red: 'us-013', green: 'us-013' }, proofCount: 2, pending: 2, recovery: 'reverify',
};
const model = 'openai-codex/gpt-5.6-sol';

function sampleFor(attemptKey: string, overrides: Record<string, unknown> = {}, adaptive: Record<string, unknown> = {}) {
	const at = Date.now() - 1000;
	return {
		attempt: createHash('sha256').update(attemptKey).digest('hex'),
		sequence: 3, at, phase: 'failed', calls: 2, snapshot: 'inline', reads: 0, repeats: 0, correction: false, reason: null,
		adaptive: { step: 'green', event: 'checkpoint_requested', verified: 1, verifiedAt: at - 4000, queued: 'checkpoint_requested', callsLeft: 3, timeLeft: 120000, ...adaptive },
		...overrides,
	};
}

function pureDirs(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'failure-notice-i-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dbPath = join(root, 'graph.db');
	const identity = { runId: 'run_test1', operationId: 'op_1', attemptKey: 'attempt-test-1' };
	const retainedDir = join(root, 'evidence', identity.runId, `adaptive-${createHash('sha256').update(identity.attemptKey).digest('hex')}`);
	mkdirSync(retainedDir, { recursive: true, mode: 0o700 });
	mkdirSync(join(dbPath && root, 'evidence', identity.runId), { recursive: true, mode: 0o700 });
	writeFileSync(join(root, 'evidence', identity.runId, `failure-${identity.operationId}.json`),
		JSON.stringify({ ...identity, vmFailure: 'verification.guest-rejected' }), { mode: 0o600 });
	return { root, dbPath, identity, retainedDir };
}

function writeSample(dir: string, value: unknown) {
	const path = join(dir, 'vm-progress.json');
	writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
	return path;
}

test('presentFailure adds exact I line from retained sample without changing model or compact', (t) => {
	const { dbPath, identity, retainedDir } = pureDirs(t);
	writeSample(retainedDir, sampleFor(identity.attemptKey));
	const legacy = presentFailure(dbPath, identity, 'guest failed');
	const view = presentFailure(dbPath, identity, 'guest failed', facts);
	const expectedI = automaticView(facts, sampleFor(identity.attemptKey))!;
	assert.ok(expectedI.includes('step green · verified 1 · remaining 1'));
	assert.equal(view.automatic, expectedI);
	assert.ok(view.display.includes(expectedI), view.display);
	assert.ok(view.display.includes('Last sample: green · verified 1'), view.display);
	assert.ok(view.display.includes('checkpoint requested queued'));
	assert.equal(view.model, legacy.model);
	assert.equal(view.compact, legacy.compact);
	assert.deepEqual(presentFailure(dbPath, identity, 'guest failed'), legacy);
	rmSync(join(retainedDir, 'vm-progress.json'));
	const bareLegacy = presentFailure(dbPath, identity, 'guest failed');
	const noSample = presentFailure(dbPath, identity, 'guest failed', facts);
	assert.equal(noSample.automatic, undefined);
	assert.deepEqual(noSample, bareLegacy);
});

test('sample reader refuses non-private, hard-linked, foreign-attempt or foreign-step samples and prefers retained over live', (t) => {
	const { root, dbPath, identity, retainedDir } = pureDirs(t);
	const liveDir = join(root, 'runs', 'run-dir');
	mkdirSync(join(liveDir, 'acpx', 'worker-1'), { recursive: true, mode: 0o700 });
	const live = { directory: liveDir, name: 'worker-1' };
	const expectedLive = sampleFor(identity.attemptKey, {}, { step: 'red', verified: 0, queued: null, event: 'instruction_delivered' });
	writeSample(join(liveDir, 'acpx', 'worker-1'), expectedLive);

	// Live fallback works when retained file is absent.
	const liveSample = readRetainedProgressSample(dbPath, identity, Date.now(), live);
	assert.equal(automaticView(facts, liveSample), automaticView(facts, expectedLive));
	assert.ok(automaticView(facts, liveSample)?.includes('verified 0 · remaining 2'));

	// Retained sample wins over live sample.
	const retained = sampleFor(identity.attemptKey);
	const retainedPath = writeSample(retainedDir, retained);
	assert.equal(automaticView(facts, readRetainedProgressSample(dbPath, identity, Date.now(), live)), automaticView(facts, retained));

	// Non-private mode is refused, falling back to live.
	chmodSync(retainedPath, 0o644);
	assert.equal(automaticView(facts, readRetainedProgressSample(dbPath, identity, Date.now(), live)), automaticView(facts, expectedLive));

	// Hard-linked file is refused.
	chmodSync(retainedPath, 0o600);
	const secondLink = join(root, 'second-link.json');
	linkSync(retainedPath, secondLink);
	assert.equal(automaticView(facts, readRetainedProgressSample(dbPath, identity, Date.now(), live)), automaticView(facts, expectedLive));

	// Foreign attempt digest and out-of-plan step never surface raw values, falling back to live first.
	rmSync(retainedPath);
	writeSample(retainedDir, sampleFor('other-attempt'));
	assert.equal(automaticView(facts, readRetainedProgressSample(dbPath, identity, Date.now(), live)), automaticView(facts, expectedLive));
	rmSync(retainedPath);
	writeSample(retainedDir, sampleFor(identity.attemptKey, {}, { step: '/private/secret' }));
	const fallbackLive = automaticView(facts, readRetainedProgressSample(dbPath, identity, Date.now(), live))!;
	assert.doesNotMatch(fallbackLive, /private|secret/);
	assert.equal(fallbackLive, automaticView(facts, expectedLive));

	// With no valid sample anywhere, counts stay unknown.
	rmSync(join(liveDir, 'acpx', 'worker-1', 'vm-progress.json'));
	const hostile = automaticView(facts, readRetainedProgressSample(dbPath, identity, Date.now(), live))!;
	assert.doesNotMatch(hostile, /private|secret/);
	assert.ok(hostile.includes('step - · verified ?'));
});

test('lifecycleFor and deliverParked render I in terminal failure notices on a real GraphStore', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'failure-lifecycle-i-'));
	const dbPath = join(root, 'graph.db');
	const previous = process.env;
	process.env = { PATH: previous.PATH, HOME: root, PI_CODING_AGENT_DIR: root, DELEGATE_GRAPH_DB: dbPath };
	const store = new GraphStore({ dbPath });
	t.after(() => { store.close(); process.env = previous; rmSync(root, { recursive: true, force: true }); });
	const { runId } = store.initRun('advice', 'build', 'Plan', {
		input: { kind: 'model', model, reason: 'test' },
		routes: [{ role: 'thinker', tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null }],
	}, undefined, { supervisorSessionId: 'owner' });
	const operation = store.next(runId).operations[0];
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: operation.id, role: 'thinker', modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
	const key = identity.attemptKey;
	const agentId = store.registerAgent({ runId, name: 'planner', node: operation.node, role: 'thinker', transport: 'headless', currentTask: operation.task,
		acpAgent: identity.agent, acpxRecordId: 'record', acpxSessionId: 'session', acpxState: 'alive', acpxAttemptKey: key,
		agentFsSessionId: 'session', agentFsDbPath: join(root, 'delta.db'), acpxCancelScript: join(root, 'cancel.sh') });
	store.beginRuntimeAttempt({ identity, sessionId: 'session', requestId: null, policyDigest: store.policy(runId).digest, agentId });
	store.settleRuntimeAttempt({ attemptKey: key, outcome: { kind: 'failed', exitCode: 1, error: 'verification.guest-rejected' } });
	store.retainRunEvidence(runId, `failure-${operation.id}.json`, JSON.stringify({ runId, operationId: operation.id, attemptKey: key, vmFailure: 'verification.guest-rejected' }));
	const retainedDir = join(dirname(dbPath), 'evidence', runId, `adaptive-${createHash('sha256').update(key).digest('hex')}`);
	mkdirSync(retainedDir, { recursive: true, mode: 0o700 });
	const sample = sampleFor(key);
	writeSample(retainedDir, sample);
	t.mock.method(store, 'automaticView', (run: string, id?: string) => run === runId && id === operation.id ? facts : undefined);

	const attempt = store.runtimeAttempt(key);
	const expectedI = automaticView(facts, sample)!;
	const state = lifecycleFor(store, attempt);
	assert.ok(typeof state.detail === 'string' && state.detail.includes(expectedI), String(state.detail));
	const modelState = lifecycleFor(store, attempt, undefined, 'model');
	assert.ok(!modelState.detail.includes(expectedI));

	// Parked terminal failure notice (session notification and operator display content).
	const db = new Database(dbPath);
	db.query('UPDATE runs SET status=?').run('blocked');
	db.close();
	const notices: string[] = [];
	const target = store.pendingCollectionNotifications([runId])[0] ?? { runId, operationId: operation.id, attemptKey: key };
	const messenger = new SupervisorMessenger();
	const sent: SupervisorMessage[] = [];
	messenger.attach({ isIdle: () => true, send: (message: SupervisorMessage) => { sent.push(message); }, notify() {} });
	try {
		deliverParked(store, target, { session: 'owner', owns: id => id === runId, messenger, notify: text => notices.push(text), refresh() {} });
	} finally { messenger.reset(); }
	assert.ok(notices.some(text => text.includes(expectedI)), notices.join('\n'));
});

test('viewerPlan renders retained I line on a terminal worker at narrow widths', (t) => {
	const { dbPath, identity, retainedDir } = pureDirs(t);
	writeSample(retainedDir, sampleFor(identity.attemptKey));
	const sample = readRetainedProgressSample(dbPath, identity);
	const expectedI = automaticView(facts, sample)!;
	assert.ok(expectedI.includes('verified 1 · remaining 1'));
	for (const width of [38, 40, 160]) {
		const lines = viewerPlan(facts, sample, width)!;
		const plain = lines.map(line => stripVTControlCharacters(line));
		assert.ok(plain.every(line => visibleWidth(line) <= width), JSON.stringify(plain));
		assert.ok(plain.join(' ').replace(/\s+/g, ' ').includes(expectedI.replaceAll('·', '·')));
	}
});
