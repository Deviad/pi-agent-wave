import { runtimeDigest } from '../runtime-results.ts';

export { SPEC_RECIPE_LIMITS, RECIPE_LIMIT_DESCRIPTION } from './limits-text.mjs';
import { SPEC_RECIPE_LIMITS } from './limits-text.mjs';

export const SPEC_UNIT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const SPEC_CODE = /^SPEC_[A-Z_]{1,48}$/;
const KNOWN_SPEC_CODES = new Set([
	'SPEC_CAPACITY', 'SPEC_FIELD_MISSING', 'SPEC_PHASE_MISMATCH', 'SPEC_CASE_MISSING', 'SPEC_REFERENCE_INVALID',
	'SPEC_AUTHORITY_CONFLICT', 'SPEC_SOURCE_AMBIGUOUS', 'SPEC_BINDING_STALE', 'SPEC_UNSUPPORTED_MODE',
	'SPEC_CORRECTION_EXHAUSTED', 'SPEC_CORRECTION_UNCERTAIN',
]);

export type SpecIssueKind = 'recipe_bytes' | 'string_bytes' | 'list_count' | 'execution_budget';
export type SpecMeasure = 'utf8_bytes' | 'canonical_bytes' | 'count' | 'budget_units';
export type SpecCapacityIssue = {
	readonly version: 1;
	readonly code: string;
	readonly kind: SpecIssueKind;
	readonly unitId: string;
	readonly field: string;
	readonly limit: number;
	readonly actual: number;
	readonly measure: SpecMeasure;
	readonly correctable: boolean;
};

const KINDS: readonly SpecIssueKind[] = ['recipe_bytes', 'string_bytes', 'list_count', 'execution_budget'];
const KIND_BOUNDS: Record<Exclude<SpecIssueKind, 'execution_budget'>, { limit: number; measure: SpecMeasure }> = {
	recipe_bytes: { limit: SPEC_RECIPE_LIMITS.recipeBytes, measure: 'canonical_bytes' },
	string_bytes: { limit: SPEC_RECIPE_LIMITS.stringBytes, measure: 'utf8_bytes' },
	list_count: { limit: SPEC_RECIPE_LIMITS.listItems, measure: 'count' },
};
const KNOWN_SEGMENTS = new Set([
	'recipe', 'units', 'design', 'recipes', 'slices', 'spans', 'budget', 'fields', 'artifacts', 'collaborators', 'decisions', 'steps',
	'cases', 'exclusions', 'obligations', 'done', 'proofRefs', 'kind', 'unitId', 'paths', 'after', 'checks', 'goal', 'symbol', 'path',
	'action', 'ref', 'relation', 'choice', 'basis', 'strength', 'op', 'target', 'detail', 'id', 'input', 'expect', 'predicate',
	'contextWindow', 'maxTokens', 'remainingMs', 'calls', 'requestBytes', 'unresolved',
]);

function safePath(field: unknown): field is string {
	if (typeof field !== 'string' || !field.length || field.length > 240) return false;
	const pattern = /^(recipe|units|design|recipes|slices|spans|budget)(\.[a-zA-Z][a-zA-Z0-9]{0,31}|\[[0-9]{1,2}\]){0,8}$/;
	if (!pattern.test(field)) return false;
	for (const match of field.matchAll(/\.([a-zA-Z][a-zA-Z0-9]{0,31})|\[([0-9]{1,2})\]/g)) {
		if (match[1] !== undefined) {
			if (!KNOWN_SEGMENTS.has(match[1])) return false;
		} else if (Number(match[2]) > 31) return false;
	}
	return true;
}

export function expectedCorrectable(kind: SpecIssueKind, code: string, actual: number, limit: number): boolean {
	return kind !== 'execution_budget' && code === 'SPEC_CAPACITY' && actual > limit;
}

export function buildCapacityIssue(kind: Exclude<SpecIssueKind, 'execution_budget'>, unitId: string, field: string, actual: number): SpecCapacityIssue {
	const bounds = KIND_BOUNDS[kind];
	return {
		version: 1, code: 'SPEC_CAPACITY', kind, unitId, field,
		limit: bounds.limit, actual, measure: bounds.measure,
		correctable: expectedCorrectable(kind, 'SPEC_CAPACITY', actual, bounds.limit),
	};
}

export function executionBudgetIssue(unitId: string, field: string, actual: number, limit: number): SpecCapacityIssue | null {
	if (!Number.isSafeInteger(actual) || !Number.isSafeInteger(limit) || limit < 0 || actual <= limit) return null;
	const issue: SpecCapacityIssue = {
		version: 1, code: 'SPEC_CAPACITY', kind: 'execution_budget', unitId, field,
		limit, actual, measure: 'budget_units', correctable: false,
	};
	return issue;
}

