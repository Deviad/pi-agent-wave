import type { Criterion, PlanAuthority } from '../adaptive/automatic-contract.ts';
import { guestPathSupported } from '../runtime-staging.ts';
import type { Recipe } from './contract.ts';

// Supplied by trusted catalog adapters, never taken from the plan proposal.
export type Obligation = Pick<Recipe, 'kind' | 'unitId' | 'artifacts' | 'collaborators' | 'cases' | 'exclusions'> & {
	readonly id: string; readonly required: Recipe['decisions'];
};
export type Ledger = {
	readonly implementationSpecVersion: 1;
	readonly criteria: readonly Pick<Criterion, 'id' | 'text'>[];
	readonly authority: PlanAuthority;
	readonly obligations: readonly Obligation[];
};

function distinct(values: readonly string[]) {
	if (new Set(values).size !== values.length || values.some(v => !v.trim())) throw new Error('SPEC_REFERENCE_INVALID');
}

export function indexObligations(authority: PlanAuthority, criteria: Ledger['criteria'], obligations: readonly Obligation[]): Ledger {
	distinct(criteria.map(c => c.id));
	distinct(obligations.map(o => o.id));
	distinct(authority.units.map(u => u.id));
	if (!criteria.length || criteria.some(c => !c.text.trim() || !authority.units.some(u => u.criterionId === c.id)))
		throw new Error('SPEC_SOURCE_AMBIGUOUS');
	const seen = new Set<string>();
	const actions = new Set<string>();
	for (const unit of authority.units) {
		distinct(unit.after);
		distinct(unit.paths);
		if (!unit.after.every(id => seen.has(id)) || !criteria.some(c => c.id === unit.criterionId)) throw new Error('SPEC_REFERENCE_INVALID');
		const facts = obligations.filter(o => o.unitId === unit.id);
		if (!facts.length || facts.some(o => o.kind !== facts[0]!.kind || !o.artifacts.length || !o.cases.length))
			throw new Error('SPEC_SOURCE_AMBIGUOUS');
		if (unit.kind === 'transitional' && facts[0]!.kind !== 'test') throw new Error('SPEC_PHASE_MISMATCH');
		const artifacts = facts.flatMap(o => o.artifacts);
		if (unit.paths.some(path => !artifacts.some(a => a.path === path))) throw new Error('SPEC_AUTHORITY_CONFLICT');
		for (const { path, symbol } of artifacts) {
			const key = JSON.stringify([path, symbol]);
			if (actions.has(key) || !guestPathSupported(path) || !unit.paths.includes(path)) throw new Error('SPEC_AUTHORITY_CONFLICT');
			actions.add(key);
		}
		seen.add(unit.id);
	}
	if (obligations.some(o => !seen.has(o.unitId))) throw new Error('SPEC_REFERENCE_INVALID');
	return structuredClone({ implementationSpecVersion: 1, authority, criteria, obligations });
}
