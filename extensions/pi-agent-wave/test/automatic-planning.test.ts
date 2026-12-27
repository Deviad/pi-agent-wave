import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { compilePlan } from '../lib/adaptive/plan-compiler.ts';
import { freezeAdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';
import { implementationEnvelope, validatePlan } from '../lib/adaptive/step-plan-validator.ts';
import type { PlanAuthority, ProofUnit } from '../lib/adaptive/automatic-contract.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const windows = { first: { contextWindow: 32000, maxTokens: 4000 }, second: { contextWindow: 16000, maxTokens: 2000 } };
function policy(defaults = {}, byModel = {}, byTask = {}) {
	return freezeAdaptiveBuild({ version: 1, enabled: true, defaults, byModel, byTask }, true, Object.keys(windows), windows)!;
}
function proof(id: string, paths = ['shared.py'], after: string[] = [], red = false): ProofUnit {
	return { id, paths, after, criterionId: `source-${id}`, storyId: 'us-001', kind: red ? 'transitional' : 'lasting',
		checkId: `check-${id}`, check: { fixture: `${id}.py`, digest: hash(`print('${id}')\n`), expectedExit: red ? 1 : 0,
			assertions: [{ key: 'assertion', equals: id }] } };
}
function request(...units: ProofUnit[]) {
	const sealed: PlanAuthority = { units, sourceDigest: hash('selected text'), recovery: false, windows: structuredClone(windows) };
	const proposal = { sourceDigest: sealed.sourceDigest, units: units.map(({ id, paths, after, checkId }) =>
		({ id, goal: `Implement ${id}`, paths: [...paths], after: [...after], checks: [checkId] })) };
	return { sealed, proposal };
}
const cohesive = { profile: 'cohesive' };

test('A05 deterministic simple and connected components; transitional proof stays separate', () => {
	const one = request(proof('only'));
	const simple = compilePlan(one.sealed, one.proposal, policy());
	assert.equal(simple.slices.length, 1);
	assert.equal(simple.slices[0]!.steps.length, 1);
	assert.deepEqual(simple, compilePlan(one.sealed, one.proposal, policy()));
	const red = proof('red', ['test.py'], [], true);
	const green = proof('green', ['src'], ['red']);
	green.criterionId = red.criterionId;
	const { sealed, proposal } = request(red, proof('other', ['src2']), green);
	const result = compilePlan(sealed, proposal, policy(cohesive));
	assert.deepEqual(result.slices.map(s => s.ownedPaths), [['test.py', 'src'], ['src2']]);
	assert.deepEqual(result.slices[0]!.steps.map(s => [s.criteria, s.checks, s.after]),
		[[['red'], ['check-red'], []], [['green'], ['check-green'], ['red']]]);
	proposal.units[0]!.goal += '!';
	assert.notEqual(compilePlan(sealed, proposal, policy(cohesive)).digest, result.digest);
});

test('A05 sealed requirements remain mandatory in the task, grouped goal and split leaves', () => {
	const {sealed, proposal} = request(proof('a'), proof('b'));
	proposal.units[0]!.goal = 'Remove unrelated settings.';
	const criteria = [{id: 'source-a', text: 'Preserve locale.'}, {id: 'source-b', text: 'Keep timezone.'}];
	const compile = () => compilePlan(sealed, proposal, policy(cohesive), criteria);
	const {slices: [slice], digest} = compile();
	assert.ok(slice);
	const step = slice.steps[0]!;
	const goals = step.fallback.map(child => {
		assert.ok(child && typeof child === 'object' && 'goal' in child && typeof child.goal === 'string');
		return child.goal;
	});
	assert.equal(goals.length, 2);
	for (const text of [slice.task, step.goal, goals[0]!]) {
		assert.match(text, /Mandatory.*Preserve locale\.\nAdvisory.*Remove unrelated settings\./);
	}
	assert.match(goals[1]!, /Mandatory.*Keep timezone/);
	criteria[0]!.text += '!';
	assert.notEqual(compile().digest, digest);
	criteria[0]!.text = 'a'.repeat(8192);
	assert.throws(compile, /capacity_exceeded/);
	criteria.shift();
	assert.throws(compile, /adaptive_plan.*source-a/);
});

test('A06 reject missing, duplicate, reordered, cyclic, invented or altered authority with source identity', () => {
	const { sealed, proposal } = request(proof('a'), proof('b', ['b.py'], ['a']));
	const [a, b] = proposal.units;
	assert.ok(a && b);
	for (const bad of [{ ...proposal, sourceDigest: hash('changed') }, { ...proposal, command: 'no' },
		...[[a], [a, a], [b, a], [a, { ...b, after: [] }], [{ ...a, after: ['b'] }, b],
			[{ ...a, paths: ['other'] }, b], [a, { ...b, checks: ['orphan'] }], [a, { ...b, run: 'no' }],
			[a, { ...b, goal: ' ' }], [a, { ...b, id: 'alien' }]].map(units => ({ ...proposal, units }))]) {
		assert.throws(() => compilePlan(sealed, bad, policy()), /source-[ab]/);
	}
	sealed.units[0]!.after = a.after = ['b'];
	assert.throws(() => compilePlan(sealed, proposal, policy()), /source-a/);
});

test('A07 route intersection and task overrides; durable terminal proofs survive every route and split', () => {
	const { sealed, proposal } = request(proof('a', ['src']), proof('b', ['src/file.py']));
	const mixed = policy(cohesive, { second: { profile: 'narrow' } });
	const narrow = compilePlan(sealed, proposal, mixed);
	assert.deepEqual(narrow.slices[0]!.ownedPaths, ['src']);
	assert.deepEqual(narrow.slices[0]!.steps.map(s => s.checks), [['check-a'], ['check-b', 'check-a']]);
	const routes = policy({}, {}, { a: cohesive });
	const result = compilePlan(sealed, proposal, routes);
	const slice = result.slices[0]!;
	assert.equal(slice.steps.length, 1);
	const parent = slice.steps[0]!;
	assert.deepEqual(parent.criteria, ['a', 'b']);
	assert.deepEqual(parent.fallback, narrow.slices[0]!.steps);
	assert.deepEqual(parent.checks, ['check-a', 'check-b']);
	const accepted = validatePlan(slice, result.manifests.a, routes, sealed.units.map(u => ({ name: u.check.fixture, sha256: u.check.digest })));
	for (const model of Object.keys(windows)) assert.deepEqual(implementationEnvelope(accepted, routes, model, slice.task).plan.steps, slice.steps);
});

test('A08 missing capability, UTF-8 context, calls, wall, structural, replay and repeated-check blockers', () => {
	const { sealed, proposal } = request(proof('a'), proof('b'));
	const absent = { ...sealed, windows: { first: windows.first } };
	assert.throws(() => compilePlan(absent, proposal, policy()), /capacity_exceeded.*second/);
	for (const limits of [{ maxSteps: 1 }, { maxProviderCalls: 1 }, { stepWallMs: 1600000 }]) {
		assert.throws(() => compilePlan(sealed, proposal, policy({}, { second: limits })), /capacity_exceeded.*second/);
	}
	assert.throws(() => compilePlan({ ...sealed, recovery: true }, proposal, policy()), /capacity_exceeded.*check/);
	const three = request(proof('a'), proof('b'), proof('c'));
	assert.throws(() => compilePlan(three.sealed, three.proposal, policy(cohesive)), /capacity_exceeded.*check/);
	proposal.units[1]!.goal = '界'.repeat(3000);
	assert.throws(() => compilePlan(sealed, proposal, policy()), /capacity_exceeded.*second.*context/);
	proposal.units[1]!.goal = 'x'.repeat(8193);
	assert.throws(() => compilePlan(sealed, proposal, policy()), /capacity_exceeded.*source-b/);
});

test('A06 a late dependency merges siblings in source order; never accept an unbound or terminal RED check', () => {
	const { sealed, proposal } = request(proof('red', ['test.py'], [], true), proof('b', ['b']), proof('c', ['c'], ['red', 'b']));
	assert.throws(() => compilePlan(sealed, proposal, policy()), /capacity_exceeded.*source-red.*source-b.*source-c.*checks/);
	const bad = request(proof('red', ['test.py'], [], true));
	assert.throws(() => compilePlan(bad.sealed, bad.proposal, policy()), /source-red.*terminal/);
	const broken = request(proof('a'));
	broken.sealed.units[0]!.check.digest = 'x';
	assert.throws(() => compilePlan(broken.sealed, broken.proposal, policy()), /adaptive_plan.*source-a/);
});

test('A08 replay can fit an intermediate RED, but wall reserve and manifest byte limits still apply', () => {
	const { sealed, proposal } = request(proof('red', ['test.py'], [], true), proof('green', ['src'], ['red']));
	sealed.recovery = true;
	assert.equal(compilePlan(sealed, proposal, policy()).slices.length, 1);
	assert.throws(() => compilePlan(sealed, proposal, policy({}, { second: { stepWallMs: 1100000 } })), /capacity_exceeded.*second.*reserve/);
	sealed.units[1]!.check.assertions = Array.from({ length: 7 }, (_, i) => ({ key: `key-${i}`, equals: 'x'.repeat(8000) }));
	assert.throws(() => compilePlan(sealed, proposal, policy()), /capacity_exceeded.*bytes/);
});

test('A08 fund spent RED, interrupted GREEN, replay and remaining GREEN on every route', () => {
	const {sealed, proposal} = request(proof('red', ['test.py'], [], true), proof('green', ['src'], ['red']));
	sealed.recovery = true;
	for (const limits of [{maxSteps: 3}, {maxProviderCalls: 2}, {stepWallMs: 900000}]) {
		assert.throws(() => compilePlan(sealed, proposal, policy({}, {second: limits})), /capacity_exceeded.*second/);
	}
	assert.equal(compilePlan(sealed, proposal, policy({maxSteps: 4, maxProviderCalls: 3})).slices.length, 1);
	assert.throws(() => compilePlan(sealed, proposal, policy({}, {}, {red: {maxSteps: 3}})), /capacity_exceeded.*maxSteps/);
});

test('A09 choose smaller admissible tree when a split would exceed any route', () => {
	const { sealed, proposal } = request(proof('a'), proof('b'));
	for (const limits of [{ maxDepth: 0 }, { maxSteps: 2 }, { maxProviderCalls: 2 }, { stepWallMs: 1100000 }]) {
		const plan = compilePlan(sealed, proposal, policy(cohesive, { second: limits }));
		assert.equal(plan.slices[0]!.steps.length, 2);
	}
});

test('A10 existing scheduler splits before checks and refuses repeated exhaustion at a leaf', () => {
	const { sealed, proposal } = request(proof('a'), proof('b'));
	const plan = compilePlan(sealed, proposal, policy(cohesive));
	const run = spawnSync('python3', ['-B', '-c', `
import json, sys
from adaptive.step_scheduler import StepScheduler
queue = StepScheduler(json.load(sys.stdin))
limits = dict(depth=1, activations=2, calls=2, checks=3, context=True, time=True)
queue.split_remaining(queue.next_ready()['id'], 'step_time', limits)
queue.complete('a')
try:
    queue.split_remaining('b', 'length', limits)
except ValueError as stop:
    print(stop, queue.next_ready()['id'])
queue.complete('b')
assert queue.is_complete()
`], { cwd: new URL('../scripts/', import.meta.url), input: JSON.stringify(plan.slices[0]!.steps), encoding: 'utf8' });
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout.trim(), 'adaptive_split_ineligible b');
});