// Strict validator shared by producers and validators. Rejects contradictory measurements,
// unknown versions/paths/keys and model-asserted correctability flags. Never echoes input.
export function validateSpecIssue(value: unknown): SpecCapacityIssue | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const keys = Object.keys(value);
	const expectedKeys = ['version', 'code', 'kind', 'unitId', 'field', 'limit', 'actual', 'measure', 'correctable'];
	if (keys.length !== expectedKeys.length || !expectedKeys.every(k => keys.includes(k))) return null;
	const v = value as Record<string, unknown>;
	if (v.version !== 1 || typeof v.code !== 'string' || !SPEC_CODE.test(v.code) || !KNOWN_SPEC_CODES.has(v.code)) return null;
	if (typeof v.kind !== 'string' || !KINDS.includes(v.kind as SpecIssueKind)) return null;
	if (typeof v.unitId !== 'string' || (v.unitId !== 'plan' && !SPEC_UNIT_ID.test(v.unitId))) return null;
	if (!safePath(v.field)) return null;
	if (!Number.isSafeInteger(v.limit) || !Number.isSafeInteger(v.actual) || (v.limit as number) < 0 || (v.actual as number) < 0) return null;
	if (typeof v.correctable !== 'boolean' || typeof v.measure !== 'string') return null;
	const kind = v.kind as SpecIssueKind;
	if (kind === 'execution_budget') {
		if (v.code !== 'SPEC_CAPACITY' || v.measure !== 'budget_units' || v.correctable !== false || (v.actual as number) <= (v.limit as number)) return null;
	} else {
		const bounds = KIND_BOUNDS[kind];
		if (v.code !== 'SPEC_CAPACITY' || v.limit !== bounds.limit || v.measure !== bounds.measure || (v.actual as number) <= bounds.limit) return null;
		// correctable:true requires the trusted overflow predicate; false is valid for display-only issues.
		if (v.correctable !== false && v.correctable !== expectedCorrectable(kind, v.code, v.actual as number, bounds.limit)) return null;
	}
	return { version: 1, code: v.code, kind, unitId: v.unitId, field: v.field, limit: v.limit as number, actual: v.actual as number, measure: v.measure as SpecMeasure, correctable: v.correctable };
}

// Recomputed eligibility: never trusts a supplied correctable flag without the checks above.
export function isMeasuredCapacityIssue(value: unknown): value is SpecCapacityIssue {
	const issue = validateSpecIssue(value);
	return issue !== null && issue.kind !== 'execution_budget' && issue.correctable;
}

export type ModelLimits = { readonly contextWindow: number; readonly maxTokens: number };
export type SpecRecoveryPolicy = {
	readonly version: 1;
	readonly limits: typeof SPEC_RECIPE_LIMITS;
	readonly modelLimits: ModelLimits | null;
	readonly digest: string;
};

function validModelLimits(value: unknown): ModelLimits | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== 'object' || Array.isArray(value)) return null;
	const keys = Object.keys(value);
	if (keys.length !== 2 || !keys.includes('contextWindow') || !keys.includes('maxTokens')) return null;
	const { contextWindow, maxTokens } = value as Record<string, unknown>;
	if (!Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxTokens)) return null;
	if ((contextWindow as number) <= 0 || (maxTokens as number) <= 0 || (contextWindow as number) > 100_000_000 || (maxTokens as number) > 100_000_000) return null;
	return { contextWindow: contextWindow as number, maxTokens: maxTokens as number };
}

export function freezeSpecRecoveryPolicy(modelLimits?: ModelLimits | null): SpecRecoveryPolicy {
	const limits = { ...SPEC_RECIPE_LIMITS };
	const clean = validModelLimits(modelLimits);
	const body = { version: 1 as const, limits, modelLimits: clean };
	return { ...body, digest: runtimeDigest(body) };
}

export function validateSpecRecoveryPolicy(value: unknown): SpecRecoveryPolicy | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const keys = Object.keys(value);
	if (keys.length !== 4 || !['version', 'limits', 'modelLimits', 'digest'].every(k => keys.includes(k))) return null;
	const v = value as Record<string, unknown>;
	if (v.version !== 1 || typeof v.digest !== 'string' || !/^[a-f0-9]{64}$/.test(v.digest)) return null;
	if (!v.limits || typeof v.limits !== 'object' || Array.isArray(v.limits)) return null;
	const lk = Object.keys(v.limits);
	if (lk.length !== 4 || !['version', 'stringBytes', 'recipeBytes', 'listItems'].every(k => lk.includes(k))) return null;
	const l = v.limits as Record<string, unknown>;
	if (l.version !== 1 || l.stringBytes !== SPEC_RECIPE_LIMITS.stringBytes || l.recipeBytes !== SPEC_RECIPE_LIMITS.recipeBytes ||
		l.listItems !== SPEC_RECIPE_LIMITS.listItems) return null;
	const modelLimits = validModelLimits(v.modelLimits);
	if (v.modelLimits !== null && modelLimits === null) return null;
	return freezeSpecRecoveryPolicy(modelLimits).digest === v.digest ? { version: 1, limits: SPEC_RECIPE_LIMITS, modelLimits, digest: v.digest } : null;
}

export function canonicalBytes(value: unknown, canonicalize: (v: unknown) => string): number {
	return Buffer.byteLength(canonicalize(value), 'utf8');
}
