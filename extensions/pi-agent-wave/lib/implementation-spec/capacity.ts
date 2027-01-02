import { Value } from 'typebox/value';
import type { TSchema } from 'typebox';
import { canonical } from '../runtime-results.ts';
import { guestPathSupported } from '../runtime-staging.ts';
import { checkRecipeSemantics, decodeRecipe, withoutRecipeSizeCaps, type Recipe } from './contract.ts';
import type { CapacityEdit, RecoveryDraft } from './correction.ts';
import { buildCapacityIssue, SPEC_RECIPE_LIMITS, SPEC_UNIT_ID, validateSpecIssue, type SpecCapacityIssue } from './limits.ts';
import type { Ledger } from './obligations.ts';
import { canonicalUnit } from './partition.ts';
import { validateUnitRecipe } from './validate.ts';

const UNSAFE_STRING = /```|~~~|[\u0000-\u001f]|[\ud800-\udfff]/u;
const LIST_FIELDS = ['obligations', 'artifacts', 'collaborators', 'decisions', 'steps', 'cases', 'exclusions'] as const;
const PERMANENT_CODES = new Set(['SPEC_AUTHORITY_CONFLICT', 'SPEC_BINDING_STALE', 'SPEC_SOURCE_AMBIGUOUS', 'SPEC_UNSUPPORTED_MODE']);
const MAX_ISSUES = 8;
const MAX_ENVELOPE_BYTES = 4 * 1024 * 1024;

type Mode = 'adaptive' | 'ordinary' | 'v1';
type LocatedRecipe = { index: number; unitId: string; prefix: string; recipe: Record<string, unknown>; rawUnit?: Record<string, unknown> };

export type CapacityMeasurement =
	| { kind: 'none' }
	| { kind: 'semantic'; specCode: string; unitId?: string; tag?: string }
	| { kind: 'capacity'; unitId: string; issue: SpecCapacityIssue; issues: SpecCapacityIssue[]; omitted: number; draft: RecoveryDraft }
	| { kind: 'capacity-blocked'; specCode: string; unitId?: string; issues: SpecCapacityIssue[]; omitted: number; tag: 'schema-policy' };

function modeFor(policy: Record<string, unknown>, args: Record<string, unknown>): Mode | null {
	const adaptive = policy.adaptive as { version?: unknown; implementationSpecVersion?: unknown } | undefined;
	if (adaptive?.version === 2 && adaptive.implementationSpecVersion === 1 && Array.isArray(args.units)) return 'adaptive';
	if (Object.hasOwn(policy, 'implementationSpecVersion') && args.design && typeof args.design === 'object') return 'ordinary';
	if (adaptive?.implementationSpecVersion === 1 && Array.isArray(args.recipes)) return 'v1';
	return null;
}

function locate(mode: Mode, args: Record<string, unknown>): LocatedRecipe[] {
	const out: LocatedRecipe[] = [];
	const idOrPlan = (v: unknown) => (typeof v === 'string' && SPEC_UNIT_ID.test(v) ? v : 'plan');
	if (mode === 'adaptive') {
		(args.units as unknown[]).forEach((raw, i) => {
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
			const u = raw as Record<string, unknown>;
			if (!u.recipe || typeof u.recipe !== 'object' || Array.isArray(u.recipe)) return;
			out.push({ index: i, unitId: idOrPlan(u.id), prefix: i < SPEC_RECIPE_LIMITS.listItems ? `units[${i}].recipe` : 'recipe', recipe: u.recipe as Record<string, unknown>, rawUnit: u });
		});
	} else if (mode === 'ordinary') {
		const design = args.design as Record<string, unknown>;
		(Array.isArray(design.recipes) ? design.recipes : []).forEach((raw, i) => {
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
			const r = raw as Record<string, unknown>;
			const slice = Array.isArray(args.slices) && args.slices[i] && typeof args.slices[i] === 'object' ? (args.slices[i] as Record<string, unknown>).id : undefined;
			out.push({ index: i, unitId: idOrPlan(r.unitId) !== 'plan' ? idOrPlan(r.unitId) : idOrPlan(slice), prefix: i < SPEC_RECIPE_LIMITS.listItems ? `design.recipes[${i}]` : 'recipes', recipe: r });
		});
	} else {
		(args.recipes as unknown[]).forEach((raw, i) => {
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
			const r = raw as Record<string, unknown>;
			out.push({ index: i, unitId: idOrPlan(r.unitId), prefix: i < SPEC_RECIPE_LIMITS.listItems ? `recipes[${i}]` : 'recipes', recipe: r });
		});
	}
	return out;
}

function elemField(prefix: string, field: string, j: number, child?: string): string {
	// Callers bound j < listItems, so every element issue carries its exact index.
	const base = `${prefix}.${field}[${j}]`;
	return child ? `${base}.${child}` : base;
}

function measureRecipe(loc: LocatedRecipe, push: (i: SpecCapacityIssue) => void): { overflowFields: Set<string>; unsafe: boolean; badArtifact: boolean; overflowed: boolean } {
	const overflowFields = new Set<string>();
	let overflowed = false;
	const emit = (i: SpecCapacityIssue) => { overflowed = true; push(i); };
	const { recipe, prefix, unitId } = loc;
	const safeUnit = unitId === 'plan' ? 'plan' : unitId;
	let unsafe = false;
	let badArtifact = false;
	const checkStr = (v: unknown, field: string) => {
		if (typeof v !== 'string') return;
		if (UNSAFE_STRING.test(v)) unsafe = true;
		const bytes = Buffer.byteLength(v, 'utf8');
		if (bytes > SPEC_RECIPE_LIMITS.stringBytes) {
			const rel = field.startsWith(`${prefix}.`) ? field.slice(prefix.length + 1) : '';
			const top = rel.startsWith('done.proofRefs') ? 'done.proofRefs' : rel.split(/[.[]/)[0];
			if (top) overflowFields.add(top);
			emit(buildCapacityIssue('string_bytes', safeUnit, field, bytes));
		}
	};
	for (const field of LIST_FIELDS) {
		const arr = recipe[field];
		if (Array.isArray(arr) && arr.length > SPEC_RECIPE_LIMITS.listItems) {
			overflowFields.add(field);
			emit(buildCapacityIssue('list_count', safeUnit, `${prefix}.${field}`, arr.length));
		}
	}
	const done = recipe.done && typeof recipe.done === 'object' && !Array.isArray(recipe.done) ? recipe.done as Record<string, unknown> : null;
	if (done && Array.isArray(done.proofRefs) && done.proofRefs.length > SPEC_RECIPE_LIMITS.listItems) {
		overflowFields.add('done.proofRefs');
		emit(buildCapacityIssue('list_count', safeUnit, `${prefix}.done.proofRefs`, done.proofRefs.length));
	}
	checkStr(recipe.unitId, `${prefix}.unitId`);
	checkStr(recipe.kind, `${prefix}.kind`);
	if (done) checkStr(done.predicate, `${prefix}.done.predicate`);
	const scanLen = (arr: unknown) => Array.isArray(arr) ? Math.min(arr.length, SPEC_RECIPE_LIMITS.listItems) : 0;
	const strings = recipe.obligations;
	for (let j = 0; j < scanLen(strings); j++) checkStr((strings as unknown[])[j], elemField(prefix, 'obligations', j));
	for (let j = 0; j < scanLen(recipe.exclusions); j++) checkStr((recipe.exclusions as unknown[])[j], elemField(prefix, 'exclusions', j));
	const artifacts = recipe.artifacts;
	for (let j = 0; j < scanLen(artifacts); j++) {
		const a = Array.isArray(artifacts) ? artifacts[j] : null;
		if (!a || typeof a !== 'object' || Array.isArray(a)) continue;
		const obj = a as Record<string, unknown>;
		checkStr(obj.path, elemField(prefix, 'artifacts', j, 'path'));
		checkStr(obj.symbol, elemField(prefix, 'artifacts', j, 'symbol'));
		if (typeof obj.path !== 'string' || !guestPathSupported(obj.path)) badArtifact = true;
	}
	const itemStrings: [string, string[]][] = [['collaborators', ['ref', 'relation']], ['decisions', ['choice', 'basis', 'strength']], ['steps', ['op', 'detail']], ['cases', ['id', 'input', 'expect']]];
	for (const [field, keys] of itemStrings) {
		for (let j = 0; j < scanLen(recipe[field]); j++) {
			const item = (recipe[field] as unknown[])[j];
			if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
			for (const k of keys) checkStr((item as Record<string, unknown>)[k], elemField(prefix, field, j, k));
		}
	}
	const canonicalSize = Buffer.byteLength(canonical(recipe), 'utf8');
	if (canonicalSize > SPEC_RECIPE_LIMITS.recipeBytes) emit(buildCapacityIssue('recipe_bytes', safeUnit, prefix, canonicalSize));
	return { overflowFields, unsafe, badArtifact, overflowed };
}

function blockedResult(all: SpecCapacityIssue[], specCode: string, unitId?: string): CapacityMeasurement {
	const flagged = all.map(i => ({ ...i, correctable: false }));
	const issues = flagged.slice(0, MAX_ISSUES);
	return { kind: 'capacity-blocked', specCode, ...(unitId ? { unitId } : {}), issues, omitted: all.length - issues.length, tag: 'schema-policy' };
}

// Measure bounded recipe limits on a safely parsed tree BEFORE schema shape collapse.
// Pure size overflows become a typed capacity rejection with a validated sibling draft;
// simultaneous permanent or semantic failures route to legacy/non-correctable handling.
export function measureSpecProposal(argsUnknown: unknown, options: { parameters: TSchema; policy: Record<string, unknown>; ledger?: Ledger }): CapacityMeasurement {
	if (!argsUnknown || typeof argsUnknown !== 'object' || Array.isArray(argsUnknown)) return { kind: 'none' };
	const args = argsUnknown as Record<string, unknown>;
	if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_ENVELOPE_BYTES) return { kind: 'capacity-blocked', specCode: 'SPEC_CAPACITY', issues: [], omitted: 0, tag: 'schema-policy' };
	const mode = modeFor(options.policy, args);
	if (!mode) return { kind: 'none' };
	const all: SpecCapacityIssue[] = [];
	const seen = new Set<string>();
	const perUnit = locate(mode, args).map(loc => ({ loc, res: measureRecipe(loc, i => {
		const v = validateSpecIssue(i);
		if (!v) return;
		const key = `${v.kind}\u0000${v.unitId}\u0000${v.field}`;
		if (!seen.has(key)) { seen.add(key); all.push(v); }
	}) }));
	if (!all.length) return { kind: 'none' };
	if ('unresolved' in args) return blockedResult(all, 'SPEC_SOURCE_AMBIGUOUS');

	const relaxedSchema = withoutRecipeSizeCaps(options.parameters);
	if (!Value.Check(relaxedSchema, args)) {
		const missing = Value.Errors(relaxedSchema, args).some(e => e.keyword === 'required');
		return blockedResult(all, 'SPEC_FIELD_MISSING', undefined);
	}

	const ledger = options.ledger;
	if (mode === 'adaptive' && ledger) {
		const authority = ledger.authority;
		if (args.sourceDigest !== authority.sourceDigest) return blockedResult(all, 'SPEC_BINDING_STALE');
		const units = args.units as Record<string, unknown>[];
		const hasParentIds = units.some(u => u && typeof u === 'object' && 'parentId' in u);
		if (units.length !== authority.units.length || hasParentIds) return blockedResult(all, 'SPEC_REFERENCE_INVALID');
		for (let i = 0; i < authority.units.length; i++) {
			const u = authority.units[i]!;
			const item = units[i]!;
			if (item.id !== u.id || canonical(item.paths) !== canonical(u.paths) || canonical(item.after) !== canonical(u.after) ||
				canonical(item.checks) !== canonical([u.checkId])) return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT', u.id);
			const entry = perUnit.find(p => p.loc.index === i);
			if (!entry) return blockedResult(all, 'SPEC_FIELD_MISSING', u.id);
			const r = entry.loc.recipe as unknown as Recipe;
			const overflow = entry.res.overflowFields;
			if (entry.res.badArtifact) return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT', u.id);
			// Non-size recipe semantics (phases, references, steps, fences/control chars) are never size-corrected.
			try { checkRecipeSemantics(r); }
			catch (error) {
				const code = error instanceof Error && /^SPEC_[A-Z_]+$/.test(error.message) ? error.message : 'SPEC_REFERENCE_INVALID';
				// Measured string byte overflows are handled by the capacity issues above; fences/phase/refs still block.
				if (code !== 'SPEC_CAPACITY') return PERMANENT_CODES.has(code) ? blockedResult(all, code, u.id) : { kind: 'semantic', specCode: code, unitId: u.id };
			}
			// Oversized strings that contain forbidden fences/control chars are reference errors, not size-only.
			if (entry.res.unsafe) return { kind: 'semantic', specCode: 'SPEC_REFERENCE_INVALID', unitId: u.id };
			// Artifact paths and obligation IDs inside oversized lists must stay within owned scope.
			const rawArtifacts = Array.isArray(r.artifacts) ? r.artifacts : [];
			if (overflow.has('artifacts') && rawArtifacts.some(a => !u.paths.includes(a.path))) return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT', u.id);
			const facts = ledger.obligations.filter(o => o.unitId === u.id);
			const factIds = new Set(facts.map(o => o.id));
			if (overflow.has('obligations') && (r.obligations as string[]).some(id => !factIds.has(id))) return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT', u.id);
			// Compare non-overflowing fields against authoritative facts using probe substitutions on overflowing fields only.
			const probe: Recipe = {
				...r,
				obligations: overflow.has('obligations') ? facts.map(o => o.id) : r.obligations,
				artifacts: overflow.has('artifacts') ? facts.flatMap(o => o.artifacts) : r.artifacts,
				cases: overflow.has('cases') ? facts.flatMap(o => o.cases) : r.cases,
				collaborators: overflow.has('collaborators') ? facts.flatMap(o => o.collaborators) : r.collaborators,
				exclusions: overflow.has('exclusions') ? facts.flatMap(o => o.exclusions) : r.exclusions,
				kind: overflow.has('kind') ? facts[0]!.kind : r.kind,
				unitId: overflow.has('unitId') ? u.id : r.unitId,
				done: { ...r.done, proofRefs: overflow.has('done.proofRefs') ? [u.checkId] : r.done.proofRefs },
			};
			const unitIssues = validateUnitRecipe(ledger, i, probe);
			const permanent = unitIssues.find(x => !x.correctable);
			if (permanent) return blockedResult(all, permanent.code, permanent.unitId);
			const semantic = unitIssues[0];
			if (semantic) return { kind: 'semantic', specCode: semantic.code, unitId: semantic.unitId };
		}
		const affectedUnitIds = [...new Set(perUnit.filter(p => p.res.overflowed).map(p => p.loc.unitId))];
		const unaffectedCanonical: Record<string, string> = {};
		for (const p of perUnit) {
			if (p.res.overflowed || !p.loc.rawUnit) continue;
			try { decodeRecipe(p.loc.recipe); } catch { return { kind: 'semantic', specCode: 'SPEC_REFERENCE_INVALID', unitId: p.loc.unitId }; }
			const raw = p.loc.rawUnit;
			unaffectedCanonical[String(raw.id)] = canonicalUnit({ id: String(raw.id), goal: raw.goal, paths: raw.paths, after: raw.after, checks: raw.checks, recipe: raw.recipe });
		}
		if (!affectedUnitIds.length) return blockedResult(all, 'SPEC_REFERENCE_INVALID');
		const draft: RecoveryDraft = { version: 1, mode, sourceDigest: authority.sourceDigest, unaffectedCanonical, affectedUnitIds };
		const issues = all.slice(0, MAX_ISSUES);
		return { kind: 'capacity', unitId: issues[0]!.unitId, issue: issues[0]!, issues, omitted: all.length - issues.length, draft };
	}

	if (mode === 'adaptive') return blockedResult(all, 'SPEC_BINDING_STALE');
	// Ordinary / v1 simultaneous unauthorized bindings block before spending a correction turn.
	if (mode === 'ordinary') {
		const slices = Array.isArray(args.slices) ? args.slices as Record<string, unknown>[] : [];
		if (slices.length !== perUnit.length || new Set(slices.map(s => s && s.id)).size !== slices.length) return blockedResult(all, 'SPEC_REFERENCE_INVALID');
		const written = new Set<string>();
		for (let i = 0; i < perUnit.length; i++) {
			const r = perUnit[i]!.loc.recipe;
			const slice = slices[i]!;
			if (!Array.isArray(slice.ownedPaths) || !slice.ownedPaths.length || r.unitId !== slice.id) return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT');
			const doneObj = (r.done && typeof r.done === 'object' ? r.done : {}) as Record<string, unknown>;
			if (!Array.isArray(doneObj.proofRefs) || (doneObj.proofRefs as unknown[]).length !== 0) return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT', String(slice.id));
			if (!Array.isArray(r.collaborators) || r.collaborators.length !== 0 ||
				!Array.isArray(r.decisions) || r.decisions.some(d => d && typeof d === 'object' && (d as Record<string, unknown>).strength === 'required')) {
				return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT', String(slice.id));
			}
			const art = Array.isArray(r.artifacts) ? r.artifacts as { path?: unknown }[] : [];
			const paths = art.map(a => a && a.path);
			if (paths.some(p => typeof p !== 'string' || !(slice.ownedPaths as string[]).includes(p))) return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT', String(slice.id));
			if (!perUnit[i]!.res.overflowFields.has('artifacts')) {
				if (canonical([...(paths as string[])].sort()) !== canonical([...(slice.ownedPaths as string[])].sort()) ||
					(paths as string[]).some(p => written.has(p))) return blockedResult(all, 'SPEC_AUTHORITY_CONFLICT', String(slice.id));
				(paths as string[]).forEach(p => written.add(p));
			}
		}
	} else {
		const ids = (args.slices as Record<string, unknown>[]).flatMap(s => Array.isArray(s.steps) ? (s.steps as Record<string, unknown>[]).flatMap(st => Array.isArray(st.criteria) ? st.criteria as string[] : []) : []);
		if (ids.length !== (args.recipes as unknown[]).length || ids.some((id, i) => id !== perUnit[i]?.loc.recipe.unitId)) {
			return blockedResult(all, 'SPEC_REFERENCE_INVALID');
		}
	}
	// Ordinary or v1: unchanged recipes must be valid; merged plan is revalidated at verify time.
	const unaffectedCanonical: Record<string, string> = {};
	const affectedUnitIds: string[] = [];
	for (const entry of perUnit) {
		if (entry.res.overflowed) {
			affectedUnitIds.push(`r:${entry.loc.index}`);
		} else {
			try { decodeRecipe(entry.loc.recipe); } catch { return { kind: 'semantic', specCode: 'SPEC_REFERENCE_INVALID', unitId: entry.loc.unitId }; }
			unaffectedCanonical[`r:${entry.loc.index}`] = canonical(entry.loc.recipe);
		}
	}
	if (perUnit.some(p => p.res.unsafe)) return { kind: 'semantic', specCode: 'SPEC_REFERENCE_INVALID' };
	if (!affectedUnitIds.length) return { kind: 'semantic', specCode: 'SPEC_FIELD_MISSING' };
	const recipesArr = mode === 'ordinary' ? (args.design as Record<string, unknown>).recipes as unknown[] : args.recipes as unknown[];
	let draft: RecoveryDraft = mode === 'ordinary'
		? { version: 1, mode, unaffectedCanonical, affectedUnitIds, recipeCount: recipesArr.length, slicesCanonical: canonical(args.slices), spansCanonical: canonical((args.design as Record<string, unknown>).spans) }
		: { version: 1, mode, unaffectedCanonical, affectedUnitIds: [...new Set(affectedUnitIds)], recipeCount: recipesArr.length, slicesCanonical: canonical(args.slices) };
	if (mode === 'ordinary') {
		// Only step-detail string_bytes and recipe_bytes are host-spliceable under frozen authority;
		// any other overflow or non-detail step string stays compact-only / fail-closed pre-claim.
		const detailRe = /^design\.recipes\[([0-9]|[12][0-9]|3[01])\]\.steps\[([0-9]|[12][0-9]|3[01])\]\.detail$/;
		const allowedIssues = all.every(iss => iss.kind === 'recipe_bytes' ||
			(iss.kind === 'string_bytes' && detailRe.test(iss.field)));
		const compactableOnly = perUnit.every(p => [...p.res.overflowFields].every(f => f === 'steps' || f === 'decisions'));
		if (!compactableOnly) return blockedResult(all, 'SPEC_CAPACITY');
		if (allowedIssues && perUnit.every(p => [...p.res.overflowFields].every(f => f === 'steps'))) {
			const allowedEdits: CapacityEdit[] = [];
			const affectedCanonical: Record<string, string> = {};
			let feasible = true;
			for (const entry of perUnit) {
				if (!entry.res.overflowed) continue;
				const r = entry.loc.recipe as Record<string, unknown>;
				const steps = Array.isArray(r.steps) ? r.steps as Record<string, unknown>[] : [];
				const prefix = entry.loc.prefix;
				if (steps.length < 1 || steps.length > SPEC_RECIPE_LIMITS.listItems || prefix !== `design.recipes[${entry.loc.index}]` ||
					!steps.every(st => st && typeof st === 'object' && typeof st.detail === 'string')) { feasible = false; break; }
				const detailBytes = steps.map(st => Buffer.byteLength(String(st.detail), 'utf8'));
				const hasRecipeBytes = all.some(iss => iss.kind === 'recipe_bytes' && iss.field === prefix);
				const targets = hasRecipeBytes ? steps.map((_, j) => j) : detailBytes.map((b, j) => b > SPEC_RECIPE_LIMITS.stringBytes ? j : -1).filter(j => j >= 0);
				if (!targets.length) { feasible = false; break; }
				const targetSet = new Set(targets);
				const recipeDetailIssues = all.filter(iss => iss.kind === 'string_bytes' && iss.field.startsWith(`${prefix}.steps[`));
				const issuesMatchTargets = recipeDetailIssues.every(iss => {
					const m = detailRe.exec(iss.field);
					return Boolean(m) && Number(m![1]) === entry.loc.index && targetSet.has(Number(m![2]));
				}) && recipeDetailIssues.length === detailBytes.filter((_, j) => !hasRecipeBytes && targetSet.has(j) || (hasRecipeBytes && detailBytes[j] > SPEC_RECIPE_LIMITS.stringBytes)).length;
				if (!issuesMatchTargets) { feasible = false; break; }
				const blanked = structuredClone(r) as Record<string, unknown>;
				const bSteps = blanked.steps as Record<string, unknown>[];
				for (const j of targets) bSteps[j]!.detail = '';
				const available = SPEC_RECIPE_LIMITS.recipeBytes - Buffer.byteLength(canonical(blanked), 'utf8') - 64;
				const maxBytes = Math.min(SPEC_RECIPE_LIMITS.stringBytes, Math.floor(available / (2 * targets.length)));
				if (maxBytes < 64) { feasible = false; break; }
				for (const j of targets) {
					allowedEdits.push({ id: allowedEdits.length, recipeIndex: entry.loc.index, stepIndex: j, field: 'detail', currentBytes: detailBytes[j]!, maxBytes });
				}
				affectedCanonical[`r:${entry.loc.index}`] = canonical(r);
			}
			if (feasible && allowedEdits.length > 0 && Buffer.byteLength(JSON.stringify(affectedCanonical), 'utf8') <= 262144) {
				draft = { ...draft, editMode: 'capacity-edits', allowedEdits, affectedCanonical };
			}
			// Otherwise keep the base compact draft: full-plan compact replacement remains
			// verifiable via compileSlices/previewOrdinary with slices/spans/unaffected pinned.
		}
	}
	const issues = all.slice(0, MAX_ISSUES);
	return { kind: 'capacity', unitId: issues[0]!.unitId, issue: issues[0]!, issues, omitted: all.length - issues.length, draft };
}
