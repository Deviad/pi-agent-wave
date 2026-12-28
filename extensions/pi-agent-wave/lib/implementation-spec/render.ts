import { verifyBinding, type BoundPlan } from './compile.ts';

// A grouped step references its own ordered units. Fallback children select
// only their own criteria, even though the slice owns the whole component.
export function projectAssignment(plan: BoundPlan, acceptedDigest: string, stepId: string, sliceId?: string) {
	verifyBinding(plan, acceptedDigest);
	const matches = plan.slices.filter(slice => !sliceId || slice.id === sliceId).flatMap(slice =>
		slice.steps.flatMap(step => {
			if (step.id === stepId) return [step];
			return step.fallback.flatMap(child => {
				if (!child || typeof child !== 'object' || !('id' in child) || child.id !== stepId) return [];
				// The adaptive validator has already checked each child. Resolve
				// the atomic ID against the sealed unit, not caller-provided paths.
				const unit = plan.ledger.authority.units.find(u => u.id === stepId);
				if (!unit || !step.criteria.includes(unit.id)) throw new Error('SPEC_BINDING_STALE');
				return [{ ...step, id: unit.id, criteria: [unit.id], paths: unit.paths }];
			});
		}));
	if (matches.length !== 1) throw new Error('SPEC_REFERENCE_INVALID');
	const step = matches[0]!;
	const recipes = step.criteria.map(id => {
		const recipe = plan.recipes.find(r => r.unitId === id);
		if (!recipe) throw new Error('SPEC_BINDING_STALE');
		return recipe;
	});
	return structuredClone({ implementationSpecVersion: 1, acceptedDigest, stepId, paths: step.paths, recipes,
		parentContext: { exclusions: [...new Set(recipes.flatMap(recipe => recipe.exclusions))] } });
}
