import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toolsFor, normalize } from '../scripts/vm-tools.mjs';
import { projectAdaptive } from '../lib/vm-progress.ts';
import { implementationEnvelope, validatePlan } from '../lib/adaptive/step-plan-validator.ts';
import { freezeAdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';

const policy = freezeAdaptiveBuild({version: 1, enabled: true, defaults: {profile: 'cohesive'}}, true, ['p/m'], { 'p/m': {contextWindow: 2048, maxTokens: 512} })!;
const paths = ['timer.py'];
const leaf = (id: string, after: string[]) => ({id, after, paths, goal: 'check timer', criteria: [id], checks: [id], fallback: []});
const root = { ...leaf('both', []), criteria: ['ok','error'], checks: ['ok','error'], fallback: [leaf('ok', []), leaf('error', ['ok'])] };
const slice = {id: 'timer', name: 'Timer', task: 'test timer', ownedPaths: paths, steps: [root]};
const fixture = {name: 'test.py', sha256: 'a'.repeat(64)};
const check = {fixture: fixture.name, digest: fixture.sha256, expectedExit: 0, assertions: [{key: 'status', equals: 'passed'}]};
const manifest = {required: {ok: ['ok'], error: ['error']}, checks: {ok: check, error: check}};
const planner = {readOnly: true, node: 'thinker_plan', adaptive: policy.defaults};
const cli = fileURLToPath(new URL('../scripts/vm-tools.mjs', import.meta.url));

test('adaptive implementations default to three hours per step with bounded parent capacity', () => {
	assert.equal(policy.defaults.stepWallMs, 3 * 60 * 60 * 1000);
	const accepted = validatePlan(slice, manifest, policy, [fixture]);
	const { plan } = implementationEnvelope(accepted, policy, 'p/m', slice.task);
	execFileSync('python3', ['-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from adaptive.budget_controller import BudgetController, attempt_seconds
plan = json.loads(sys.argv[2])
assert attempt_seconds(180000) == 3300
assert attempt_seconds(plan['stepWallMs']) == 8 * 10800 + 600
now = 0
budget = BudgetController(plan, lambda: now, lambda: None)
step = 10800 * 10**9
for n in range(8):
    budget.begin(str(n), dict(deadline_ns=87000 * 10**9))
    now += step - 1
    assert budget.observe()['stop'] is None
    now += 1
    assert budget.observe()['stop'] == 'step_time'
`, fileURLToPath(new URL('../scripts', import.meta.url)), JSON.stringify(plan)]);
});

test('dispatch leaves startup time in addition to the cleanup reserve', () => {
	const accepted = validatePlan(slice, manifest, policy, [fixture]);
	const routes = { 'p/m': { ...policy.routes['p/m']!, stepWallMs: 3_300_000 - policy.reserveMs } };
	assert.throws(() => implementationEnvelope(accepted, {...policy, routes}, 'p/m', slice.task));
	assert.throws(() => validatePlan(slice, manifest, {...policy, routes}, [fixture]));
});

test('M9 implementation uses the selected route and accepted scope only', () => {
	const accepted = validatePlan(slice, manifest, policy, [fixture]);
	const envelope = implementationEnvelope(accepted, policy, 'p/m', slice.task);
	assert.deepEqual(envelope.plan.steps, slice.steps);
	assert.equal(envelope.plan.reserveMs, policy.reserveMs);
	assert.throws(() => implementationEnvelope(accepted, policy, 'other', slice.task));
	assert.throws(() => implementationEnvelope(accepted, policy, 'p/m', 'changed'));
});

test('M10 verified clock stays separate from streaming and only fixed events render', () => {
	const state = {step:'timer', event:'warning', verified:1, verifiedAt:1000, callsLeft:2, timeLeft:4000, queued:'warning'};
	assert.match(projectAdaptive(state, 11000), /timer.*verified 1.*10s ago.*warning queued.*tokens unknown/);
	assert.match(projectAdaptive({...state, queued:null, event:'instruction_delivered'}, 12000), /11s ago.*instruction delivered/);
	assert.equal(projectAdaptive({...state, event:'secret'}, 12000), '');
	assert.equal(projectAdaptive({...state, step:'bad\nname'}, 12000), '');
});

test('M3 approved serial partition binds task, fixture, policy and checks', () => {
	const plan = validatePlan(slice, manifest, policy, [fixture]);
	assert.equal(plan.policyDigest, policy.digest);
	assert.notEqual(plan.digest, validatePlan({...slice, task: 'different'}, manifest, policy, [fixture]).digest);
	for (const bad of [{...manifest, checks: {}}, {...manifest, required: {ok: ['ok']}},
		{...manifest, checks: {...manifest.checks, ok: {...check, program: 'no'}}}]) {
		assert.throws(() => validatePlan(slice, bad, policy, [fixture]), /adaptive/);
	}
	const red = {...check, expectedExit: 1, assertions: [{key: 'assertion', equals: 'missing'}]};
	assert.throws(() => validatePlan(slice, {...manifest, checks: {ok: red, error: red}}, policy, [fixture]), /adaptive/);
	assert.throws(() => validatePlan(slice, manifest, policy, []), /adaptive/);
	assert.throws(() => validatePlan(slice, manifest, {...policy, defaults: {...policy.defaults, maxDepth: 0}}, [fixture]), /adaptive/);
});

test('M3 grouped outcomes require an approved smaller partition', () => {
	assert.throws(() => validatePlan({...slice, steps: [{...root, fallback: []}]}, manifest, policy, [fixture]), /adaptive/);
});

test('M3 native and JSON catalog agree on aliases, dependencies, coverage, ownership, checks and duplicates', () => {
	const tools = toolsFor(planner);
	for (const change of [null, {after: ['error']}, {paths: ['./timer.py']}, {paths: ['other']}, {criteria: ['error']}, {checks: []}, {id: 'both'}]) {
		const first = {...leaf('ok', []), ...change};
		const args = {slices: [{...slice, steps: [{...root, fallback: [first, leaf('error', ['ok'])]}]}]};
		const call = {name: 'submit_plan', arguments: args};
		const json = JSON.parse(execFileSync(process.execPath, [cli], {input: JSON.stringify({policy: planner, call}), encoding: 'utf8'}));
		if (change) {
			assert.throws(() => normalize(tools, call));
			assert.ok(json.rejected);
		} else {
			assert.deepEqual(normalize(tools, call), json);
			assert.deepEqual(JSON.parse(json.answer), args);
			assert.throws(() => normalize(toolsFor({...planner, adaptive: undefined}), call));
		}
	}
});
