import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { TSchema } from 'typebox';
import {
	canonicalUnit,
	compilePartitionedSpecifications,
	verifyPartition,
	verifyRecoveredProposal,
} from '../lib/implementation-spec/partition.ts';
import { compileSpecifications } from '../lib/implementation-spec/compile.ts';
import { measureSpecProposal, type CapacityMeasurement } from '../lib/implementation-spec/capacity.ts';
import type { RecoveryDraft } from '../lib/implementation-spec/correction.ts';
import { decodeRecipe, type Recipe } from '../lib/implementation-spec/contract.ts';
import { indexObligations, type Ledger, type Obligation } from '../lib/implementation-spec/obligations.ts';
import { compileSlices } from '../lib/implementation-spec/ordinary.ts';
import type { AdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';
import type { PlanAuthority, ProofUnit } from '../lib/adaptive/automatic-contract.ts';
import { canonical } from '../lib/runtime-results.ts';
import { toolsFor } from '../scripts/vm-tools.mjs';
import {
	makeAdaptiveSpec,
	overflowAdaptiveProposal,
	sha256,
	specPolicy,
	scriptPath,
	helperPath,
	testPath,
	toolPolicyFor,
} from './support/spec-recovery-fixture.ts';

type MutableRecipe = {
	version: number;
	unitId: string;
	kind: string;
	obligations: string[];
	artifacts: { path: string; action: string; symbol: string }[];
	collaborators: unknown[];
	decisions: { choice: string; basis: string; strength: string }[];
	steps: { op: string; target: number; detail: string }[];
	cases: { id: string; input: string; expect: string }[];
	exclusions: string[];
	done: { proofRefs: string[]; predicate: string };
};

type TestUnit = {
	id: string;
	parentId?: string;
	goal: string;
	paths: string[];
	after: string[];
	checks: string[];
	recipe: MutableRecipe;
};

type TestPlan = { sourceDigest: string; units: TestUnit[] };
type PartitionOk = Extract<ReturnType<typeof verifyPartition>, { ok: true }>;
type PartitionFail = Extract<ReturnType<typeof verifyPartition>, { ok: false }>;

function tempDir(t: { after: (fn: () => void) => void }, label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `wave-${label}-`));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function mutableRecipe(r: Recipe | MutableRecipe): MutableRecipe {
	return structuredClone(r) as MutableRecipe;
}

function mutableUnit(u: TestUnit): TestUnit {
	return structuredClone(u);
}

function cloneAdaptiveProposal(f: ReturnType<typeof makeAdaptiveSpec>): TestPlan {
	return {
		sourceDigest: f.proposal.sourceDigest,
		units: f.proposal.units.map(u => ({
			id: u.id, goal: u.goal, paths: [...u.paths], after: [...u.after], checks: [...u.checks], recipe: mutableRecipe(u.recipe),
		})),
	};
}

function expectPartitionOk(r: ReturnType<typeof verifyPartition>): PartitionOk {
	assert.equal(r.ok, true, JSON.stringify(r));
	return r as PartitionOk;
}

function expectPartitionFail(r: ReturnType<typeof verifyPartition>, code: string, unitId?: string, field?: string): PartitionFail {
	assert.equal(r.ok, false, `expected partition rejection ${code}, got ok:true`);
	assert.ok(!('plan' in r), 'failed verifyPartition must never expose a partial plan');
	assert.ok(r.issues.length > 0, 'failed verifyPartition must return issues');
	assert.equal(r.issues[0]!.code, code, JSON.stringify(r.issues));
	if (unitId !== undefined) assert.equal(r.issues[0]!.unitId, unitId);
	if (field !== undefined) assert.equal(r.issues[0]!.field, field);
	return r as PartitionFail;
}

function expectRecoveryOk(r: ReturnType<typeof verifyRecoveredProposal>) {
	assert.equal(r.ok, true, JSON.stringify(r));
	return r as Extract<ReturnType<typeof verifyRecoveredProposal>, { ok: true }>;
}

function expectRecoveryFail(r: ReturnType<typeof verifyRecoveredProposal>, code: string) {
	assert.equal(r.ok, false, `expected recovery rejection ${code}, got ok:true`);
	if (!r.ok) {
		assert.equal(r.code, code);
		assert.ok(!('planDigest' in r), 'failed verifyRecoveredProposal must not expose a planDigest');
		assert.ok(!('plan' in r), 'failed verifyRecoveredProposal must not expose a plan');
	}
}

function submitParameters(policy: Record<string, unknown>): TSchema {
	const submit = toolsFor(policy).find((tool: { name: string }) => tool.name === 'submit_plan');
	assert.ok(submit, 'submit_plan tool exists');
	return submit.parameters as TSchema;
}

function asCapacity(m: CapacityMeasurement): Extract<CapacityMeasurement, { kind: 'capacity' }> {
	if (m.kind !== 'capacity') throw new Error(`expected capacity measurement, got ${m.kind}: ${JSON.stringify(m)}`);
	return m;
}

// Valid conservation-shaped 2-child split of timer-green (child A owns scriptPath + timer-script,
// child B owns helperPath + timer-helper). afterB must be [] or ['timer-green-a'] per partition.ts.
function baseSplit(f: ReturnType<typeof makeAdaptiveSpec>, afterB: string[] = []): TestPlan {
	const parentDecisions = structuredClone(f.proposal.units[1]!.recipe.decisions);
	const childRecipe = (unitId: string, obId: string, factIndex: number, detail: string): MutableRecipe => ({
		version: 1,
		unitId,
		kind: 'implementation',
		obligations: [obId],
		artifacts: structuredClone(f.facts[factIndex]!.artifacts) as MutableRecipe['artifacts'],
		collaborators: [],
		decisions: structuredClone(parentDecisions) as MutableRecipe['decisions'],
		steps: [{ op: 'define', target: 0, detail }],
		cases: structuredClone(f.facts[factIndex]!.cases) as MutableRecipe['cases'],
		exclusions: [f.facts[factIndex]!.exclusions[0]!],
		done: { proofRefs: ['timer-green-proof'], predicate: 'all-authorized-proofs-match' },
	});
	return {
		sourceDigest: f.ledger.authority.sourceDigest,
		units: [
			{
				id: f.proposal.units[0]!.id,
				goal: f.proposal.units[0]!.goal,
				paths: [...f.proposal.units[0]!.paths],
				after: [...f.proposal.units[0]!.after],
				checks: [...f.proposal.units[0]!.checks],
				recipe: mutableRecipe(f.proposal.units[0]!.recipe),
			},
			{
				id: 'timer-green-a', parentId: 'timer-green', goal: 'Implement timer CLI',
				paths: [scriptPath], after: [], checks: ['timer-green-proof'],
				recipe: childRecipe('timer-green-a', 'timer-script', 1, 'Define timer CLI entry.'),
			},
			{
				id: 'timer-green-b', parentId: 'timer-green', goal: 'Implement elapsed helper',
				paths: [helperPath], after: afterB, checks: ['timer-green-proof'],
				recipe: childRecipe('timer-green-b', 'timer-helper', 2, 'Define elapsed helper.'),
			},
		],
	};
}

