import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { canonical } from '../runtime-results.ts';
import { guestPathSupported } from '../runtime-staging.ts';
import { SPEC_RECIPE_LIMITS } from './limits.ts';

const strict = { additionalProperties: false };
const text = Type.String({ pattern: '\\S', maxLength: SPEC_RECIPE_LIMITS.stringBytes });
const id = Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$' });
const list = <T extends TSchema>(item: T, minItems = 1) => Type.Array(item, { minItems, maxItems: SPEC_RECIPE_LIMITS.listItems });
const choice = <const T extends string[]>(...values: T) => Type.Enum<T>(values);
const artifact = Type.Object({ path: text, action: choice('create', 'modify'), symbol: text }, strict);
const collaborator = Type.Object({ ref: text, relation: choice('calls', 'implements', 'reads', 'invoke') }, strict);
const decision = Type.Object({ choice: text, basis: choice('source', 'fixture', 'convention', 'design'),
	strength: choice('required', 'suggested') }, strict);
const step = Type.Object({ op: choice('arrange', 'exercise', 'assert', 'define', 'delegate', 'validate', 'return', 'configure'),
	target: Type.Integer({ minimum: 0, maximum: 31 }), detail: text }, strict);
const scenario = Type.Object({ id, input: text, expect: text }, strict);
export const recipeSchema = Type.Object({ version: Type.Literal(1), unitId: id,
	kind: choice('test', 'implementation', 'refactor', 'configuration'), obligations: list(id), artifacts: list(artifact),
	collaborators: list(collaborator, 0), decisions: list(decision), steps: list(step), cases: list(scenario), exclusions: list(text),
	done: Type.Object({ proofRefs: list(id, 0), predicate: choice('all-authorized-proofs-match', 'existing-review-and-test-gates') }, strict),
}, strict);

export const designFields = {
	sourceDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
	units: Type.Array(Type.Object({ id, goal: Type.String({ pattern: '\\S', maxLength: 8192 }), paths: list(text),
		after: Type.Array(id), checks: list(id), recipe: recipeSchema }, strict), { minItems: 1 }),
};
export const designSchema = Type.Object(designFields, strict);

type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };
export type Recipe = Immutable<Static<typeof recipeSchema>>;

function checkStrings(value: unknown): void {
	if (typeof value === 'string') {
		if (Buffer.byteLength(value) > SPEC_RECIPE_LIMITS.stringBytes) throw new Error('SPEC_CAPACITY');
		if (/```|~~~|[\u0000-\u001f]|[\ud800-\udfff]/u.test(value)) throw new Error('SPEC_REFERENCE_INVALID');
	} else if (value && typeof value === 'object') Object.values(value).forEach(checkStrings);
}

function unique(ids: readonly string[]) {
	if (new Set(ids).size !== ids.length) throw new Error('SPEC_REFERENCE_INVALID');
}

const operations = {
	test: ['arrange', 'exercise', 'assert'], configuration: ['configure', 'validate'],
	implementation: ['define', 'delegate', 'validate', 'return'], refactor: ['define', 'delegate', 'validate', 'return'],
};

// Relaxed only for the three measured recipe size caps (string maxLength 1024, list maxItems 32,
// applied to recipeSchema nodes). Keeps patterns, minItems, types, required keys and envelope bounds.
export function withoutRecipeSizeCaps<T extends TSchema>(schema: T, inRecipe = false): T {
	if (!schema || typeof schema !== 'object') return schema;
	const node = { ...(schema as Record<string, unknown>) } as Record<string, unknown>;
	if (inRecipe && node.type === 'string' && node.maxLength === SPEC_RECIPE_LIMITS.stringBytes) delete node.maxLength;
	if (inRecipe && node.type === 'array' && node.maxItems === SPEC_RECIPE_LIMITS.listItems) delete node.maxItems;
	const nowRecipe = inRecipe || node.title === undefined && node.type === 'object' && Boolean(node.properties && (node.properties as Record<string, unknown>).unitId);
	if (node.properties && typeof node.properties === 'object') {
		const props = node.properties as Record<string, TSchema>;
		node.properties = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, withoutRecipeSizeCaps(v, nowRecipe)]));
	}
	if (node.items && typeof node.items === 'object' && !Array.isArray(node.items)) node.items = withoutRecipeSizeCaps(node.items as TSchema, nowRecipe);
	return node as T;
}

export function decodeRecipe(value: unknown): Recipe {
	if (!Value.Check(recipeSchema, value)) throw new Error('SPEC_FIELD_MISSING');
	if (Buffer.byteLength(canonical(value)) > SPEC_RECIPE_LIMITS.recipeBytes) throw new Error('SPEC_CAPACITY');
	checkRecipeSemantics(value);
	return structuredClone(value);
}

export function checkRecipeSemantics(value: Recipe): void {
	checkStrings(value);
	unique(value.obligations);
	unique(value.cases.map(item => item.id));
	unique(value.done.proofRefs);
	unique(value.artifacts.map(item => canonical([item.path, item.symbol])));
	if (value.artifacts.some(item => !guestPathSupported(item.path))) throw new Error('SPEC_AUTHORITY_CONFLICT');
	if (value.steps.some(item => item.target >= value.artifacts.length || !operations[value.kind].includes(item.op)) ||
		value.artifacts.some((_, i) => !value.steps.some(item => item.target === i))) throw new Error('SPEC_PHASE_MISMATCH');
	if (value.decisions.some(item => item.strength === 'required' && !['fixture', 'source'].includes(item.basis)) ||
		(value.done.proofRefs.length > 0) !== (value.done.predicate === 'all-authorized-proofs-match')) throw new Error('SPEC_REFERENCE_INVALID');
}
