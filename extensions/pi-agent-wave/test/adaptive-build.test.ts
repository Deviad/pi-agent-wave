import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { freezeAdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';

const config = { version: 1, enabled: true, defaults: { profile: 'cohesive' },
	byModel: { 'p/a': { stepWallMs: 2000 }, 'p/b': { maxSteps: 3, profile: 'narrow' } },
	byTask: { timer: { stepWallMs: 5000 } } };
const limit = { contextWindow: 8192, maxTokens: 512 };
const windows = { 'p/a': limit, 'p/b': limit };
const resolve = (input: unknown) => freezeAdaptiveBuild(input, true, Object.keys(windows), windows);

test('M1 missing and disabled policies preserve historical behavior, unsupported scopes fail closed', () => {
	assert.equal(freezeAdaptiveBuild(undefined, false, [], {}), undefined);
	assert.equal(freezeAdaptiveBuild({ version: 1, enabled: false }, false, [], {}), undefined);
	assert.throws(() => freezeAdaptiveBuild(config, false, [], {}), /repository/);
});

test('M2 strictest fallback and task precedence; canonical immutable snapshot', () => {
	const input = structuredClone(config);
	const frozen = resolve(input)!;
	input.byTask.timer.stepWallMs = 1;
	assert.equal(frozen.defaults.stepWallMs, 2000);
	assert.equal(resolve({...config, defaults: {maxProviderCalls: 200}})?.defaults.maxProviderCalls, 12);
	assert.equal(frozen.defaults.maxSteps, 3);
	assert.equal(frozen.defaults.profile, 'narrow');
	assert.equal(frozen.byTask.timer?.stepWallMs, 5000);
	assert.equal(frozen.digest, resolve({ ...config, byModel: Object.fromEntries(Object.entries(config.byModel).reverse()) })?.digest);
	assert.notEqual(frozen.digest, resolve(input)?.digest);
});

test('M2 reject invalid overrides, missing capabilities and unsupported output caps', () => {
	for (const defaults of [{ thresholds: [70,85,95,99] }, { thresholds: [70,70,95,100] }, { maxSteps: true },
		{ stepWallMs: Infinity }, { maxDepth: -1 }, { maxDepth: 9 }, { maxProviderCalls: 0 }, { stepOutputTokens: 2 },
		{ totalOutputTokens: 10 }, { profile: 'other' }, { typo: true }, null]) {
		assert.throws(() => resolve({ ...config, defaults }), /adaptive/);
	}
	assert.throws(() => resolve({ ...config, byModel: { 'unknown/model': {} } }), /adaptive/);
	assert.throws(() => resolve({ ...config, version: 2 }), /adaptive/);
	assert.throws(() => resolve({ ...config, extra: true }), /adaptive/);
	assert.throws(() => freezeAdaptiveBuild(config, true, Object.keys(windows), {}), /capabilities/);
});

test('M1/M2 real graph retains policy separately from routing after reopen', t => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adaptive-')));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = join(dir, 'source');
	execFileSync('git', ['init', '-q', repo]);
	execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'init']);
	const model = 'openai-codex/gpt-5.6-sol';
	const policy = { input: { kind: 'model' as const, model, reason: 'offline' }, routes: BUILD_GRAPH.nodes.map(({ role }) => ({
		role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })) };
	const dbPath = join(dir, 'graph.db');
	const store = new GraphStore({ dbPath });
	const options = { dispatchWorkspaceRoot: repo };
	const adaptiveBuild = { version: 1, enabled: true, defaults: { maxSteps: 5 } };
	assert.throws(() => store.initRun('branch', 'build', 'fixture', policy, undefined, {...options, adaptiveBuild, workspaceModel: 'branch'}), /adaptive_build/);
	const plain = store.initRun('plain', 'build', 'fixture', policy, undefined, { ...options, adaptiveBuild: { version: 2, mode: 'off' } });
	const input = { ...store.retainRuntimeContent(Buffer.from('pass')), name: 'check.py', sourcePath: join(dir, 'check.py') };
	const run = store.initRun('adaptive', 'build', 'fixture', policy, undefined, { ...options, adaptiveBuild, inputs: [input] });
	const op = store.next(run.runId).operations[0]!;
	const identity = createHeadlessAcpxAttemptIdentity({runId: run.runId, operationId: op.id, role: 'thinker', modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex'});
	const {attemptKey, sessionName: sessionId} = identity;
	store.beginRuntimeAttempt({identity, sessionId, requestId: null, policyDigest: store.policy(run.runId).digest});
	const answer = store.retainRuntimeContent(Buffer.from('plan'));
	store.settleRuntimeAttempt({attemptKey, outcome: {kind: 'exited', exitCode: 0}, observation: {sessionId, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete'}, candidate: {kind: 'research', answer, sources: []}});
	const paths = ['timer.py'];
	const steps = [{id: 'one', goal: 'prove', paths, criteria: ['ok'], checks: ['proof'], after: [], fallback: []}];
	const slices = [{id: 'timer', name: 'Timer', task: 'timer', ownedPaths: paths, steps}];
	const decide = (payload: Record<string, unknown>) => store.decideRuntimeCandidate({attemptKey, decision: 'accepted', reason: 'test', payload});
	assert.throws(() => decide({slices}), /adaptive/);
	const proof = {fixture: input.name, digest: input.sha256, expectedExit: 0, assertions: [{key: 'status', equals: 'passed'}]};
	decide({slices, manifests: {timer: {required: {ok: ['proof']}, checks: {proof}}}});
	adaptiveBuild.defaults.maxSteps = 7;
	store.close();
	const reopened = new GraphStore({ dbPath });
	t.after(() => reopened.close());
	assert.deepEqual(reopened.adaptivePlan(run.runId, 'timer')?.slice.steps, steps);
	assert.equal(reopened.adaptiveBuild(plain.runId), undefined);
	assert.equal(reopened.adaptiveForDispatch(plain.runId, op), undefined);
	assert.deepEqual(reopened.adaptiveForDispatch(run.runId, op), reopened.adaptiveBuild(run.runId));
	const repair = {round: 1, fix_iteration: 1};
	assert.equal(reopened.adaptiveForDispatch(run.runId, repair), undefined);
	assert.equal(reopened.adaptiveForDispatch(run.runId, {round: 2, fix_iteration: 0}), undefined);
	const network = process.env.PI_WAVE_VM_NETWORK;
	try {
		process.env.PI_WAVE_VM_NETWORK = 'nat';
		assert.throws(() => reopened.adaptiveForDispatch(run.runId, repair), /Offline dispatch/);
		assert.throws(() => reopened.initRun('nat', 'build', 'fixture', policy, undefined, {...options, adaptiveBuild}), /adaptive_build/);
	} finally {
		if (network === undefined) delete process.env.PI_WAVE_VM_NETWORK;
		else process.env.PI_WAVE_VM_NETWORK = network;
	}
	assert.equal(reopened.adaptiveBuild(run.runId)?.defaults.maxSteps, 5);
	assert.deepEqual(reopened.policy(run.runId), reopened.policy(plain.runId));
	const impl = reopened.next(run.runId).operations[0]!;
	const replacement = createHeadlessAcpxAttemptIdentity({runId: run.runId, operationId: impl.id, role: 'implementer', modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex'});
	reopened.beginRuntimeAttempt({identity: replacement, sessionId: replacement.sessionName, requestId: null, policyDigest: reopened.policy(run.runId).digest});
	reopened.settleRuntimeAttempt({attemptKey: replacement.attemptKey, outcome: {kind: 'failed', exitCode: 1, error: 'VM provider HTTP 429 rate limited'}});
	const retry = reopened.retryRuntimeAttempt({runId: run.runId, operationId: impl.id}).retry;
	assert.equal(retry?.attempt, 1);
	assert.equal(retry?.modelAttempt, 0);
});
