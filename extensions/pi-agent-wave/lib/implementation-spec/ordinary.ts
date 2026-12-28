import { Type } from 'typebox';
import { Value } from 'typebox/value';
import type { SliceSpec } from '../../types.ts';
import { canonical, runtimeDigest } from '../runtime-results.ts';
import { decodeRecipe, recipeSchema } from './contract.ts';

const strict = { additionalProperties: false };
const offset = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const span = Type.Object({ id: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }), start: offset, end: offset,
	shared: Type.Boolean() }, strict);
export const ordinaryDesign = Type.Object({ spans: Type.Array(span, { minItems: 1 }),
	recipes: Type.Array(recipeSchema, { minItems: 1 }) }, strict);
const text = Type.String({ pattern: '\\S' });
export const ordinaryFields = { slices: Type.Array(Type.Object({id:text,name:text,task:text,
	ownedPaths:Type.Array(text,{minItems:1})},strict),{minItems:1}),design:ordinaryDesign };
const ordinaryAnswer = Type.Object(ordinaryFields,strict);
export function readOrdinary(text: string) {
	let proposal: unknown;
	try { proposal = JSON.parse(text); } catch { throw new Error('SPEC_FIELD_MISSING'); }
	if (proposal && typeof proposal === 'object' && 'unresolved' in proposal) throw new Error('SPEC_SOURCE_AMBIGUOUS');
	if (!Value.Check(ordinaryAnswer,proposal)) throw new Error('SPEC_FIELD_MISSING');
	return proposal;
}

type Bounds = { mode: 'projection' | 'branch' | 'v1'; source: string; baseline: string; candidateId: string; slices: readonly SliceSpec[] };

export function checkPartition(parent: readonly string[], groups: readonly (readonly string[])[]) {
	const children = groups.flat();
	if (!groups.length || groups.some(g => !g.length) || new Set(children).size !== children.length ||
		canonical([...parent].sort()) !== canonical(children.sort())) throw new Error('SPEC_REFERENCE_INVALID');
}

// The graph supplies candidate slices after its ordinary ownership checks. No
// directory expansion: a design must name exact files or request clarification.
export function compileSlices(bounds: Bounds, proposal: unknown) {
	if (bounds.mode !== 'projection' && bounds.mode !== 'branch') throw new Error('SPEC_UNSUPPORTED_MODE');
	if (!Value.Check(ordinaryDesign, proposal)) throw new Error('SPEC_FIELD_MISSING');
	const { source, slices } = bounds;
	const bytes = Buffer.from(source);
	if (!bounds.candidateId.trim() || !/^[a-f0-9]{64}$/.test(bounds.baseline) || bytes.toString() !== source ||
		new Set(proposal.spans.map(s => s.id)).size !== proposal.spans.length) throw new Error('SPEC_REFERENCE_INVALID');
	let cursor = 0;
	for (const part of proposal.spans) {
		if (part.start !== cursor || part.end <= cursor || part.end > bytes.length || (bytes[part.end] & 0xc0) === 0x80 ||
			!bytes.subarray(cursor, part.end).toString().trim()) throw new Error('SPEC_SOURCE_AMBIGUOUS');
		cursor = part.end;
	}
	if (cursor !== bytes.length) throw new Error('SPEC_SOURCE_AMBIGUOUS');
	const recipes = proposal.recipes.map(decodeRecipe);
	checkPartition(proposal.spans.filter(s => !s.shared).map(s => s.id), recipes.map(r => r.obligations));
	if (recipes.length !== slices.length || new Set(slices.map(s => s.id)).size !== slices.length) throw new Error('SPEC_REFERENCE_INVALID');
	const written = new Set<string>();
	for (const [i, recipe] of recipes.entries()) {
		const slice = slices[i]!;
		const paths = [...new Set(recipe.artifacts.map(a => a.path))];
		if (recipe.unitId !== slice.id || slice.readOnly || !slice.ownedPaths || paths.some(p => written.has(p)) ||
			canonical(paths.sort()) !== canonical([...slice.ownedPaths].sort()) || recipe.done.proofRefs.length ||
			recipe.decisions.some(d => d.strength === 'required') || recipe.collaborators.length) throw new Error('SPEC_AUTHORITY_CONFLICT');
		paths.forEach(p => written.add(p));
	}
	const body = structuredClone({ implementationSpecVersion: 1, bounds, spans: proposal.spans, recipes });
	return { ...body, digest: runtimeDigest(body) };
}

export function confirmSlices(plan: ReturnType<typeof compileSlices>, candidateId: string, slices: readonly SliceSpec[], acceptedDigest: string) {
	const { digest, ...body } = plan;
	if (digest !== acceptedDigest || runtimeDigest(body) !== acceptedDigest || candidateId !== plan.bounds.candidateId ||
		canonical(slices) !== canonical(plan.bounds.slices)) throw new Error('SPEC_BINDING_STALE');
}
