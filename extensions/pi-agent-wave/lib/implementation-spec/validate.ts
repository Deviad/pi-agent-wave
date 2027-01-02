import { canonical } from '../runtime-results.ts';
import type { Recipe } from './contract.ts';
import type { Ledger } from './obligations.ts';

const correctable = ['SPEC_FIELD_MISSING', 'SPEC_PHASE_MISMATCH', 'SPEC_CASE_MISSING', 'SPEC_REFERENCE_INVALID'];
export type Issue = ReturnType<typeof issue>;
export function issue(code: string, unitId: string, field: string) {
	return { code, unitId, field, relatedIds: [unitId], correctable: correctable.includes(code) };
}

export function validateRecipes(ledger: Ledger, recipes: readonly Recipe[]): Issue[] {
	if (recipes.length !== ledger.authority.units.length) return [issue('SPEC_REFERENCE_INVALID', 'plan', 'units')];
	return recipes.flatMap((recipe, index) => validateUnitRecipe(ledger, index, recipe));
}

export function validateUnitRecipe(ledger: Ledger, index: number, recipe: Recipe): Issue[] {
	const issues: Issue[] = [];
	const unit = ledger.authority.units[index];
	if (!unit) return [issue('SPEC_REFERENCE_INVALID', 'plan', 'units')];
		const facts = ledger.obligations.filter(o => o.unitId === unit.id);
		function compare(field: string, actual: unknown, expected: unknown, code = 'SPEC_REFERENCE_INVALID') {
			if (canonical(actual) !== canonical(expected)) issues.push(issue(code, unit.id, field));
		}
		compare('artifacts', recipe.artifacts, facts.flatMap(o => o.artifacts), 'SPEC_AUTHORITY_CONFLICT');
		compare('cases', recipe.cases, facts.flatMap(o => o.cases), 'SPEC_CASE_MISSING');
		compare('collaborators', recipe.collaborators, facts.flatMap(o => o.collaborators));
		compare('decisions', recipe.decisions.filter(d => d.strength === 'required'), facts.flatMap(o => o.required));
		compare('done.proofRefs', recipe.done.proofRefs, [unit.checkId], 'SPEC_AUTHORITY_CONFLICT');
		compare('exclusions', recipe.exclusions, facts.flatMap(o => o.exclusions));
		compare('kind', recipe.kind, facts[0]!.kind, 'SPEC_PHASE_MISMATCH');
		compare('obligations', recipe.obligations, facts.map(o => o.id));
	compare('unitId', recipe.unitId, unit.id);
	return issues;
}

export function isSpecCodeCorrectable(code: string): boolean {
	return correctable.includes(code);
}
