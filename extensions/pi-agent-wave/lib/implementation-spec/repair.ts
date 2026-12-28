import type { AdaptiveBuild } from '../adaptive/build-policy-resolver.ts';
import { deriveRepairPlan, repairAssignment, selectRepairProofs } from '../adaptive/repair-plan.ts';
import { canonical, runtimeDigest } from '../runtime-results.ts';
import { verifyBinding, type BoundPlan } from './compile.ts';
import { decodeRecipe } from './contract.ts';

const wholeToken = (token: string) => new RegExp(`(?<![A-Za-z0-9_-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`);
const canonicalLines = (units: readonly string[]) => units.map(id => `${id}: repair`).join('\n');

function selectUnits(plan: BoundPlan, sliceId: string, text: string): { units: string[]; canonical: string } {
	const slice = plan.slices.find(s => s.id === sliceId);
	const manifest = plan.manifests[sliceId];
	if (!slice || !manifest) throw new Error('SPEC_BINDING_STALE');
	const ids = slice.steps.flatMap(step => step.criteria);
	const sliceUnits = plan.ledger.authority.units.filter(unit => ids.includes(unit.id));
	const criterionCount = new Map<string, number>();
	for (const unit of sliceUnits) criterionCount.set(unit.criterionId, (criterionCount.get(unit.criterionId) ?? 0) + 1);
	const named = new Set<string>();
	for (const unit of sliceUnits) {
		if (wholeToken(unit.id).test(text) || (criterionCount.get(unit.criterionId) === 1 && wholeToken(unit.criterionId).test(text))) named.add(unit.id);
	}
	const lasting = sliceUnits.filter(unit => unit.kind === 'lasting').map(unit => unit.id);
	const seed = ids.filter(id => (named.size ? named.has(id) : true) || lasting.includes(id));
	let selected: string[];
	try {
		const { affected } = selectRepairProofs({ slice, manifest, authority: plan.ledger.authority, findings: canonicalLines(seed) });
		selected = ids.filter(id => affected.has(id));
	} catch {
		// Report phrasing never aborts a gate decision; conservative fallback selects all slice units.
		selected = [...ids];
	}
	return { units: selected, canonical: canonicalLines(selected) };
}

// Raw reviewer reports are prose data, never parsed for scope phrasing: explicit unit/criterion
// mentions narrow, lasting proofs stay covered, and closure is computed over canonical unit lines.
export function findingUnits(plan: BoundPlan, sliceId: string, text: string) {
	return selectUnits(plan, sliceId, text).units;
}

// Canonical unit-only text for preflightRepair so review prose never trips check-authoring guards.
export function markedRepairSelectionText(plan: BoundPlan, sliceId: string, text: string) {
	return selectUnits(plan, sliceId, text).canonical;
}

// The graph supplies validated finding IDs separately. A conservative expansion
// by the historical prose mapper must never expand those IDs automatically.
export function projectRepair(plan: BoundPlan, acceptedDigest: string, sliceId: string, baseDigest: string,
	findings: { text: string; units: readonly string[] }, policy: AdaptiveBuild, inputs: readonly { name: string; sha256: string }[]) {
	verifyBinding(plan, acceptedDigest);
	const slice = plan.slices.find(s => s.id === sliceId);
	const manifest = plan.manifests[sliceId];
	if (!slice || !manifest || policy.digest !== plan.policyDigest) throw new Error('SPEC_BINDING_STALE');
	const selection = selectUnits(plan, sliceId, findings.text);
	if (!findings.units.length || canonical(selection.units) !== canonical(findings.units)) throw new Error('SPEC_SOURCE_AMBIGUOUS');
	const input = { slice, manifest, authority: plan.ledger.authority, findings: selection.canonical };
	const { lasting } = selectRepairProofs(input);
	const ids = selection.units;
	const proofRefs = [...new Set(lasting.map(u => u.checkId))];
	const recipes = ids.map(id => {
		const recipe = plan.recipes.find(r => r.unitId === id);
		if (!recipe) throw new Error('SPEC_BINDING_STALE');
		return decodeRecipe({ ...recipe, artifacts: recipe.artifacts.map(a => ({ ...a, action: 'modify' })),
			done: { ...recipe.done, proofRefs } });
	});
	// currentStep.goal must point the worker at @wave/report-repair (digest bound to the raw report),
	// never bare modify lines that invite a no-op program failing derive_delta's owned-edit check.
	const assignment = repairAssignment(slice, findings.text);
	const repair = deriveRepairPlan({ ...input, assignment, policy, inputs, baseDigest });
	const findingsDigest = runtimeDigest(findings);
	const binding = runtimeDigest({ acceptedDigest, baseDigest, findingsDigest, recipes, repair: repair.accepted.digest });
	return { ...repair, recipes, findingsDigest, binding };
}
