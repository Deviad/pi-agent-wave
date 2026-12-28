import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileSlices, checkPartition, confirmSlices, readOrdinary } from '../lib/implementation-spec/ordinary.ts';
import { runtimeDigest } from '../lib/runtime-results.ts';

const source = 'Use français.';
const slice = { id: 'fr', name: 'Locale', task: source, ownedPaths: ['config.json'] };
const recipe = { version: 1, unitId: 'fr', kind: 'configuration', obligations: ['locale'],
	artifacts: [{ path: 'config.json', action: 'modify', symbol: 'locale' }], collaborators: [],
	decisions: [{ choice: 'Retain formatting', basis: 'convention', strength: 'suggested' }],
	steps: [{ op: 'configure', target: 0, detail: 'Set locale to fr.' }],
	cases: [{ id: 'fr', input: 'read locale', expect: 'fr' }], exclusions: ['dependency-change'],
	done: { proofRefs: [], predicate: 'existing-review-and-test-gates' } };
const span = { id: 'locale', start: 0, end: Buffer.byteLength(source), shared: false };
const bounds = { mode: 'projection' as const, candidateId: 'retained', baseline: runtimeDigest('base'), source, slices: [slice] };
const proposal = { spans: [span], recipes: [recipe] };

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
test('US-008 ordinary planner preserves spans and designs only for marked build plans', () => {
	const args = { slices: [slice], design: proposal };
	const submit = (policy: unknown) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/vm-tools.mjs', import.meta.url))], {
		encoding: 'utf8', input: JSON.stringify({ policy, call: { name: 'submit_plan', arguments: args } }) });
	const plain = { node: 'thinker_plan', readOnly: true };
	const marked = { ...plain, implementationSpecVersion: 1 };
	const result = submit(marked);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(JSON.parse(result.stdout).answer), args);
	assert.equal(JSON.parse(submit(plain).stdout).rejected, 'schema-policy');
	for (const unsupported of [{ ...marked, node: 'thinker_split' }, { ...marked, adaptive: { version: 2 } }])
		assert.match(submit(unsupported).stderr, /Invalid VM tool proposal/);
});

test('US-009 v1 planner carries ordered recipes but cannot supply manifests', () => {
	const adaptive = {maxDepth:1,maxSteps:4,maxProviderCalls:4,implementationSpecVersion:1};
	const steps = [{id:'fr',goal:'configure',paths:slice.ownedPaths,criteria:['fr'],checks:['proof'],after:[],fallback:[]}];
	const args = {slices:[{...slice,steps}],recipes:[{...recipe,done:{proofRefs:['proof'],predicate:'all-authorized-proofs-match'}}]};
	const submit = (value:unknown) => JSON.parse(spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/vm-tools.mjs',import.meta.url))],{
		encoding:'utf8',input:JSON.stringify({policy:{node:'thinker_plan',readOnly:true,adaptive},call:{name:'submit_plan',arguments:value}})}).stdout);
	assert.deepEqual(JSON.parse(submit(args).answer),args);
	assert.equal(submit({...args,manifests:{}}).rejected,'schema-policy');
	assert.equal(submit({...args,recipes:[]}).rejected,'schema-policy');
});

test('US-009 adopted branch baseline changes binding; v1 cannot silently lose required proofs', () => {
	const branch = { ...bounds, mode: 'branch' as const };
	const plan = compileSlices(branch, proposal);
	assert.notEqual(plan.digest, compileSlices(bounds, proposal).digest);
	assert.notEqual(plan.digest, compileSlices({ ...branch, baseline: runtimeDigest('changed') }, proposal).digest);
	assert.throws(() => compileSlices({ ...bounds, mode: 'v1' }, proposal), /SPEC_UNSUPPORTED_MODE/);
});

test('US-008 retained ordinary input cannot add unreviewed slice fields', () => {
	const text = (extra: object) => JSON.stringify({slices:[{...slice,...extra}],design:proposal});
	assert.deepEqual(readOrdinary(text({})).slices,[slice]);
	for (const extra of [{steps:[]},{readOnly:false},{task:7},{id:'  '},{ownedPaths:['']}])
		assert.throws(() => readOrdinary(text(extra)),/SPEC_FIELD_MISSING/);
	assert.throws(() => readOrdinary('{"unresolved":{}}'),/SPEC_SOURCE_AMBIGUOUS/);
});

test('US-008 exact UTF-8 coverage, retained decision, configuration-only design and split union', () => {
	const plan = compileSlices(bounds, proposal);
	assert.equal(plan.recipes[0]!.kind, 'configuration');
	confirmSlices(plan, 'retained', [slice], plan.digest);
	assert.throws(() => confirmSlices(plan, 'other', [slice], plan.digest), /SPEC_BINDING_STALE/);
	assert.throws(() => confirmSlices(plan, 'retained', [{ ...slice, task: 'other' }], plan.digest), /SPEC_BINDING_STALE/);
	checkPartition(recipe.obligations, [recipe.obligations]);
	for (const groups of [[], [['locale'], ['locale']], [['other']]]) assert.throws(() => checkPartition(recipe.obligations, groups));
	for (const spans of [[{ ...span, start: 1 }], [{ ...span, end: 9 }, { ...span, start: 9, id: 'shared', shared: true }],
		[{ ...span, end: 3 }], [span, span]]) assert.throws(() => compileSlices(bounds, { ...proposal, spans }), /SPEC_/);
	for (const bad of [{ unitId: 'other' }, { obligations: ['unknown'] }, { artifacts: [{ ...recipe.artifacts[0], path: 'other' }] }])
		assert.throws(() => compileSlices(bounds, { ...proposal, recipes: [{ ...recipe, ...bad }] }), /SPEC_/);
});
