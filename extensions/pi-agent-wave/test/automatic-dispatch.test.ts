import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freezeAdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';
import { compilePlan } from '../lib/adaptive/plan-compiler.ts';
import { validatePlan } from '../lib/adaptive/step-plan-validator.ts';
import { automaticEnvelope } from '../lib/adaptive/automatic-dispatch.ts';
import { repairAssignment } from '../lib/adaptive/repair-plan.ts';
import { runtimeDigest } from '../lib/runtime-results.ts';

const model = 'fixture/test';
const windows = {[model]:{contextWindow:65536,maxTokens:4096}};
const policy = freezeAdaptiveBuild({version:1,enabled:true},true,[model],windows)!;
const unit = {id:'locale',storyId:'us-001',criterionId:'a1',after:[],paths:['settings.json'],kind:'lasting' as const,
	checkId:'check-locale',check:{fixture:'locale.py',digest:'f'.repeat(64),expectedExit:0 as const,assertions:[{key:'locale',equals:'en-GB'}]}};
const authority = {sourceDigest:'a'.repeat(64),units:[unit],windows,recovery:true};
const inputs = [{name:unit.check.fixture,sha256:unit.check.digest}];
const proposal = {sourceDigest:authority.sourceDigest,units:[{id:unit.id,after:[],paths:unit.paths,goal:'Change locale',checks:[unit.checkId]}]};
const plan = compilePlan(authority,proposal,policy);
const accepted = validatePlan(plan.slices[0],plan.manifests.locale,policy,inputs);
const initial = {assignment:'Change locale',model,authority,policy,accepted,inputs,identity:runtimeDigest(plan),baseDigest:runtimeDigest('head')};

test('A19 bound implementation never changes assignment or carries an unapproved repair', () => {
	const first = automaticEnvelope(initial);
	assert.equal(first.automatic.version,2);
	assert.throws(() => automaticEnvelope({...initial,assignment:'something else'}),/adaptive_plan/);
	assert.throws(() => automaticEnvelope({...initial,model:'other/route'}),/adaptive_plan/);
	assert.equal(automaticEnvelope(initial).automatic.binding,first.automatic.binding);
});
test('A21 repair binds the actual accepted postimage and full findings, not a rejected patch', () => {
	const assignment = 'Change locale\n\nRequired feedback:\nFix settings.json\nVERDICT: FAIL';
	const input = {...initial,assignment,repair:true};
	const repair = automaticEnvelope(input);
	assert.deepEqual(repair.automatic.repair,{recheck:[]});
	assert.notEqual(repair.automatic.binding,automaticEnvelope({...input,baseDigest:runtimeDigest('another base')}).automatic.binding);
	assert.throws(() => automaticEnvelope({...input,assignment:assignment.replace('Fix','Add a new check for')}),/needs_approval/);
	assert.throws(() => automaticEnvelope({...input,assignment:'Change locale'}),/findings/);
});
test('A22 a bounded store assignment pages the exact retained findings, never inlines them', () => {
	const findings = 'Fix settings.json\nVERDICT: FAIL';
	const bounded = repairAssignment(accepted.slice,findings);
	assert.match(bounded,/read_files.*@wave\/report-repair/);
	const input = {...initial,assignment:bounded,repair:true,findings};
	assert.deepEqual(automaticEnvelope(input).automatic.repair,{recheck:[]});
	// A legacy inline assignment carrying the same findings stays dispatchable.
	const inline = automaticEnvelope({...initial,assignment:`Change locale\n\nRequired feedback:\n${findings}`,repair:true,findings});
	assert.deepEqual(inline.automatic.repair,{recheck:[]});
	// Separate findings must bind the assignment; a mismatched or unbound pair is refused before the transition.
	assert.throws(() => automaticEnvelope({...input,findings:'Fix other.txt\nVERDICT: FAIL'}),/adaptive_plan/);
	assert.throws(() => automaticEnvelope({...input,assignment:'Change locale'}),/adaptive_plan/);
});