function splitDraft(f: ReturnType<typeof makeAdaptiveSpec>): RecoveryDraft {
	return {
		version: 1,
		mode: 'adaptive',
		sourceDigest: f.ledger.authority.sourceDigest,
		unaffectedCanonical: { 'timer-red': canonicalUnit(f.proposal.units[0]!) },
		affectedUnitIds: ['timer-green'],
	};
}

describe('FR-5 verifyPartition structural and authority conservation', () => {
	test('US-004 accepts a valid independent partition with a full deterministic recompiled plan', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-ok'));
		const baseline = compileSpecifications(f.ledger, f.proposal, f.policy);
		assert.ok(baseline.ok);

		for (const afterB of [[], ['timer-green-a']]) {
			const proposal = baseSplit(f, afterB);
			const r = expectPartitionOk(verifyPartition(f.ledger, proposal, f.policy, splitDraft(f)));
			assert.equal(r.partitionChildCount, 1);
			assert.match(r.plan.digest, /^[a-f0-9]{64}$/);
			assert.notEqual(r.plan.digest, baseline.plan.digest);

			const authorityUnits = r.plan.ledger.authority.units;
			assert.deepEqual(authorityUnits.map(u => u.id), ['timer-red', 'timer-green-a', 'timer-green-b']);
			assert.deepEqual(authorityUnits[1]!.after, ['timer-red']);
			assert.deepEqual(authorityUnits[2]!.after, afterB.length ? ['timer-red', 'timer-green-a'] : ['timer-red']);
			for (const child of authorityUnits.slice(1)) assert.equal(child.checkId, 'timer-green-proof');
			assert.deepEqual(r.plan.recipes.map(recipe => recipe.unitId), ['timer-red', 'timer-green-a', 'timer-green-b']);

			const mergedPaths = authorityUnits.flatMap(u => u.paths).sort();
			const originalPaths = f.ledger.authority.units.flatMap(u => u.paths).sort();
			assert.deepEqual(mergedPaths, originalPaths);

			// Deterministic reassembly: same inputs yield the exact same plan digest.
			const again = expectPartitionOk(verifyPartition(f.ledger, proposal, f.policy, splitDraft(f)));
			assert.equal(again.plan.digest, r.plan.digest);

			// Partitioned entry point delegates to verifyPartition and returns a full plan without partial artifacts.
			const viaCompile = compilePartitionedSpecifications(f.ledger, proposal, f.policy);
			assert.ok(viaCompile.ok);
			assert.equal(viaCompile.plan.digest, r.plan.digest);
		}
	});

	test('compilePartitionedSpecifications delegates non-partitioned proposals to compileSpecifications', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-delegate'));
		const direct = compileSpecifications(f.ledger, f.proposal, f.policy);
		const delegated = compilePartitionedSpecifications(f.ledger, f.proposal, f.policy);
		assert.ok(direct.ok && delegated.ok);
		assert.equal(delegated.plan.digest, direct.plan.digest);
	});

	test('draft binding and parent scope: affectedUnitIds omission, parent in unaffectedCanonical, and sibling canonical pins', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-draft'));
		const draft = splitDraft(f);

		// Positive control: matching draft with unmodified timer-red passes step-1 sibling and scope checks.
		expectPartitionOk(verifyPartition(f.ledger, baseSplit(f), f.policy, draft));

		const wrongAffected = { ...draft, affectedUnitIds: ['timer-red'] };
		expectPartitionFail(verifyPartition(f.ledger, baseSplit(f), f.policy, wrongAffected), 'SPEC_AUTHORITY_CONFLICT', 'timer-green', 'split');

		const parentUnaffected: RecoveryDraft = {
			...draft,
			unaffectedCanonical: {
				...draft.unaffectedCanonical,
				'timer-green': canonicalUnit(f.proposal.units[1]!),
			},
		};
		expectPartitionFail(verifyPartition(f.ledger, baseSplit(f), f.policy, parentUnaffected), 'SPEC_AUTHORITY_CONFLICT', 'timer-green', 'unaffected');

		const tamperSibling = (mutate: (u: TestUnit) => void) => {
			const p = baseSplit(f);
			mutate(p.units[0]!);
			expectPartitionFail(verifyPartition(f.ledger, p, f.policy, draft), 'SPEC_AUTHORITY_CONFLICT', 'timer-red', 'unaffected');
		};
		tamperSibling(u => { u.goal = `${u.goal}!`; });
		tamperSibling(u => { u.paths = [scriptPath]; });
		tamperSibling(u => { u.after = ['timer-green-a']; });
		tamperSibling(u => { u.checks = ['different-proof']; });
		tamperSibling(u => { u.recipe.steps[0]!.detail = 'Tampered sibling detail.'; });
	});

	test('obligation multiset conservation rejects missing, duplicated, empty, and invented obligations', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-obligations'));

		const missing = baseSplit(f);
		missing.units[2]!.recipe.obligations = ['timer-script']; // helper dropped, script duplicated
		expectPartitionFail(verifyPartition(f.ledger, missing, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-b', 'obligations');

		const duplicated = baseSplit(f);
		duplicated.units[2]!.recipe.obligations = ['timer-script'];
		expectPartitionFail(verifyPartition(f.ledger, duplicated, f.policy, splitDraft(f)), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-b', 'obligations');

		const duplicateWithinChild = baseSplit(f);
		duplicateWithinChild.units[1]!.recipe.obligations = ['timer-script', 'timer-script'];
		expectPartitionFail(verifyPartition(f.ledger, duplicateWithinChild, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'obligations');

		const emptyList = baseSplit(f);
		emptyList.units[2]!.recipe.obligations = [];
		expectPartitionFail(verifyPartition(f.ledger, emptyList, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-b', 'obligations');

		const invented = baseSplit(f);
		invented.units[2]!.recipe.obligations = ['invented-obligation'];
		expectPartitionFail(verifyPartition(f.ledger, invented, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-b', 'obligations');
	});

	test('disjoint write sets and exact parent path union are enforced', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-paths'));

		const overlapMissingUnion = baseSplit(f);
		overlapMissingUnion.units[2]!.paths = [scriptPath];
		expectPartitionFail(verifyPartition(f.ledger, overlapMissingUnion, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-b', 'paths');

		const overlapExtra = baseSplit(f);
		overlapExtra.units[1]!.paths = [scriptPath, helperPath];
		expectPartitionFail(verifyPartition(f.ledger, overlapExtra, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-b', 'paths');

		const unownedExtra = baseSplit(f);
		unownedExtra.units[2]!.paths = [helperPath, 'other/file.py'];
		expectPartitionFail(verifyPartition(f.ledger, unownedExtra, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-b', 'paths');

		const duplicateWithinChild = baseSplit(f);
		duplicateWithinChild.units[1]!.paths = [scriptPath, scriptPath];
		expectPartitionFail(verifyPartition(f.ledger, duplicateWithinChild, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'paths');
	});

	test('dependency predecessors: forward, self, dangling, parent, duplicate refs and unaffected predecessor tamper', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-after'));

		const expectAfter = (childIndex: number, after: string[], unitId: string) => {
			const p = baseSplit(f);
			p.units[childIndex]!.after = after;
			expectPartitionFail(verifyPartition(f.ledger, p, f.policy), 'SPEC_AUTHORITY_CONFLICT', unitId, 'after');
		};
		expectAfter(1, ['timer-green-b'], 'timer-green-a'); // forward sibling reference
		expectAfter(2, ['timer-green-b'], 'timer-green-b'); // self reference
		expectAfter(2, ['timer-green-a', 'timer-green-a'], 'timer-green-b'); // duplicate edge
		expectAfter(1, ['nonexistent-unit'], 'timer-green-a'); // dangling ref
		expectAfter(1, ['timer-green'], 'timer-green-a'); // parent id reference

		const predTamper = baseSplit(f);
		predTamper.units[0]!.after = ['timer-green-a'];
		expectPartitionFail(verifyPartition(f.ledger, predTamper, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-red', 'paths');
		expectPartitionFail(verifyPartition(f.ledger, predTamper, f.policy, splitDraft(f)), 'SPEC_AUTHORITY_CONFLICT', 'timer-red', 'unaffected');
	});

	test('proof bindings, child unitId, and completion predicates cannot be weakened or rebound', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-proofs'));

		const emptyChecks = baseSplit(f);
		emptyChecks.units[1]!.checks = [];
		expectPartitionFail(verifyPartition(f.ledger, emptyChecks, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'checks');

		const wrongChecks = baseSplit(f);
		wrongChecks.units[1]!.checks = ['different-proof'];
		expectPartitionFail(verifyPartition(f.ledger, wrongChecks, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'checks');

		const wrongProofRefs = baseSplit(f);
		wrongProofRefs.units[1]!.recipe.done.proofRefs = ['timer-red-proof'];
		expectPartitionFail(verifyPartition(f.ledger, wrongProofRefs, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'done.proofRefs');

		const wrongPredicate = baseSplit(f);
		wrongPredicate.units[1]!.recipe.done.predicate = 'existing-review-and-test-gates';
		expectPartitionFail(verifyPartition(f.ledger, wrongPredicate, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green-a', 'recipe');

		const emptyProofRefs = baseSplit(f);
		emptyProofRefs.units[1]!.recipe.done.proofRefs = [];
		expectPartitionFail(verifyPartition(f.ledger, emptyProofRefs, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green-a', 'recipe');

		const wrongUnitId = baseSplit(f);
		wrongUnitId.units[1]!.recipe.unitId = 'timer-green-b';
		expectPartitionFail(verifyPartition(f.ledger, wrongUnitId, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green-a', 'unitId');

		const stillOverflow = baseSplit(f);
		stillOverflow.units[1]!.recipe.steps[0]!.detail = 'é'.repeat(700);
		expectPartitionFail(verifyPartition(f.ledger, stillOverflow, f.policy), 'SPEC_CAPACITY', 'timer-green-a', 'recipe');
	});

	test('artifact identities, required cases, required decisions, and exclusions stay conserved', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-artifacts'));

		const symbolTamper = baseSplit(f);
		symbolTamper.units[1]!.recipe.artifacts[0]!.symbol = 'other() -> int';
		expectPartitionFail(verifyPartition(f.ledger, symbolTamper, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'artifacts');

		const actionTamper = baseSplit(f);
		actionTamper.units[1]!.recipe.artifacts[0]!.action = 'modify';
		expectPartitionFail(verifyPartition(f.ledger, actionTamper, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'artifacts');

		const pathTamper = baseSplit(f);
		pathTamper.units[1]!.recipe.artifacts[0]!.path = helperPath;
		expectPartitionFail(verifyPartition(f.ledger, pathTamper, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'artifacts');

		const caseTamper = baseSplit(f);
		caseTamper.units[1]!.recipe.cases[0]!.expect = 'always passes without timer';
		expectPartitionFail(verifyPartition(f.ledger, caseTamper, f.policy), 'SPEC_CASE_MISSING', 'timer-green-a', 'cases');

		const casesDropped = baseSplit(f);
		casesDropped.units[1]!.recipe.cases = [];
		expectPartitionFail(verifyPartition(f.ledger, casesDropped, f.policy), 'SPEC_FIELD_MISSING', 'plan', 'proposal');

		// basis 'design' + strength 'required' fails decodeRecipe's predicate check at field 'recipe';
		// basis 'source' passes decodeRecipe and is then rejected against ledger required facts at 'decisions'.
		const requiredBasisDesign = baseSplit(f);
		requiredBasisDesign.units[1]!.recipe.decisions.push({ choice: 'Skip verification', basis: 'design', strength: 'required' });
		expectPartitionFail(verifyPartition(f.ledger, requiredBasisDesign, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green-a', 'recipe');

		const requiredDecision = baseSplit(f);
		requiredDecision.units[1]!.recipe.decisions.push({ choice: 'Skip verification', basis: 'source', strength: 'required' });
		expectPartitionFail(verifyPartition(f.ledger, requiredDecision, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green-a', 'decisions');

		const exclusionTamper = baseSplit(f);
		exclusionTamper.units[1]!.recipe.exclusions = ['changed-exclusion'];
		expectPartitionFail(verifyPartition(f.ledger, exclusionTamper, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green-a', 'exclusions');
	});

	test('changed ownership, cross-unit path transfer, and extra privilege keys are rejected', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-privilege'));

		const siblingScopeTransfer = baseSplit(f);
		siblingScopeTransfer.units[0]!.paths = [testPath, scriptPath];
		expectPartitionFail(verifyPartition(f.ledger, siblingScopeTransfer, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-red', 'paths');

		const childTakesSiblingPath = baseSplit(f);
		childTakesSiblingPath.units[1]!.paths = [scriptPath, testPath];
		expectPartitionFail(verifyPartition(f.ledger, childTakesSiblingPath, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-a', 'paths');

		const extraReadOnly = baseSplit(f);
		const withReadOnly: Record<string, unknown> = { ...extraReadOnly.units[1]!, readOnly: false };
		expectPartitionFail(verifyPartition(f.ledger, { ...extraReadOnly, units: [extraReadOnly.units[0]!, withReadOnly, extraReadOnly.units[2]!] }, f.policy), 'SPEC_REFERENCE_INVALID', 'plan', 'units');

		const extraModel = baseSplit(f);
		const withModel: Record<string, unknown> = { ...extraModel.units[0]!, model: 'other/provider-model' };
		expectPartitionFail(verifyPartition(f.ledger, { ...extraModel, units: [withModel, extraModel.units[1]!, extraModel.units[2]!] }, f.policy), 'SPEC_REFERENCE_INVALID', 'plan', 'units');
	});

	test('unique child IDs, valid id patterns, and known parentId references', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-ids'));

		const dupChild = baseSplit(f);
		dupChild.units[2]!.id = 'timer-green-a';
		expectPartitionFail(verifyPartition(f.ledger, dupChild, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green-a', 'id');

		const collideOther = baseSplit(f);
		collideOther.units[2]!.id = 'timer-red';
		expectPartitionFail(verifyPartition(f.ledger, collideOther, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-red', 'id');

		const collideParent = baseSplit(f);
		collideParent.units[1]!.id = 'timer-green';
		expectPartitionFail(verifyPartition(f.ledger, collideParent, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green', 'id');

		const badPattern = baseSplit(f);
		badPattern.units[1]!.id = 'bad id!';
		expectPartitionFail(verifyPartition(f.ledger, badPattern, f.policy), 'SPEC_REFERENCE_INVALID', 'plan', 'units');

		const unknownParent = baseSplit(f);
		unknownParent.units[1]!.parentId = 'no-such-parent';
		expectPartitionFail(verifyPartition(f.ledger, unknownParent, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-green-a', 'parentId');
	});

	test('split cardinality, simultaneous parent+children, duplicate top-level IDs, and envelope bounds', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-part-cardinality'));

		const oneChild = baseSplit(f);
		oneChild.units = [oneChild.units[0]!, oneChild.units[1]!];
		expectPartitionFail(verifyPartition(f.ledger, oneChild, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green', 'split');

		// MAX_SPLIT_PER_UNIT is 8; 9 children fail the split cardinality check before path checks.
		const nineKids = baseSplit(f);
		const extraKids = Array.from({ length: 7 }, (_, i) => {
			const kid = mutableUnit(nineKids.units[1]!);
			kid.id = `timer-green-x${i}`;
			kid.recipe.unitId = kid.id;
			return kid;
		});
		nineKids.units = [...nineKids.units, ...extraKids];
		expectPartitionFail(verifyPartition(f.ledger, nineKids, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green', 'split');

		// 3 children on a 2-path parent cannot have disjoint non-empty path subsets.
		const threeKidsOverlap = baseSplit(f);
		const thirdOverlap = mutableUnit(threeKidsOverlap.units[1]!);
		thirdOverlap.id = 'timer-green-c';
		thirdOverlap.recipe.unitId = thirdOverlap.id;
		threeKidsOverlap.units.push(thirdOverlap);
		expectPartitionFail(verifyPartition(f.ledger, threeKidsOverlap, f.policy), 'SPEC_AUTHORITY_CONFLICT', 'timer-green-c', 'paths');

		const parentAndKids = baseSplit(f);
		const topParent = mutableUnit(parentAndKids.units[0]!);
		topParent.id = 'timer-green';
		topParent.goal = 'Timer green top-level';
		topParent.paths = [scriptPath, helperPath];
		topParent.after = ['timer-red'];
		topParent.checks = ['timer-green-proof'];
		topParent.recipe = mutableRecipe(f.proposal.units[1]!.recipe);
		parentAndKids.units = [parentAndKids.units[0]!, topParent, parentAndKids.units[1]!, parentAndKids.units[2]!];
		expectPartitionFail(verifyPartition(f.ledger, parentAndKids, f.policy), 'SPEC_REFERENCE_INVALID', 'plan', 'units');

		const dupTop = baseSplit(f);
		dupTop.units = [dupTop.units[0]!, mutableUnit(dupTop.units[0]!), ...f.proposal.units.slice(1).map(u => ({
			id: u.id, goal: u.goal, paths: [...u.paths], after: [...u.after], checks: [...u.checks], recipe: mutableRecipe(u.recipe),
		}))];
		expectPartitionFail(verifyPartition(f.ledger, dupTop, f.policy), 'SPEC_REFERENCE_INVALID', 'timer-red', 'id');

		expectPartitionFail(verifyPartition(f.ledger, { ...baseSplit(f), sourceDigest: '0'.repeat(64) }, f.policy), 'SPEC_BINDING_STALE', 'plan', 'sourceDigest');
		expectPartitionFail(verifyPartition(f.ledger, { ...baseSplit(f), unresolved: true }, f.policy), 'SPEC_SOURCE_AMBIGUOUS', 'plan', 'unresolved');
		expectPartitionFail(verifyPartition(f.ledger, null, f.policy), 'SPEC_FIELD_MISSING', 'plan', 'proposal');
		expectPartitionFail(verifyPartition(f.ledger, {}, f.policy), 'SPEC_BINDING_STALE', 'plan', 'sourceDigest');
		expectPartitionFail(verifyPartition(f.ledger, { sourceDigest: f.ledger.authority.sourceDigest, units: [] }, f.policy), 'SPEC_REFERENCE_INVALID', 'plan', 'units');
		const tooMany = baseSplit(f);
		tooMany.units = Array.from({ length: 129 }, (_, i) => ({ ...mutableUnit(baseSplit(f).units[1]!), id: `u${i}` }));
		expectPartitionFail(verifyPartition(f.ledger, tooMany, f.policy), 'SPEC_REFERENCE_INVALID', 'plan', 'units');
	});

	test('step-5 full plan compilation fails closed without partial plan when a safe successor join is unavailable', (t) => {
		const dir = tempDir(t, 'spec-part-chain-join');
		const f = makeAdaptiveSpec(dir);
		const succPath = 'scripts/time-hook-succ.py';
		const sealed: PlanAuthority = {
			units: [
				{ id: 'parent-unit', paths: [scriptPath, helperPath], after: [], criterionId: 'source', storyId: 'us-001', kind: 'lasting', checkId: 'parent-proof',
					check: { fixture: 'parent.py', digest: sha256('parent'), expectedExit: 0, assertions: [{ key: 'assertion', equals: 'parent' }] } },
				{ id: 'succ-unit', paths: [succPath], after: ['parent-unit'], criterionId: 'source', storyId: 'us-001', kind: 'lasting', checkId: 'succ-proof',
					check: { fixture: 'succ.py', digest: sha256('succ'), expectedExit: 0, assertions: [{ key: 'assertion', equals: 'succ' }] } },
			] as ProofUnit[],
			sourceDigest: sha256(f.sourceText), recovery: false, windows: f.sealed.windows,
		};
		const facts: Obligation[] = [
			{ id: 'ob-script', unitId: 'parent-unit', kind: 'implementation', artifacts: [{ path: scriptPath, action: 'create', symbol: 'main() -> int' }], collaborators: [], cases: [{ id: 'c1', input: 'run', expect: '0' }], exclusions: ['ex1'], required: [] },
			{ id: 'ob-helper', unitId: 'parent-unit', kind: 'implementation', artifacts: [{ path: helperPath, action: 'create', symbol: 'elapsed() -> float' }], collaborators: [], cases: [{ id: 'c2', input: 'elapsed', expect: '>=0' }], exclusions: ['ex2'], required: [] },
			{ id: 'ob-succ', unitId: 'succ-unit', kind: 'implementation', artifacts: [{ path: succPath, action: 'create', symbol: 'succ() -> int' }], collaborators: [], cases: [{ id: 'c3', input: 'succ', expect: '1' }], exclusions: ['ex3'], required: [] },
		];
		const makeRecipe = (unitId: string, obId: string, proof: string) => decodeRecipe({
			version: 1, unitId, kind: 'implementation', obligations: [obId],
			artifacts: facts.find(o => o.id === obId)!.artifacts, collaborators: [],
			decisions: [{ choice: 'pure', basis: 'design', strength: 'suggested' }],
			steps: [{ op: 'define', target: 0, detail: `Define ${unitId} entry.` }],
			cases: facts.find(o => o.id === obId)!.cases, exclusions: facts.find(o => o.id === obId)!.exclusions,
			done: { proofRefs: [proof], predicate: 'all-authorized-proofs-match' },
		});
		const ledger: Ledger = indexObligations(sealed, [{ id: 'source', text: f.sourceText }], facts);
		const unpartitioned = {
			sourceDigest: ledger.authority.sourceDigest,
			units: [
				{ id: 'parent-unit', goal: 'Implement parent', paths: [scriptPath, helperPath], after: [], checks: ['parent-proof'], recipe: makeRecipe('parent-unit', 'ob-script', 'parent-proof') },
				{ id: 'succ-unit', goal: 'Implement successor', paths: [succPath], after: ['parent-unit'], checks: ['succ-proof'], recipe: makeRecipe('succ-unit', 'ob-succ', 'succ-proof') },
			],
		};
		// Unpartitioned parent recipe with both obligations for a valid baseline check:
		const fullParentRecipe = decodeRecipe({
			version: 1, unitId: 'parent-unit', kind: 'implementation', obligations: ['ob-script', 'ob-helper'],
			artifacts: [...facts[0]!.artifacts, ...facts[1]!.artifacts], collaborators: [],
			decisions: [{ choice: 'pure', basis: 'design', strength: 'suggested' }],
			steps: [{ op: 'define', target: 0, detail: 'Define CLI.' }, { op: 'define', target: 1, detail: 'Define helper.' }],
			cases: [...facts[0]!.cases, ...facts[1]!.cases], exclusions: [...facts[0]!.exclusions, ...facts[1]!.exclusions],
			done: { proofRefs: ['parent-proof'], predicate: 'all-authorized-proofs-match' },
		});
		unpartitioned.units[0]!.recipe = fullParentRecipe;
		assert.ok(compileSpecifications(ledger, unpartitioned, specPolicy).ok, 'unpartitioned chain baseline must compile');

		const splitChain = {
			sourceDigest: ledger.authority.sourceDigest,
			units: [
				{ id: 'parent-a', parentId: 'parent-unit', goal: 'Implement main CLI', paths: [scriptPath], after: [], checks: ['parent-proof'], recipe: makeRecipe('parent-a', 'ob-script', 'parent-proof') },
				{ id: 'parent-b', parentId: 'parent-unit', goal: 'Implement elapsed helper', paths: [helperPath], after: [], checks: ['parent-proof'], recipe: makeRecipe('parent-b', 'ob-helper', 'parent-proof') },
				{ id: 'succ-unit', goal: 'Implement successor', paths: [succPath], after: ['parent-unit'], checks: ['succ-proof'], recipe: makeRecipe('succ-unit', 'ob-succ', 'succ-proof') },
			],
		};

		// Conservation checks pass (paths disjoint/exact, obligations partitioned, successor after unchanged
		// at ['parent-unit']), but the successor expands to both children and the full plan compiler has no
		// safe join representation: verifyPartition must fail closed and expose no partial plan.
		const r = verifyPartition(ledger, splitChain, specPolicy);
		expectPartitionFail(r, 'SPEC_CAPACITY', 'plan', 'plan');
		const viaCompile = compilePartitionedSpecifications(ledger, splitChain, specPolicy);
		assert.equal(viaCompile.ok, false);
		assert.ok(!('plan' in viaCompile));

		// Dropping or narrowing the successor's predecessor reference fails earlier at conservation.
		for (const badAfter of [[], ['parent-a'], ['nonexistent']]) {
			const p = structuredClone(splitChain);
			p.units[2]!.after = badAfter;
			expectPartitionFail(verifyPartition(ledger, p, specPolicy), 'SPEC_AUTHORITY_CONFLICT', 'succ-unit', 'paths');
		}
	});
});

function ordinaryFixture(source = 'Use français.') {
	const slice = { id: 'fr', name: 'Locale', task: source, ownedPaths: ['config.json'] };
	const span = { id: 'locale', start: 0, end: Buffer.byteLength(source), shared: false };
	const recipe = {
		version: 1, unitId: 'fr', kind: 'configuration', obligations: ['locale'],
		artifacts: [{ path: 'config.json', action: 'modify', symbol: 'locale' }], collaborators: [],
		decisions: [{ choice: 'Retain formatting', basis: 'convention', strength: 'suggested' }],
		steps: [{ op: 'configure', target: 0, detail: 'Set locale to fr.' }],
		cases: [{ id: 'fr', input: 'read locale', expect: 'fr' }], exclusions: ['dependency-change'],
		done: { proofRefs: [] as string[], predicate: 'existing-review-and-test-gates' },
	};
	const overflowRecipe = { ...recipe, steps: [{ op: 'configure', target: 0, detail: 'é'.repeat(700) }] };
	const policy = { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: source };
	const measured = asCapacity(measureSpecProposal(
		{ slices: [slice], design: { spans: [span], recipes: [overflowRecipe] } },
		{ parameters: submitParameters(policy), policy },
	));
	assert.equal(measured.draft.mode, 'ordinary');
	return { source, slice, span, recipe, overflowRecipe, policy, measured, draft: measured.draft };
}

function v1Fixture() {
	const source = 'Use français.';
	const mkSlice = (id: string) => ({
		id, name: `Locale ${id}`, task: source, ownedPaths: [`${id}.json`],
		steps: [{ id, goal: 'configure', paths: [`${id}.json`], criteria: [id], checks: ['proof-1'], after: [] as string[], fallback: [] as string[] }],
	});
	const slices = [mkSlice('r0'), mkSlice('r1')];
	const mkRecipe = (unitId: string, file: string, detail = 'Set locale to fr.') => ({
		version: 1, unitId, kind: 'configuration', obligations: ['locale'],
		artifacts: [{ path: file, action: 'modify', symbol: 'locale' }], collaborators: [],
		decisions: [{ choice: 'Retain formatting', basis: 'convention', strength: 'suggested' }],
		steps: [{ op: 'configure', target: 0, detail }],
		cases: [{ id: 'fr', input: 'read locale', expect: 'fr' }], exclusions: ['dependency-change'],
		done: { proofRefs: ['proof-1'], predicate: 'all-authorized-proofs-match' },
	});
	const r0 = mkRecipe('r0', 'r0.json');
	const r1 = mkRecipe('r1', 'r1.json');
	const r1Over = mkRecipe('r1', 'r1.json', 'é'.repeat(700));
	const toolPolicy = {
		node: 'thinker_plan', readOnly: true,
		adaptive: { maxDepth: 1, maxSteps: 4, maxProviderCalls: 4, implementationSpecVersion: 1 },
		specRecovery: { maxCorrectionTurns: 2 },
	};
	const measured = asCapacity(measureSpecProposal(
		{ slices, recipes: [r0, r1Over] },
		{ parameters: submitParameters(toolPolicy), policy: toolPolicy },
	));
	assert.equal(measured.draft.mode, 'v1');
	return { slices, r0, r1, r1Over, measured, draft: measured.draft };
}

describe('verifyRecoveredProposal durable binding and revalidation', () => {
	test('adaptive compact repair positive recompiles against frozen ledger and returns deterministic planDigest', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-vrp-adaptive'));
		const record = {
			draft: {
				version: 1 as const, mode: 'adaptive' as const, sourceDigest: f.ledger.authority.sourceDigest,
				unaffectedCanonical: { 'timer-red': canonicalUnit(f.proposal.units[0]!) },
				affectedUnitIds: ['timer-green'],
			},
			policyDigest: 'a'.repeat(64),
			recoveryDigest: f.recoveryPolicy.digest,
		};
		const input = {
			ledger: f.ledger, policy: f.policy, policyDigest: record.policyDigest,
			recoveryDigest: record.recoveryDigest, source: f.sourceText,
		};
		const direct = compileSpecifications(f.ledger, f.proposal, f.policy);
		assert.ok(direct.ok);

		const positive = expectRecoveryOk(verifyRecoveredProposal(record, f.proposal, input));
		assert.equal(positive.partitionChildCount, 0);
		assert.equal(positive.planDigest, direct.plan.digest);
		assert.ok(!('plan' in positive));

		// The overflowing proposal itself is NOT accepted as its own repair (negative matrix checks too).
		expectRecoveryFail(verifyRecoveredProposal(record, overflowAdaptiveProposal(f), input), 'SPEC_CAPACITY');

		// Real measured draft produced by measureSpecProposal also revalidates.
		const pol = toolPolicyFor(f.workflow);
		const measured = asCapacity(measureSpecProposal(overflowAdaptiveProposal(f), {
			parameters: submitParameters(pol), policy: pol, ledger: f.ledger,
		}));
		assert.equal(measured.draft.mode, 'adaptive');
		const viaMeasured = expectRecoveryOk(verifyRecoveredProposal(
			{ draft: measured.draft, policyDigest: record.policyDigest, recoveryDigest: record.recoveryDigest },
			f.proposal, input,
		));
		assert.equal(viaMeasured.planDigest, direct.plan.digest);
	});

	test('adaptive compact repair negative matrix blocks stale bindings, shape loss, authority edits, and remaining overflow', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-vrp-adaptive-neg'));
		const record = {
			draft: {
				version: 1 as const, mode: 'adaptive' as const, sourceDigest: f.ledger.authority.sourceDigest,
				unaffectedCanonical: { 'timer-red': canonicalUnit(f.proposal.units[0]!) },
				affectedUnitIds: ['timer-green'],
			},
			policyDigest: 'a'.repeat(64),
			recoveryDigest: f.recoveryPolicy.digest,
		};
		const input = {
			ledger: f.ledger, policy: f.policy, policyDigest: record.policyDigest,
			recoveryDigest: record.recoveryDigest, source: f.sourceText,
		};

		expectRecoveryFail(verifyRecoveredProposal(record, f.proposal, { ...input, policyDigest: 'b'.repeat(64) }), 'SPEC_BINDING_STALE');
		expectRecoveryFail(verifyRecoveredProposal(record, f.proposal, { ...input, recoveryDigest: '0'.repeat(64) }), 'SPEC_BINDING_STALE');
		expectRecoveryFail(verifyRecoveredProposal(record, null, input), 'SPEC_FIELD_MISSING');
		expectRecoveryFail(verifyRecoveredProposal(record, {}, input), 'SPEC_FIELD_MISSING');
		expectRecoveryFail(verifyRecoveredProposal(record, { units: 'not-an-array' }, input), 'SPEC_FIELD_MISSING');
		expectRecoveryFail(verifyRecoveredProposal(record, [], input), 'SPEC_FIELD_MISSING');
		expectRecoveryFail(verifyRecoveredProposal(record, f.proposal, { policyDigest: record.policyDigest, recoveryDigest: record.recoveryDigest }), 'SPEC_BINDING_STALE');

		const siblingCharTamper = cloneAdaptiveProposal(f);
		siblingCharTamper.units[0]!.recipe.steps[0]!.detail = `${siblingCharTamper.units[0]!.recipe.steps[0]!.detail}x`;
		expectRecoveryFail(verifyRecoveredProposal(record, siblingCharTamper, input), 'SPEC_AUTHORITY_CONFLICT');

		// Dropping timer-red changes units.length (partition-shaped envelope), failing closed at the frozen-ledger boundary.
		const missingUnit = { sourceDigest: f.ledger.authority.sourceDigest, units: [cloneAdaptiveProposal(f).units[1]!] };
		expectRecoveryFail(verifyRecoveredProposal(record, missingUnit, input), 'SPEC_UNSUPPORTED_MODE');

		const badArtifacts = cloneAdaptiveProposal(f);
		badArtifacts.units[1]!.recipe.artifacts[0]!.symbol = 'unauthorizedSymbol()';
		expectRecoveryFail(verifyRecoveredProposal(record, badArtifacts, input), 'SPEC_AUTHORITY_CONFLICT');

		const badProofRefs = cloneAdaptiveProposal(f);
		badProofRefs.units[1]!.recipe.done.proofRefs = ['timer-red-proof'];
		expectRecoveryFail(verifyRecoveredProposal(record, badProofRefs, input), 'SPEC_AUTHORITY_CONFLICT');

		// Un-compacted detail (1400 UTF-8 bytes > 1024 limit) must never be accepted as a compact repair.
		expectRecoveryFail(verifyRecoveredProposal(record, overflowAdaptiveProposal(f), input), 'SPEC_CAPACITY');
	});

	test('adaptive partition repair passes pure verifier but fails closed at production frozen-ledger verify boundary', (t) => {
		const f = makeAdaptiveSpec(tempDir(t, 'spec-vrp-partition'));
		const record = { draft: splitDraft(f), policyDigest: 'a'.repeat(64), recoveryDigest: f.recoveryPolicy.digest };
		const input = {
			ledger: f.ledger, policy: f.policy, policyDigest: record.policyDigest,
			recoveryDigest: record.recoveryDigest, source: f.sourceText,
		};
		// Pure mechanical conservation verifier: a valid 2-child split compiles on a derived authority.
		const direct = verifyPartition(f.ledger, baseSplit(f), f.policy, splitDraft(f));
		assert.ok(direct.ok);

		// Production frozen-ledger boundary: derived child IDs are never accepted as sealed authority unit IDs.
		expectRecoveryFail(verifyRecoveredProposal(record, baseSplit(f), input), 'SPEC_UNSUPPORTED_MODE');

		// Draft completeness and sibling canonical pins still enforced on the pure verifier.
		const partialDraft = { ...splitDraft(f), unaffectedCanonical: {} };
		expectPartitionFail(verifyPartition(f.ledger, baseSplit(f), f.policy, partialDraft), 'SPEC_BINDING_STALE', 'plan', 'unaffected');

		const siblingGoalTamper = baseSplit(f);
		siblingGoalTamper.units[0]!.goal = 'Tampered unaffected goal';
		expectPartitionFail(verifyPartition(f.ledger, siblingGoalTamper, f.policy, splitDraft(f)), 'SPEC_AUTHORITY_CONFLICT', 'timer-red', 'unaffected');

		const siblingPathsTamper = baseSplit(f);
		siblingPathsTamper.units[0]!.paths = [scriptPath];
		expectPartitionFail(verifyPartition(f.ledger, siblingPathsTamper, f.policy, splitDraft(f)), 'SPEC_AUTHORITY_CONFLICT', 'timer-red', 'unaffected');
	});

	test('ordinary compact repair positive revalidates canonical slices, spans, and compact recipes', (t) => {
		const o = ordinaryFixture();
		assert.deepEqual(o.draft.affectedUnitIds, ['r:0']);
		const record = { draft: o.draft, policyDigest: 'p'.repeat(64), recoveryDigest: 'r'.repeat(64) };
		const input = { policyDigest: record.policyDigest, recoveryDigest: record.recoveryDigest, source: o.source };
		const valid = { slices: [o.slice], design: { spans: [o.span], recipes: [o.recipe] } };

		const positive = expectRecoveryOk(verifyRecoveredProposal(record, valid, input));
		assert.equal(positive.partitionChildCount, 0);
		assert.ok(!('planDigest' in positive));

		// compileSlices accepts both projection and branch modes; recovery revalidation of the same slice
		// bytes succeeds and never grants authority to slice canonical edits.
		const branchPlan = compileSlices(
			{ mode: 'branch', source: o.source, baseline: '0'.repeat(64), candidateId: 'branch-recovery', slices: [o.slice] },
			{ spans: [o.span], recipes: [o.recipe] },
		);
		assert.match(branchPlan.digest, /^[a-f0-9]{64}$/);
		expectRecoveryOk(verifyRecoveredProposal(record, valid, input));

		const slicesPathsTamper = structuredClone(valid);
		slicesPathsTamper.slices[0]!.ownedPaths = ['other.json'];
		expectRecoveryFail(verifyRecoveredProposal(record, slicesPathsTamper, input), 'SPEC_AUTHORITY_CONFLICT');

		const slicesTaskTamper = structuredClone(valid);
		slicesTaskTamper.slices[0]!.task = 'changed task';
		expectRecoveryFail(verifyRecoveredProposal(record, slicesTaskTamper, input), 'SPEC_AUTHORITY_CONFLICT');

		const spansTamper = structuredClone(valid);
		spansTamper.design.spans = [{ ...o.span, end: 4 }];
		expectRecoveryFail(verifyRecoveredProposal(record, spansTamper, input), 'SPEC_AUTHORITY_CONFLICT');

		const recipesLenTamper = structuredClone(valid);
		recipesLenTamper.design.recipes = [o.recipe, o.recipe];
		expectRecoveryFail(verifyRecoveredProposal(record, recipesLenTamper, input), 'SPEC_REFERENCE_INVALID');

		expectRecoveryFail(verifyRecoveredProposal(record, { slices: [o.slice], design: { spans: [o.span], recipes: [o.overflowRecipe] } }, input), 'SPEC_CAPACITY');
		expectRecoveryFail(verifyRecoveredProposal(record, valid, { ...input, source: `${o.source}x` }), 'SPEC_SOURCE_AMBIGUOUS');
		expectRecoveryFail(verifyRecoveredProposal(record, valid, { policyDigest: record.policyDigest, recoveryDigest: record.recoveryDigest }), 'SPEC_BINDING_STALE');
		expectRecoveryFail(verifyRecoveredProposal(record, { slices: [o.slice] }, input), 'SPEC_FIELD_MISSING');

		const nonRecipeKeyDraft: RecoveryDraft = { ...o.draft, unaffectedCanonical: { 's:0': canonical(o.recipe) } };
		expectRecoveryFail(verifyRecoveredProposal({ ...record, draft: nonRecipeKeyDraft }, valid, input), 'SPEC_REFERENCE_INVALID');
	});

	test('ordinary 2-slice compact repair pins non-overflowing unaffected recipe canonical bytes', (t) => {
		const src = 'alpha beta';
		const slices = [
			{ id: 'fr', name: 'Locale', task: src, ownedPaths: ['config.json'] },
			{ id: 'other', name: 'Other', task: src, ownedPaths: ['other.json'] },
		];
		const spans = [
			{ id: 'alpha', start: 0, end: 5, shared: false },
			{ id: 'beta', start: 5, end: 10, shared: false },
		];
		const baseRecipe = ordinaryFixture().recipe;
		const r0 = { ...structuredClone(baseRecipe), obligations: ['alpha'] };
		const r1 = { ...structuredClone(baseRecipe), unitId: 'other', obligations: ['beta'], artifacts: [{ path: 'other.json', action: 'modify', symbol: 'other' }] };
		const r1Over = { ...r1, steps: [{ op: 'configure', target: 0, detail: 'é'.repeat(700) }] };
		const pol = { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: src };
		const measured = asCapacity(measureSpecProposal(
			{ slices, design: { spans, recipes: [r0, r1Over] } },
			{ parameters: submitParameters(pol), policy: pol },
		));
		assert.equal(measured.draft.mode, 'ordinary');
		assert.deepEqual(Object.keys(measured.draft.unaffectedCanonical), ['r:0']);

		const record = { draft: measured.draft, policyDigest: 'p'.repeat(64), recoveryDigest: 'r'.repeat(64) };
		const input = { policyDigest: record.policyDigest, recoveryDigest: record.recoveryDigest, source: src };
		expectRecoveryOk(verifyRecoveredProposal(record, { slices, design: { spans, recipes: [r0, r1] } }, input));

		const r0Tamper = structuredClone(r0);
		r0Tamper.cases[0]!.expect = 'changed by repair';
		expectRecoveryFail(verifyRecoveredProposal(record, { slices, design: { spans, recipes: [r0Tamper, r1] } }, input), 'SPEC_AUTHORITY_CONFLICT');

		const r0StepTamper = structuredClone(r0);
		r0StepTamper.steps[0]!.detail = 'Compacted but unauthorized.';
		expectRecoveryFail(verifyRecoveredProposal(record, { slices, design: { spans, recipes: [r0StepTamper, r1] } }, input), 'SPEC_AUTHORITY_CONFLICT');
	});

	test('v1 compact repair positive and negative matrix (draft.mode === v1 branch)', (t) => {
		const v = v1Fixture();
		assert.equal(v.draft.recipeCount, 2);
		assert.deepEqual(Object.keys(v.draft.unaffectedCanonical), ['r:0']);
		const record = { draft: v.draft, policyDigest: 'v'.repeat(64), recoveryDigest: 'r'.repeat(64) };
		const input = { policyDigest: record.policyDigest, recoveryDigest: record.recoveryDigest };
		const valid = { slices: v.slices, recipes: [v.r0, v.r1] };

		const positive = expectRecoveryOk(verifyRecoveredProposal(record, valid, input));
		assert.equal(positive.partitionChildCount, 0);
		assert.ok(!('planDigest' in positive));

		expectRecoveryFail(verifyRecoveredProposal(record, { slices: v.slices, recipes: [v.r0] }, input), 'SPEC_REFERENCE_INVALID');

		const slicesMut = structuredClone(v.slices);
		slicesMut[0]!.task = 'changed';
		expectRecoveryFail(verifyRecoveredProposal(record, { slices: slicesMut, recipes: [v.r0, v.r1] }, input), 'SPEC_AUTHORITY_CONFLICT');

		const r0Mut = { ...v.r0, steps: [{ ...v.r0.steps[0]!, detail: 'Changed detail.' }] };
		expectRecoveryFail(verifyRecoveredProposal(record, { slices: v.slices, recipes: [r0Mut, v.r1] }, input), 'SPEC_AUTHORITY_CONFLICT');

		expectRecoveryFail(verifyRecoveredProposal(record, { slices: v.slices, recipes: [v.r1, v.r0] }, input), 'SPEC_AUTHORITY_CONFLICT');

		// Reach criteria[i] vs decoded.unitId directly by unpinning unaffected recipes.
		const unpinnedDraft: RecoveryDraft = { ...v.draft, unaffectedCanonical: {} };
		const unpinnedRecord = { ...record, draft: unpinnedDraft };
		const wrongUnitId = { ...v.r1, unitId: 'r0' };
		expectRecoveryFail(verifyRecoveredProposal(unpinnedRecord, { slices: v.slices, recipes: [v.r0, wrongUnitId] }, input), 'SPEC_REFERENCE_INVALID');

		// ids.length !== recipes.length when slices steps carry fewer criteria than recipes.
		const noStepsSlices = structuredClone(v.slices);
		noStepsSlices[0]!.steps = [];
		const noStepsDraft: RecoveryDraft = { ...unpinnedDraft, slicesCanonical: canonical(noStepsSlices) };
		expectRecoveryFail(verifyRecoveredProposal({ ...record, draft: noStepsDraft }, { slices: noStepsSlices, recipes: [v.r0, v.r1] }, input), 'SPEC_REFERENCE_INVALID');

		// Recipe still over the 1024-byte string limit is rejected with SPEC_CAPACITY.
		expectRecoveryFail(verifyRecoveredProposal(record, { slices: v.slices, recipes: [v.r0, v.r1Over] }, input), 'SPEC_CAPACITY');

		const nonRKeyDraft: RecoveryDraft = { ...v.draft, unaffectedCanonical: { 's:0': canonical(v.r0) } };
		expectRecoveryFail(verifyRecoveredProposal({ ...record, draft: nonRKeyDraft }, valid, input), 'SPEC_REFERENCE_INVALID');

		const unknownModeDraft = { ...v.draft, mode: 'unsupported-mode' as RecoveryDraft['mode'] };
		expectRecoveryFail(verifyRecoveredProposal({ ...record, draft: unknownModeDraft }, valid, input), 'SPEC_UNSUPPORTED_MODE');
	});
});
