import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { compilePlan } from '../lib/adaptive/plan-compiler.ts';
import { freezeAdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';
import type { PlanAuthority, ProofUnit } from '../lib/adaptive/automatic-contract.ts';

import { decodeRecipe } from '../lib/implementation-spec/contract.ts';
import { readFileSync } from 'node:fs';
const example = JSON.parse(readFileSync(new URL('./support/timer-recipe.json', import.meta.url), 'utf8'));
test('US-002 strict recipe and marked tool parity', () => {
	const recipe = decodeRecipe(example);
	assert.deepEqual(recipe, example);
	const call = (value: unknown) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/vm-tools.mjs', import.meta.url))], {
		encoding: 'utf8', input: JSON.stringify({ policy: { node: 'thinker_plan', readOnly: true, adaptive: { version: 2, implementationSpecVersion: 1 } },
			call: { name: 'submit_plan', arguments: { sourceDigest: hash(mixed), units: [{ ...fixture().proposal.units[0], recipe: value }] } } }) });
	const result = call(recipe);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(JSON.parse(result.stdout).answer).units[0].recipe, recipe);
	for (const bad of [{ command: 'x' }, { kind: 'unknown' }, { cases: [...recipe.cases, recipe.cases[0]] },
		{ done: { ...recipe.done, route: 'new' } }, { steps: [{ op: 'define', target: 0, detail: 'x' }] },
		{ steps: [{ op: 'arrange', target: 1, detail: 'x' }] }, { artifacts: [] }, { obligations: ['  '] },
		{ exclusions: ['```x```'] }, { exclusions: ['🙂'.repeat(257)] }]) {
		assert.throws(() => decodeRecipe({ ...recipe, ...bad }), /SPEC_/);
	}
});
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const windows = { first: { contextWindow: 32000, maxTokens: 4000 } };
const policy = freezeAdaptiveBuild({ version: 1, enabled: true, defaults: { profile: 'cohesive' } }, true, ['first'], windows)!;
const script = 'scripts/time-hook-command.py';
const testPath = 'tests/architecture/test_hook_command_timer.py';
const mixed = `Add a failing timer test in ${testPath}, then implement ${script}.`;
function fixture(text = mixed) {
	const paths = text === mixed ? [testPath, script] : ['config.json'];
	const units = paths.map((path, i): ProofUnit => {
		const red = path === testPath;
		const id = red ? 'timer-red' : i ? 'timer-green' : 'locale';
		return { id, paths: [path], after: i ? ['timer-red'] : [], criterionId: 'source', storyId: 'us-001',
			kind: red ? 'transitional' : 'lasting', checkId: `${id}-proof`, check: { fixture: `${id}.py`, digest: hash(id),
				expectedExit: red ? 1 : 0, assertions: [{ key: 'assertion', equals: id }] } };
	});
	const sealed: PlanAuthority = { units, sourceDigest: hash(text), recovery: false, windows };
	const proposal = { sourceDigest: sealed.sourceDigest, units: units.map(({ id, paths, after, checkId }) =>
		({ id, goal: `Work on ${id}`, paths, after, checks: [checkId] })) };
	return { sealed, proposal, criteria: [{ id: 'source', text }] };
}
import { indexObligations, type Obligation } from '../lib/implementation-spec/obligations.ts';
function timer() {
	const { sealed, criteria, proposal } = fixture();
	const red = decodeRecipe(example);
	const green = decodeRecipe({ ...red, unitId: 'timer-green', obligations: ['timer-script'], kind: 'implementation',
		artifacts: [{ path: script, action: 'create', symbol: 'main() -> int' }], collaborators: [],
		decisions: [{ choice: 'Use a function', basis: 'design', strength: 'suggested' }],
		steps: [{ op: 'define', target: 0, detail: 'Forward literal argv and write an exclusive report.' },
			{ op: 'return', target: 0, detail: 'Return the child status.' }], exclusions: ['test-write'],
		done: { ...red.done, proofRefs: ['timer-green-proof'] } });
	const recipes = [red, green];
	const facts: Obligation[] = recipes.map(r => ({ id: r.obligations[0]!, unitId: r.unitId, kind: r.kind,
		artifacts: r.artifacts, collaborators: r.collaborators, cases: r.cases, exclusions: r.exclusions,
		required: r.decisions.filter(d => d.strength === 'required') }));
	return { sealed, criteria, facts, proposal: { ...proposal, units: proposal.units.map((unit, i) => ({ ...unit, recipe: recipes[i]! })) } };
}
test('US-003 ledger partitions by trusted facts and ordered proofs, never prose', () => {
	const { sealed, criteria, facts } = timer();
	const ledger = indexObligations(sealed, criteria, facts);
	assert.equal(ledger.criteria[0]!.text, mixed);
	assert.deepEqual(ledger.obligations.map(o => o.id), ['timer-test', 'timer-script']);
	for (const invalid of [[], [...facts, facts[0]!], [facts[1]!], [{ ...facts[0]!, kind: 'implementation' as const }, facts[1]!]])
		assert.throws(() => indexObligations(sealed, criteria, invalid), /SPEC_/);
	sealed.units[0]!.after.push('timer-green');
	assert.throws(() => indexObligations(sealed, criteria, facts), /SPEC_REFERENCE_INVALID/);
	assert.deepEqual(ledger.authority.units[0]!.after, []);
});
import { compileSpecifications, verifyBinding } from '../lib/implementation-spec/compile.ts';
function design() {
	const { sealed, criteria, facts, proposal } = timer();
	const ledger = indexObligations(sealed, criteria, facts);
	const result = compileSpecifications(ledger, proposal, policy);
	assert.ok(result.ok, JSON.stringify(result));
	return result.plan;
}
test('US-004 exact design, source and proofs bound; no partial success or raw error data', () => {
	const plan = design();
	assert.equal(plan.digest, design().digest);
	assert.equal(plan.ledger.criteria[0]!.text, mixed);
	assert.equal(plan.recipes.length, 2);
	assert.doesNotMatch(plan.slices[0]!.steps[0]!.goal, /then implement|Work on/);
	verifyBinding(plan, plan.digest);
	for (const mutate of [(p: typeof plan) => p.slices[0]!.steps[0]!.paths.push(script),
		(p: typeof plan) => p.ledger.authority.units[0]!.check.expectedExit = 0,
		(p: typeof plan) => p.recipes.reverse()]) {
		const changed = structuredClone(plan);
		mutate(changed);
		assert.throws(() => verifyBinding(changed, plan.digest), /SPEC_BINDING_STALE/);
	}
	const { sealed, criteria, facts, proposal } = timer();
	const ledger = indexObligations(sealed, criteria, facts);
	const first = proposal.units[0]!;
	for (const change of [{ obligations: ['canary'] }, { cases: first.recipe.cases.slice(1) }, { collaborators: [] },
		{ decisions: [{ choice: 'canary', strength: 'required', basis: 'source' }] },
		{ done: { ...first.recipe.done, proofRefs: ['canary'] } }, { artifacts: [{ ...first.recipe.artifacts[0], path: script }] }]) {
		const result = compileSpecifications(ledger, { ...proposal, units: [{ ...first, recipe: { ...first.recipe, ...change } }, proposal.units[1]] }, policy);
		assert.equal(result.ok, false);
		assert.doesNotMatch(JSON.stringify(result), /canary|"plan"/);
	}
});
import { correctPlan, claimCorrection, decideCorrection } from '../lib/implementation-spec/correction.ts';
import { issue } from '../lib/implementation-spec/validate.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('US-005 one durable claim per logical operation, including format failures and crash', () => {
	const home = mkdtempSync(join(tmpdir(), 'spec-claim-'));
	const key = { runId: 'run', operationId: 'plan', scope: hash(mixed), implementationSpecVersion: 1 as const };
	const issues = [issue('SPEC_CASE_MISSING', 'timer-red', 'cases')];
	const budget = { calls: 1, remainingMs: 2000, requiredMs: 1000, tokens: 200, requiredTokens: 200 };
	try {
		for (const change of [{ calls: 0 }, { tokens: 199 }, { remainingMs: 999 }, { requiredMs: NaN }])
			assert.equal(decideCorrection('available', issues, { ...budget, ...change }).action, 'block');
		for (const state of ['cancelled', 'format-used', 'uncertain'] as const)
			assert.equal(decideCorrection(state, issues, budget).action, 'block');
		assert.equal(decideCorrection('available', [...issues, issue('SPEC_AUTHORITY_CONFLICT', 'plan', 'paths')], budget).action, 'block');
		assert.equal(claimCorrection(home, key, 'available', issues, budget).action, 'correct');
		assert.equal(claimCorrection(home, { ...key }, 'available', issues, budget).action, 'block');
	} finally { rmSync(home, { recursive: true, force: true }); }
});
test('US-005 owner shares one send across malformed and semantic proposals, cancellation and lost replies', async t => {
	const directory = mkdtempSync(join(tmpdir(), 'spec-owner-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const { sealed, criteria, facts, proposal } = timer();
	const ledger = indexObligations(sealed, criteria, facts);
	const owner = { directory, runId: 'run', operationId: 'plan', ledger, policy, state: () => 'available' as const,
		budget: { calls: 1, remainingMs: 2000, requiredMs: 1000, tokens: 200, requiredTokens: 200 } };
	const bad = structuredClone(proposal);
	bad.units[0]!.recipe.cases.pop();
	let sends = 0;
	const respond = async () => { sends++; return proposal; };
	assert.equal((await correctPlan(owner, { ...proposal, sourceDigest: hash('other') }, respond)).ok, false);
	assert.equal(sends, 0);
	assert.equal((await correctPlan(owner, bad, respond)).ok, true);
	assert.equal((await correctPlan(owner, null, respond)).ok, false);
	const lost = { ...owner, operationId: 'lost' };
	assert.equal((await correctPlan(lost, null, async () => { throw new Error('lost'); })).ok, false);
	assert.equal((await correctPlan(lost, bad, respond)).ok, false);
	let checks = 0;
	assert.equal((await correctPlan({ ...owner, operationId: 'cancel', state: () => ++checks === 1 ? 'available' : 'cancelled' }, bad, respond)).ok, false);
	assert.equal((await correctPlan({ ...owner, operationId: 'invalid' }, null, async () => bad)).ok, false);
	assert.equal(sends, 1);
});
import { projectAssignment } from '../lib/implementation-spec/render.ts';
test('US-006 scoped broker wire contains no mixed parent or future write grant', () => {
	const plan = design();
	const slice = plan.slices[0]!;
	for (const [i, step] of slice.steps.entries()) {
		const assignment = projectAssignment(plan, plan.digest, step.id);
		for (const native of [true, false]) {
			const request = wire({ ...slice, task: mixed, active: i, assignment, native });
			assert.doesNotMatch(JSON.stringify(request), /then implement|Mandatory RED|Work on/);
			assert.match(JSON.stringify(request.tools), /submit_changes/);
			assert.deepEqual(request.user.owned, step.paths);
			assert.deepEqual(request.user.task, [request.user.currentStep.goal]);
			assert.deepEqual(request.user.recipes, [plan.recipes[i]]);
			assert.deepEqual(request.user.verifiedCriteria, step.after);
			assert.deepEqual(request.user.parentContext, { exclusions: plan.recipes[i]!.exclusions });
		}
		assert.throws(() => wire({ ...slice, active: i, assignment, budget: 128 }), /workflow_context_too_large/);
	}
	assert.throws(() => projectAssignment(plan, hash('stale'), slice.id), /SPEC_BINDING_STALE/);
	assert.throws(() => projectAssignment(plan, plan.digest, 'missing'), /SPEC_REFERENCE_INVALID/);
});
import { bindInitialV1, initialV1Envelope } from '../lib/implementation-spec/dispatch.ts';
test('US-009 explicit v1 binds native fixtures and projects only the selected fallback', () => {
	const plan = design();
	const slice = plan.slices[0]!;
	const inputs = plan.ledger.authority.units.map(u => ({ name: u.check.fixture, sha256: u.check.digest }));
	const steps = slice.steps.map(s => ({ ...s, goal: mixed }));
	const grouped = { id: 'group', paths: slice.ownedPaths, goal: mixed, criteria: steps.flatMap(s => s.criteria),
		checks: [...new Set(steps.flatMap(s => s.checks))], after: [], fallback: steps };
	const request = { candidateId: 'retained', slice: { ...slice, steps: [grouped] }, manifest: plan.manifests[slice.id],
		policy, inputs, recipes: plan.recipes };
	const digest = bindInitialV1(request);
	const envelope = initialV1Envelope(request, digest, 'first');
	assert.equal('automatic' in envelope, false);
	assert.doesNotMatch(JSON.stringify(envelope), /then implement/);
	assert.deepEqual(envelope.plan.specifications['timer-red']!.recipes, [plan.recipes[0]]);
	assert.deepEqual(envelope.plan.specifications.group!.recipes, plan.recipes);
	const requestBody = wire({...slice, v1:true, steps:envelope.plan.steps[0]!.fallback, assignment:envelope.plan.specifications['timer-red']});
	assert.deepEqual(requestBody.user.recipes,[plan.recipes[0]]);
	assert.doesNotMatch(JSON.stringify(requestBody), /legacy mixed plan|@wave\/report-0/);
	assert.throws(() => initialV1Envelope({ ...request, candidateId: 'other' }, digest, 'first'), /SPEC_BINDING_STALE/);
	assert.throws(() => bindInitialV1({ ...request, inputs: [] }), /adaptive_plan/);
	assert.throws(() => bindInitialV1({ ...request, recipes: [] }), /SPEC_/);
});
import { specificationEnvelope } from '../lib/implementation-spec/dispatch.ts';
test('US-006 trusted dispatch derives every assignment and seals recovery against the accepted design', () => {
	const plan = design();
	const request = { plan, acceptedDigest: plan.digest, sliceId: plan.slices[0]!.id, policy, model: 'first',
		identity: hash('identity'), baseDigest: hash('base'), inputs: plan.ledger.authority.units.map(u => ({ name: u.check.fixture, sha256: u.check.digest })) };
	const envelope = specificationEnvelope(request);
	for (const step of envelope.plan.steps) assert.deepEqual(envelope.plan.specifications[step.id], projectAssignment(plan, plan.digest, step.id));
	assert.notEqual(envelope.automatic.binding, specificationEnvelope({ ...request, baseDigest: hash('replacement') }).automatic.binding);
	assert.throws(() => specificationEnvelope({ ...request, acceptedDigest: hash('other') }), /SPEC_BINDING_STALE/);
	assert.throws(() => specificationEnvelope({ ...request, inputs: [] }));
});
import { projectRepair } from '../lib/implementation-spec/repair.ts';
test('US-007 repair binds accepted design, findings and applied base with lasting checks only', () => {
	const plan = design();
	const findings = { text: 'timer-green loses status', units: ['timer-green'] };
	const repair = (base = hash('base'), data = findings) => projectRepair(plan, plan.digest, 'timer-red', base, data, policy,
		plan.ledger.authority.units.map(u => ({ name: u.check.fixture, sha256: u.check.digest })));
	const current = repair();
	const request = { plan, acceptedDigest: plan.digest, sliceId: 'timer-red', policy, model: 'first', identity: hash('op'),
		baseDigest: hash('base'), findings: findings.text, inputs: plan.ledger.authority.units.map(u => ({name:u.check.fixture,sha256:u.check.digest})) };
	const envelope = specificationEnvelope(request);
	assert.deepEqual(envelope.automatic.repair, { recheck: current.recheck });
	const step = envelope.plan.steps[0]!;
	const assignment = envelope.plan.specifications[step.id]!;
	const item = { ...current.accepted.slice, steps: envelope.plan.steps, task: mixed, assignment };
	assert.throws(() => wire(item), /SPEC_BINDING_STALE/);
	const output = wire({ ...item, repair: envelope.automatic.repair, report: JSON.stringify({ task: plan.slices[0]!.task, answer: findings.text }) });
	assert.ok(output.user.inventory['@wave/report-repair']);
	assert.deepEqual(output.user.recipes, current.recipes);
	assert.equal(output.user.parentContext.findingsDigest, current.findingsDigest);
	assert.doesNotMatch(JSON.stringify(output.user), /then implement|Mandatory RED/);
	// Raw review prose never throws in decide/envelope selection: unnamed prose selects all slice units conservatively.
	const prose = 'The timer writes timing to stdout; please add a regression test and keep timer.py non-empty.\nVERDICT: FAIL';
	const proseEnvelope = specificationEnvelope({ ...request, findings: prose });
	assert.deepEqual(proseEnvelope.automatic.repair, specificationEnvelope({ ...request, findings: `${prose}\n` }).automatic.repair);
	assert.throws(() => specificationEnvelope({...request,replay:{directory:'fake',attempt:'fake',head:'fake',elapsedMs:0}}), /SPEC_BINDING_STALE/);
	assert.deepEqual(current.recipes.map(r => r.unitId), ['timer-green']);
	assert.deepEqual(current.recipes[0]!.done.proofRefs, ['timer-green-proof']);
	assert.equal(current.recipes[0]!.artifacts[0]!.action, 'modify');
	assert.deepEqual(current.accepted.slice.steps[0]!.paths, [script]);
	assert.notEqual(current.binding, repair(hash('new')).binding);
	assert.notEqual(current.binding, repair(undefined, { ...findings, text: 'timer-green loses argv' }).binding);
	// Mismatched explicit units vs. text are refused by projectRepair, whereas prose itself never throws.
	assert.throws(() => projectRepair(plan, plan.digest, 'timer-red', hash('base'),
		{ text: 'unclear prose', units: ['timer-green'] }, policy,
		plan.ledger.authority.units.map(u => ({ name: u.check.fixture, sha256: u.check.digest }))), /SPEC_SOURCE_AMBIGUOUS/);
});

test('US-007b marked repair selection is deterministic on raw review prose and never trips check-authoring guards', async () => {
	const { findingUnits } = await import('../lib/implementation-spec/repair.ts');
	const plan = design();
	const sliceId = plan.slices[0]!.id;
	const prose = [
		'- `scripts/time-hook-command.py` does not preserve exit 37 and prints extra output to stdout.',
		'- Add a regression test for non-empty reports; avoid using PATH tricks.',
		'',
		'VERDICT: FAIL',
	].join('\n');
	const units = findingUnits(plan, sliceId, prose);
	assert.deepEqual(units, ['timer-red', 'timer-green']);
	// Naming one unit explicitly still includes lasting proofs and dependency closure deterministically.
	const one = findingUnits(plan, sliceId, 'timer-green: exits 0 on failing child');
	assert.ok(one.includes('timer-green'));
	assert.deepEqual(findingUnits(plan, sliceId, `${one.map(id => `${id}: repair`).join('\n')}\n`), one);
	const request = { plan, acceptedDigest: plan.digest, sliceId, policy, model: 'first', identity: hash('op'),
		baseDigest: hash('base'), findings: prose, inputs: plan.ledger.authority.units.map(u => ({ name: u.check.fixture, sha256: u.check.digest })) };
	const envelope = specificationEnvelope(request);
	assert.ok(envelope.plan.steps.length === 1);
	for (const r of envelope.plan.specifications[envelope.plan.steps[0]!.id]!.recipes) {
		assert.equal(r.artifacts.every(a => a.action === 'modify'), true);
	}
});
function wire(slice: unknown) {
	const result = spawnSync('python3', ['-B', fileURLToPath(new URL('./support/spec-wire.py', import.meta.url))],
		{ encoding: 'utf8', input: JSON.stringify(slice) });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}
test('US-001 historical wire control and single-phase parity', () => {
	for (const text of [mixed, 'Set locale to en-GB.']) {
		const { sealed, proposal, criteria } = fixture(text);
		const plan = compilePlan(sealed, proposal, policy, criteria);
		const slice = plan.slices[0]!;
		const { user, system } = wire(slice);
		assert.match(system, /Only the current step is authorized/);
		assert.deepEqual(user.task, [user.currentStep.goal]);
		assert.deepEqual(user.currentStep.paths, sealed.units[0]!.paths);
		assert.deepEqual(user.currentStep.checks, [sealed.units[0]!.checkId]);
		for (const unit of sealed.units) assert.deepEqual(plan.manifests[slice.id]!.checks[unit.checkId], unit.check);
		if (text === mixed) {
			assert.match(user.currentStep.goal, /Mandatory RED.*then implement scripts/);
			assert.match(user.parentContext[0], /then implement scripts/);
		}
		else assert.ok(user.task[0].includes(text));
	}
});
