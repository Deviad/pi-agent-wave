import { createHash } from 'node:crypto';
import { Value } from 'typebox/value';
import type { CompiledPlan } from '../adaptive/automatic-contract.ts';
import type { AdaptiveBuild } from '../adaptive/build-policy-resolver.ts';
import { compilePlan } from '../adaptive/plan-compiler.ts';
import { canonical } from '../runtime-results.ts';
import { decodeRecipe, designSchema, type Recipe } from './contract.ts';
import { indexObligations, type Ledger } from './obligations.ts';
import { issue, validateRecipes, type Issue } from './validate.ts';

export type BoundPlan = CompiledPlan & { ledger: Ledger; recipes: Recipe[]; policyDigest: string };
export type CompileResult = { ok: true; plan: BoundPlan } | { ok: false; issues: Issue[] };
const digest = (body: Omit<BoundPlan, 'digest'>) => createHash('sha256').update(canonical(body)).digest('hex');

export function verifyBinding(plan: BoundPlan, acceptedDigest: string) {
	const { digest: supplied, ...body } = plan;
	if (supplied !== acceptedDigest || digest(body) !== acceptedDigest) throw new Error('SPEC_BINDING_STALE');
}

function blocked(code: string, field: string, unit = 'plan'): CompileResult {
	return { ok: false, issues: [issue(code, unit, field)] };
}

export function compileSpecifications(input: Ledger, proposal: unknown, policy: AdaptiveBuild): CompileResult {
	if (input.implementationSpecVersion !== 1) return blocked('SPEC_BINDING_STALE', 'implementationSpecVersion');
	if (proposal && typeof proposal === 'object' && 'unresolved' in proposal) return blocked('SPEC_SOURCE_AMBIGUOUS', 'unresolved');
	if (!Value.Check(designSchema, proposal)) return blocked('SPEC_FIELD_MISSING', 'proposal');
	const ledger = indexObligations(input.authority, input.criteria, input.obligations);
	const { authority } = ledger;
	if (proposal.sourceDigest !== authority.sourceDigest) return blocked('SPEC_BINDING_STALE', 'sourceDigest');
	if (proposal.units.length !== authority.units.length) return blocked('SPEC_REFERENCE_INVALID', 'units');
	const recipes: Recipe[] = [];
	for (const [i, unit] of authority.units.entries()) {
		const item = proposal.units[i]!;
		if (item.id !== unit.id || canonical(item.paths) !== canonical(unit.paths) || canonical(item.after) !== canonical(unit.after) ||
			canonical(item.checks) !== canonical([unit.checkId])) return blocked('SPEC_AUTHORITY_CONFLICT', 'units', unit.id);
		try { recipes.push(decodeRecipe(item.recipe)); }
		catch (error) {
			const code = error instanceof Error && /^SPEC_[A-Z_]+$/.test(error.message) ? error.message : 'SPEC_REFERENCE_INVALID';
			return blocked(code, 'recipe', unit.id);
		}
	}
	const issues = validateRecipes(ledger, recipes);
	if (issues.length) return { ok: false, issues };
	const units = proposal.units.map(({ recipe, id, paths, after, checks }) => ({ id, paths, after, checks,
		goal: recipe.artifacts.map(a => `${a.action} ${a.path}: ${a.symbol}`).join('\n') }));
	try {
		const { slices, manifests } = compilePlan(authority, { sourceDigest: authority.sourceDigest, units }, policy);
		const body = { ledger, recipes, slices, manifests, policyDigest: policy.digest };
		return { ok: true, plan: { ...body, digest: digest(body) } };
	} catch (error) {
		return blocked(error instanceof Error && error.message.startsWith('[capacity_exceeded]') ? 'SPEC_CAPACITY' : 'SPEC_AUTHORITY_CONFLICT', 'plan');
	}
}
