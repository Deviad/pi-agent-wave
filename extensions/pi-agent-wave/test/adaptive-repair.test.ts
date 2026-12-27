import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import type { PlanAuthority, ProofUnit } from '../lib/adaptive/automatic-contract.ts';
import { freezeAdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';
import { compilePlan } from '../lib/adaptive/plan-compiler.ts';
import { automaticView, projectionScope } from '../lib/adaptive/automatic-view.ts';
import { deriveRepairPlan, selectRepairProofs } from '../lib/adaptive/repair-plan.ts';
import { implementationEnvelope } from '../lib/adaptive/step-plan-validator.ts';
import { GraphStore } from '../store.ts';

function fixture(red = false) {
	const windows = { 'p/m': {contextWindow: 2048, maxTokens: 512} };
	const policy = freezeAdaptiveBuild({version: 1, enabled: true}, true, ['p/m'], windows)!;
	const units: ProofUnit[] = ['timer', 'status'].map((id, i) => {
		const transitional = red && !i;
		return {id, criterionId: `ac-${id}`, storyId: 'clock', paths: [`src/${id}.py`], after: i ? ['timer'] : [],
			kind: transitional ? 'transitional' : 'lasting', checkId: `proof-${id}`,
			check: {fixture: `${id}.py`, digest: (i ? 'b' : 'a').repeat(64), expectedExit: transitional ? 1 : 0,
				assertions: [{key: transitional ? 'missing-target' : 'status', equals: 'yes'}]}};
	});
	const authority: PlanAuthority = {units, windows, recovery: true, sourceDigest: 'a'.repeat(64)};
	const steps = units.map(({id, paths, after, checkId}, i) => ({id, paths, after, goal: id, criteria: [id], fallback: [],
		checks: i && !red ? ['proof-timer', checkId] : [checkId]}));
	const slice = {id: 'timer', name: 'Clock', task: 'original', steps, ownedPaths: units.flatMap(u => u.paths)};
	const manifest = {required: Object.fromEntries(steps.map(s => [s.id, s.checks])),
		checks: Object.fromEntries(units.map(u => [u.checkId, u.check]))};
	return {authority, policy, slice, manifest, assignment: 'fix clock', findings: 'Regression in `src/status.py`:12',
		baseDigest: 'c'.repeat(64), inputs: units.map(u => ({name: u.check.fixture, sha256: u.check.digest}))};
}

test('current base, exact scope, precheck and terminal regression guard', () => {
	const input = fixture();
	const before = structuredClone(input);
	const repair = deriveRepairPlan(input);
	assert.deepEqual(input, before);
	assert.deepEqual(repair.invalidated, ['status']);
	assert.deepEqual(repair.recheck, ['proof-timer']);
	assert.equal(repair.baseDigest, input.baseDigest);
	assert.equal(deriveRepairPlan({...input, baseDigest: 'd'.repeat(64)}).baseDigest, 'd'.repeat(64));
	const envelope = implementationEnvelope(repair.accepted, input.policy, 'p/m', input.assignment);
	assert.deepEqual(envelope.owned, input.slice.ownedPaths);
	assert.deepEqual(envelope.plan.steps.map(s => s.paths), [['src/status.py']]);
	assert.deepEqual(envelope.plan.steps.at(-1)?.checks, ['proof-timer', 'proof-status']);
	assert.throws(() => implementationEnvelope(repair.accepted, input.policy, 'p/m', 'original'));
	assert.deepEqual(deriveRepairPlan({...input, findings: 'ac-status\nVERDICT: FAIL'}).invalidated, ['status']);
});

test('A25: a repair projects only the selected lasting proof, including before its first sample', () => {
	const input = fixture();
	const {units} = input.authority;
	units[0]!.storyId = 'us-001';
	units[1]!.storyId = 'us-002';
	const step = deriveRepairPlan(input).accepted.slice.steps[0]!.id;
	assert.equal(step, 'status');
	const scope = projectionScope(input.slice, units, selectRepairProofs(input).target);
	const facts = { ...scope, mode: 'auto' as const, reason: 'compatible', storyId: scope.stepStories[scope.steps[0]!],
		pending: 0, recovery: 'repair' as const };
	const render = (step: string) => automaticView(facts, {
		sequence: 1, at: 1, calls: 1, phase: 'provider', snapshot: 'inline', reads: 0, repeats: 0, correction: false, reason: null,
		adaptive: { step, event: 'step_verified', verified: 1, verifiedAt: 1, queued: null, callsLeft: 1, timeLeft: 1 },
	})!;
	assert.match(automaticView(facts)!, /story us-002 · step -/);
	assert.equal(render('timer'), automaticView(facts));
	assert.match(render(step), /story us-002 · step status · verified 1 · remaining 0/);
});

test('A21: repair rejects documents larger than the context after encoding', () => {
	const input = fixture();
	assert.throws(() => deriveRepairPlan({...input, findings: '界'.repeat(550)}), /capacity_exceeded.*repair/);
});

test('A21: a paged repair reserves a read batch and submission on every route', () => {
	const input = fixture();
	input.slice.steps.pop();
	input.slice.ownedPaths.pop();
	input.authority.units.pop();
	delete input.manifest.required.status;
	delete input.manifest.checks['proof-status'];
	input.assignment = 'Repair from @wave/report-repair';
	input.policy = freezeAdaptiveBuild({version: 1, enabled: true, byTask: {timer: {maxProviderCalls: 1}}},
		true, ['p/m'], input.authority.windows)!;
	assert.throws(() => deriveRepairPlan(input), /capacity_exceeded.*repair.*calls/);
});

test('full retained findings drive scope and binding without entering the bounded repair task', () => {
	const input = fixture();
	input.authority.windows['p/m']!.contextWindow = 256 * 1024;
	const repair = (findings: string) => deriveRepairPlan({...input, findings,
		assignment: `${input.slice.task}\n\nRequired feedback:\n${findings}`});
	const tail = 'ac-status\nVERDICT: FAIL';
	assert.throws(() => repair(' '.repeat(128 * 1024 - tail.length) + tail), /capacity_exceeded.*repair/);
	assert.throws(() => repair('"'.repeat(33000) + tail), /capacity_exceeded.*repair/);
	const padding = ' '.repeat(48 * 1024 - tail.length);
	const result = repair(padding + tail);
	assert.deepEqual(result.invalidated, ['status']);
	const {task, steps} = result.accepted.slice;
	assert.match(task, /read_files.*@wave\/report-repair/);
	assert.ok(task.length <= 8192);
	assert.equal(steps[0]!.goal, task);
	assert.notEqual(repair(padding + 'ac-status!').accepted.slice.task, task);
	assert.throws(() => repair(padding + 'check: novel'), /needs_approval/);
	implementationEnvelope(result.accepted, input.policy, 'p/m', task);
});

test('ancestor, ambiguous or partial references invalidate the full slice', () => {
	for (const findings of ['ac-timer', 'unknown', 'src/status.py.bak', 'not-ac-status', 'ac-status and src/other.py',
		'ac-status\nUnclear second issue', 'ac-status or ac-unknown', 'ac-status; separate problem', 'ac-status and `unknown`']) {
		const result = deriveRepairPlan({...fixture(), findings});
		assert.deepEqual(result.invalidated, ['timer', 'status'], findings);
		assert.deepEqual(result.recheck, []);
	}
});

test('compiled grouped ownership retains the parent but narrows repair to the exact child', () => {
	const input = fixture();
	const windows = { 'p/m': {contextWindow: 32768, maxTokens: 512} };
	const policy = freezeAdaptiveBuild({version: 1, enabled: true, defaults: {profile: 'cohesive'}}, true, ['p/m'], windows)!;
	const authority = {...input.authority, recovery: false, windows};
	authority.units[0]!.paths = ['src'];
	authority.units[1]!.after = [];
	const plan = compilePlan(authority, {sourceDigest: authority.sourceDigest,
		units: authority.units.map(({id, after, paths, checkId}) => ({id, after, paths, goal: id, checks: [checkId]}))}, policy);
	const slice = plan.slices[0]!;
	const compiled = {...input, authority, policy, slice, manifest: plan.manifests[slice.id]!};
	const result = deriveRepairPlan(compiled);
	assert.deepEqual(result.accepted.slice.ownedPaths, ['src']);
	assert.deepEqual(result.accepted.slice.steps[0]!.paths, ['src/status.py']);
	assert.deepEqual(deriveRepairPlan({...compiled, findings: 'ac-timer'}).invalidated, ['timer', 'status']);
});

test('never replay missing-target on the repair postimage, even for an affected test file', () => {
	const result = deriveRepairPlan({...fixture(true), findings: 'src/timer.py'});
	assert.deepEqual(result.invalidated, ['timer', 'status']);
	assert.deepEqual(result.recheck, []);
	assert.deepEqual(Object.keys(result.accepted.manifest.checks), ['proof-status']);
	assert.deepEqual(result.accepted.slice.steps.flatMap(s => s.paths), fixture().slice.ownedPaths);
});

test('reject new verification, invalid base, widened authority and changed checks', () => {
	const input = fixture();
	for (const findings of ['Add a new regression test', 'requires additional verification', 'check: novel', 'new_check: foo', 'Add another failing test', 'requires a new proof', 'check-id=unknown']) {
		assert.throws(() => deriveRepairPlan({...input, findings}), /approval/);
	}
	assert.throws(() => deriveRepairPlan({...input, baseDigest: 'z'.repeat(64)}));
	assert.throws(() => deriveRepairPlan({...input, inputs: []}));
	const widened = structuredClone(input.slice);
	widened.ownedPaths.push('extra');
	assert.throws(() => deriveRepairPlan({...input, slice: widened}));
	const altered = structuredClone(input.manifest);
	altered.checks['proof-status']!.assertions[0]!.equals = 'no';
	assert.throws(() => deriveRepairPlan({...input, manifest: altered}));
});

test('controller separates crossings, acknowledgement and stop', () => {
	const output = execFileSync('python3', ['-B', '-c', `
from adaptive.budget_controller import BudgetController
b = BudgetController(dict(thresholds=[50,75,90,100], stepWallMs=100, reserveMs=0), lambda: 0, lambda: None)
b.begin('repair', dict(deadline_ns=200000000))
for ms in (50,75,90,100):
    seen = b.observe(ms * 1000000)
    print(*seen['events'], b.pending(), seen['stop'])
    if ms == 75:
        print(b.delivered(b.pending()), b.pending())
`], {cwd: new URL('../scripts/', import.meta.url), encoding: 'utf8'});
	assert.deepEqual(output.trim().split('\n'), ['warning warning None', 'checkpoint_requested checkpoint_requested None',
		'instruction_delivered None', 'handoff_requested handoff_requested None', 'budget_exhausted None step_time']);
});

for (const denied of [true, false]) test(`graph parks on ${denied ? 'denial before fallback' : 'frozen chain exhaustion'}`, t => {
	const root = mkdtempSync(join(tmpdir(), 'repair-'));
	const store = new GraphStore({dbPath: join(root, 'graph.db')});
	t.after(() => { store.close(); rmSync(root, {recursive: true, force: true}); });
	const chain = ['openai-codex/gpt-5.6-sol', 'claude-code/claude-opus-5'];
	const {runId} = store.initRun('repair', 'build', 'repair clock', {input: {kind: 'auto'}, routes: [{role: 'thinker',
		tier: 'strong', chain, thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'tier',
		promoted: false, promotionReason: null}]});
	const operationId = store.next(runId).operations[0]!.id;
	const attempts = denied ? [0] : [0, 0, 0, 0, 1, 1, 1, 1];
	for (const [index, modelAttempt] of attempts.entries()) {
		const identity = createHeadlessAcpxAttemptIdentity({runId, operationId, role: 'thinker', modelAttempt,
			transientAttempt: index % 4, selectedModel: chain[modelAttempt]!, agent: modelAttempt ? 'claude' : 'codex'});
		store.beginRuntimeAttempt({identity, sessionId: identity.sessionName, requestId: 'request', policyDigest: store.policy(runId).digest});
		const error = denied ? 'permission denied for fs/read_text_file' : '502 bad gateway';
		store.settleRuntimeAttempt({attemptKey: identity.attemptKey, outcome: {kind: 'failed', exitCode: 1, error}});
		const result = store.retryRuntimeAttempt({runId, operationId});
		const last = index === attempts.length - 1;
		assert.equal(result.exhausted, last);
		assert.equal(result.state.status, last ? 'awaiting_user' : 'active');
		if (last) assert.equal(result.retry, null);
		if (denied) assert.equal(result.classification, 'approval-block');
	}
});
