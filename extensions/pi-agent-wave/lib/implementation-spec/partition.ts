import type { AdaptiveBuild } from '../adaptive/build-policy-resolver.ts';
import { canonical } from '../runtime-results.ts';
import { guestPathSupported } from '../runtime-staging.ts';
import { compileSpecifications, type BoundPlan, type CompileResult } from './compile.ts';
import type { Issue } from './validate.ts';
import type { RecoveryDraft } from './correction.ts';
import { SPEC_UNIT_ID } from './limits.ts';
import { indexObligations, type Ledger } from './obligations.ts';
import { compileSlices } from './ordinary.ts';
import { decodeRecipe } from './contract.ts';
import { issue } from './validate.ts';

type RawUnit = {
	id: string; parentId?: string; goal: string; paths: unknown[]; after: string[]; checks: unknown[]; recipe: Record<string, unknown>;
};

const MAX_SPLIT_PER_UNIT = 8;
const MAX_DERIVED_UNITS = 128;

function fail(code: string, unitId = 'plan', field = 'partition'): PartitionResult {
	return { ok: false, issues: [issue(code, unitId, field)] };
}

function strArray(v: unknown, max = 64): v is string[] {
	return Array.isArray(v) && v.length <= max && v.every(x => typeof x === 'string');
}

function parseUnit(raw: unknown): RawUnit | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const u = raw as Record<string, unknown>;
	const allowed = ['id', 'parentId', 'goal', 'paths', 'after', 'checks', 'recipe'];
	if (Object.keys(u).some(k => !allowed.includes(k))) return null;
	if (typeof u.id !== 'string' || !SPEC_UNIT_ID.test(u.id)) return null;
	if (u.parentId !== undefined && (typeof u.parentId !== 'string' || !SPEC_UNIT_ID.test(u.parentId))) return null;
	if (typeof u.goal !== 'string' || !/\S/.test(u.goal) || Buffer.byteLength(u.goal, 'utf8') > 8192) return null;
	if (!strArray(u.paths, 32) || !u.paths.length || !strArray(u.after, 32) || !strArray(u.checks, 32)) return null;
	if (!u.recipe || typeof u.recipe !== 'object' || Array.isArray(u.recipe)) return null;
	return { id: u.id, ...(u.parentId !== undefined ? { parentId: u.parentId as string } : {}), goal: u.goal, paths: [...u.paths], after: [...u.after], checks: [...u.checks], recipe: u.recipe as Record<string, unknown> };
}

export function canonicalUnit(u: { id: string; goal: unknown; paths: unknown; after: unknown; checks: unknown; recipe: unknown }): string {
	return canonical({ id: u.id, goal: u.goal, paths: u.paths, after: u.after, checks: u.checks, recipe: u.recipe });
}

function expandRefs(refs: readonly string[], childrenOf: ReadonlyMap<string, string[]>): string[] {
	const out: string[] = [];
	for (const ref of refs) {
		const kids = childrenOf.get(ref) ?? [ref];
		for (const id of kids) if (!out.includes(id)) out.push(id);
	}
	return out;
}

// Pure FR-5 partition verifier for automatic v2 ledger plans. Every comparison uses the frozen
// authoritative ledger; any loss, duplicate, overlap, privilege or predecessor change blocks.
export type PartitionResult = { ok: true; plan: BoundPlan; partitionChildCount: number } | { ok: false; issues: Issue[] };

export function compilePartitionedSpecifications(ledger: Ledger, proposal: unknown, policy: AdaptiveBuild): CompileResult {
	if (proposal && typeof proposal === 'object' && Array.isArray((proposal as { units?: unknown }).units)) {
		const units = (proposal as { units: unknown[] }).units;
		const partitioned = units.length !== ledger.authority.units.length ||
			units.some(u => Boolean(u) && typeof u === 'object' && 'parentId' in (u as object));
		if (partitioned) {
			const part = verifyPartition(ledger, proposal, policy);
			return part.ok ? { ok: true, plan: part.plan } : part;
		}
	}
	return compileSpecifications(ledger, proposal, policy);
}

export function verifyPartition(ledger: Ledger, proposal: unknown, policy: AdaptiveBuild, draft?: RecoveryDraft): PartitionResult {
	if (!ledger?.authority?.units?.length) return fail('SPEC_UNSUPPORTED_MODE');
	if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return fail('SPEC_FIELD_MISSING', 'plan', 'proposal');
	if ('unresolved' in proposal) return fail('SPEC_SOURCE_AMBIGUOUS', 'plan', 'unresolved');
	const p = proposal as Record<string, unknown>;
	if (p.sourceDigest !== ledger.authority.sourceDigest) return fail('SPEC_BINDING_STALE', 'plan', 'sourceDigest');
	if (!Array.isArray(p.units) || !p.units.length || p.units.length > MAX_DERIVED_UNITS) return fail('SPEC_REFERENCE_INVALID', 'plan', 'units');

	const originalIds = new Set(ledger.authority.units.map(u => u.id));
	const top = new Map<string, RawUnit>();
	const groups = new Map<string, RawUnit[]>();
	const seenIds = new Set<string>();
	for (const raw of p.units) {
		const u = parseUnit(raw);
		if (!u) return fail('SPEC_REFERENCE_INVALID', 'plan', 'units');
		if (seenIds.has(u.id)) return fail('SPEC_REFERENCE_INVALID', u.id, 'id');
		seenIds.add(u.id);
		if (u.parentId === undefined) {
			if (!originalIds.has(u.id) || top.has(u.id)) return fail('SPEC_REFERENCE_INVALID', u.id, 'id');
			top.set(u.id, u);
		} else {
			if (!originalIds.has(u.parentId)) return fail('SPEC_REFERENCE_INVALID', u.id, 'parentId');
			const g = groups.get(u.parentId) ?? [];
			g.push(u);
			groups.set(u.parentId, g);
		}
	}
	if (p.units.length !== top.size + [...groups.values()].reduce((a, g) => a + g.length, 0) || top.size + groups.size !== originalIds.size) {
		return fail('SPEC_REFERENCE_INVALID', 'plan', 'units');
	}

	// Unaffected units must remain byte-identical in canonical form (only affected units compact/split).
	// When a durable draft is supplied its pins must cover EVERY non-split unit, never a partial subset.
	if (draft) {
		for (const [key, expected] of Object.entries(draft.unaffectedCanonical ?? {})) {
			const found = p.units.filter(raw => raw && typeof raw === 'object' && (raw as { id?: unknown }).id === key && (raw as { parentId?: unknown }).parentId === undefined);
			if (found.length !== 1) return fail('SPEC_AUTHORITY_CONFLICT', key, 'unaffected');
			const parsed = parseUnit(found[0]);
			if (!parsed || canonicalUnit(parsed) !== expected) return fail('SPEC_AUTHORITY_CONFLICT', key, 'unaffected');
		}
		const expectedUnaffected = ledger.authority.units.filter(u => !groups.has(u.id)).map(u => u.id).sort();
		const pinnedKeys = Object.keys(draft.unaffectedCanonical ?? {}).sort();
		if (canonical(pinnedKeys) !== canonical(expectedUnaffected)) return fail('SPEC_BINDING_STALE', 'plan', 'unaffected');
	}

	const derivedUnits: Record<string, unknown>[] = [];
	const derivedAuthorityUnits: Record<string, unknown>[] = [];
	const derivedObligations: unknown[] = [];
	const childrenOf = new Map<string, string[]>();

	// First pass: validate split structure and predecessor/successor shape per parent group.
	const groupMeta = new Map<string, { children: RawUnit[]; derivedAfter: string[][] }>();
	for (const u of ledger.authority.units) {
		const kids = groups.get(u.id);
		if (kids) {
			if (top.has(u.id) || kids.length < 2 || kids.length > MAX_SPLIT_PER_UNIT) return fail('SPEC_AUTHORITY_CONFLICT', u.id, 'split');
			if (draft && (Object.hasOwn(draft.unaffectedCanonical, u.id) || (draft.affectedUnitIds?.length && !draft.affectedUnitIds.includes(u.id)))) {
				return fail('SPEC_AUTHORITY_CONFLICT', u.id, 'split');
			}
			const kidIds = new Set(kids.map(k => k.id));
			if (kidIds.size !== kids.length || kids.some(k => originalIds.has(k.id))) return fail('SPEC_REFERENCE_INVALID', u.id, 'id');
			// Check path conservation: disjoint non-empty subsets of parent paths with exact original union.
			const seenPaths: string[] = [];
			const pathsByChild: string[][] = [];
			for (const k of kids) {
				const paths = k.paths as string[];
				if (new Set(paths).size !== paths.length || paths.some(path => !u.paths.includes(path) || !guestPathSupported(path))) {
					return fail('SPEC_AUTHORITY_CONFLICT', k.id, 'paths');
				}
				for (const path of paths) {
					if (seenPaths.includes(path)) return fail('SPEC_AUTHORITY_CONFLICT', k.id, 'paths');
					seenPaths.push(path);
				}
				pathsByChild.push(paths);
			}
			if (canonical([...seenPaths].sort()) !== canonical([...u.paths].sort())) return fail('SPEC_AUTHORITY_CONFLICT', u.id, 'paths');
			// Check internal sibling after edges point only to earlier siblings (acyclic by construction).
			const earlier: string[] = [];
			const derivedAfter: string[][] = [];
			for (const k of kids) {
				if (!strArray(k.after) || new Set(k.after).size !== k.after.length || k.after.some(ref => ref === u.id || (!u.after.includes(ref) && !earlier.includes(ref)))) {
					return fail('SPEC_AUTHORITY_CONFLICT', k.id, 'after');
				}
				if (canonical(k.checks) !== canonical([u.checkId])) return fail('SPEC_AUTHORITY_CONFLICT', k.id, 'checks');
				const after = [...u.after];
				for (const ref of k.after) if (!after.includes(ref)) after.push(ref);
				derivedAfter.push(after);
				earlier.push(k.id);
			}
			childrenOf.set(u.id, kids.map(k => k.id));
			groupMeta.set(u.id, { children: kids, derivedAfter });
		} else {
			const item = top.get(u.id);
			if (!item) return fail('SPEC_REFERENCE_INVALID', u.id, 'id');
			if (canonical(item.paths) !== canonical(u.paths) || canonical(item.after) !== canonical(u.after) ||
				canonical(item.checks) !== canonical([u.checkId])) return fail('SPEC_AUTHORITY_CONFLICT', u.id, 'paths');
		}
	}
	// Second pass: emit derived units in original parent order (all original predecessors precede children).
	for (const u of ledger.authority.units) {
		const meta = groupMeta.get(u.id);
		if (meta) {
			meta.children.forEach((k, idx) => {
				const derived = { id: k.id, goal: k.goal, paths: [...(k.paths as string[])], after: meta.derivedAfter[idx], checks: [u.checkId], recipe: k.recipe };
				derivedUnits.push(derived);
				derivedAuthorityUnits.push({ ...u, id: k.id, paths: [...(k.paths as string[])], after: meta.derivedAfter[idx] });
			});
		} else {
			const item = top.get(u.id)!;
			const after = expandRefs(item.after, childrenOf);
			derivedUnits.push({ id: u.id, goal: item.goal, paths: [...(item.paths as string[])], after, checks: [...(item.checks as string[])], recipe: item.recipe });
			derivedAuthorityUnits.push({ ...u, paths: [...(item.paths as string[])], after });
		}
	}
	// Obligation multiset conservation per split parent: partition facts by child recipe.obligations.
	const coveredObligationIds = new Set<string>();
	for (const u of ledger.authority.units) {
		const meta = groupMeta.get(u.id);
		if (!meta) {
			derivedObligations.push(...structuredClone(ledger.obligations.filter(o => o.unitId === u.id)));
			continue;
		}
		const facts = ledger.obligations.filter(o => o.unitId === u.id);
		const factIds = new Set(facts.map(o => o.id));
		const assigned: string[] = [];
		for (const k of meta.children) {
			const list = k.recipe.obligations;
			if (!Array.isArray(list) || !list.length || !list.every(id => typeof id === 'string') || new Set(list).size !== list.length) {
				return fail('SPEC_AUTHORITY_CONFLICT', k.id, 'obligations');
			}
			for (const id of list as string[]) {
				if (!factIds.has(id) || coveredObligationIds.has(id)) return fail('SPEC_AUTHORITY_CONFLICT', k.id, 'obligations');
				coveredObligationIds.add(id);
				assigned.push(id);
			}
			const childObls = facts.filter(o => (list as string[]).includes(o.id)).map(o => ({ ...structuredClone(o), unitId: k.id }));
			derivedObligations.push(...childObls);
		}
		if (assigned.length !== facts.length) return fail('SPEC_AUTHORITY_CONFLICT', u.id, 'obligations');
	}

	let derivedLedger: Ledger;
	try {
		derivedLedger = indexObligations({ ...ledger.authority, units: derivedAuthorityUnits as unknown as Ledger['authority']['units'] },
			ledger.criteria, derivedObligations as Ledger['obligations']);
	} catch (error) {
		const code = error instanceof Error && /^SPEC_[A-Z_]+$/.test(error.message) ? error.message : 'SPEC_AUTHORITY_CONFLICT';
		return fail(code, 'plan', 'partition');
	}
	const compiled = compileSpecifications(derivedLedger, { sourceDigest: ledger.authority.sourceDigest, units: derivedUnits }, policy);
	if (!compiled.ok) return { ok: false, issues: compiled.issues };
	return { ok: true, plan: compiled.plan, partitionChildCount: derivedUnits.length - ledger.authority.units.length };
}

// Revalidate a corrected proposal against its durable draft and authoritative bindings.
export function verifyRecoveredProposal(record: { draft: RecoveryDraft; policyDigest: string; recoveryDigest: string },
	proposal: unknown, input: { ledger?: Ledger; policy?: AdaptiveBuild; policyDigest: string; recoveryDigest: string; source?: string }) {
	if (record.policyDigest !== input.policyDigest || record.recoveryDigest !== input.recoveryDigest) return { ok: false as const, code: 'SPEC_BINDING_STALE' };
	const { draft } = record;
	if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return { ok: false as const, code: 'SPEC_FIELD_MISSING' };
	if (draft.mode === 'adaptive') {
		const ledger = input.ledger;
		const policy = input.policy;
		if (!Array.isArray((proposal as Record<string, unknown>).units)) return { ok: false as const, code: 'SPEC_FIELD_MISSING' };
		const units = (proposal as { units: unknown[] }).units;
		if (!ledger || !policy) return { ok: false as const, code: 'SPEC_BINDING_STALE' };
		const hasPartition = units.some(u => u && typeof u === 'object' && 'parentId' in (u as object)) || units.length !== ledger.authority.units.length;
		if (hasPartition) {
			// Fail closed at the production frozen-ledger boundary: verifyPartition compiles a derived
			// authority with child unit IDs, whereas automatic graph slice/ownership/worker projections and
			// compileRetained bind decision.sealed.authority unit IDs. Until frozen per-child check bindings
			// exist, derived child IDs cannot be accepted as a frozen-ledger plan (FR-5.1/5.4/5.5).
			return { ok: false as const, code: 'SPEC_UNSUPPORTED_MODE' };
		}
		const byId = new Map<string, RawUnit[]>();
		for (const raw of units) {
			const parsed = parseUnit(raw);
			if (!parsed) return { ok: false as const, code: 'SPEC_REFERENCE_INVALID' };
			byId.set(parsed.id, [...(byId.get(parsed.id) ?? []), parsed]);
		}
		for (const [key, expected] of Object.entries(draft.unaffectedCanonical)) {
			const list = byId.get(key) ?? [];
			if (list.length !== 1 || canonicalUnit(list[0]!) !== expected) return { ok: false as const, code: 'SPEC_AUTHORITY_CONFLICT' };
		}
		const compiled = compileSpecifications(ledger, proposal, policy);
		if (!compiled.ok) return { ok: false as const, code: compiled.issues[0]?.code ?? 'SPEC_REFERENCE_INVALID' };
		return { ok: true as const, partitionChildCount: 0, planDigest: compiled.plan.digest };
	}
	if (draft.mode === 'ordinary') {
		const p = proposal as { slices?: unknown; design?: { spans?: unknown; recipes?: unknown } };
		if (!Array.isArray(p.slices) || !p.design || !Array.isArray(p.design.spans) || !Array.isArray(p.design.recipes)) return { ok: false as const, code: 'SPEC_FIELD_MISSING' };
		if (draft.recipeCount !== undefined && p.design.recipes.length !== draft.recipeCount) return { ok: false as const, code: 'SPEC_REFERENCE_INVALID' };
		if (draft.slicesCanonical !== undefined && canonical(p.slices) !== draft.slicesCanonical) return { ok: false as const, code: 'SPEC_AUTHORITY_CONFLICT' };
		if (draft.spansCanonical !== undefined && canonical(p.design.spans) !== draft.spansCanonical) return { ok: false as const, code: 'SPEC_AUTHORITY_CONFLICT' };
		for (const [key, expected] of Object.entries(draft.unaffectedCanonical)) {
			if (!key.startsWith('r:')) return { ok: false as const, code: 'SPEC_REFERENCE_INVALID' };
			const idx = Number(key.slice(2));
			const recipe = p.design.recipes[idx];
			if (idx < 0 || idx >= p.design.recipes.length || canonical(recipe) !== expected) return { ok: false as const, code: 'SPEC_AUTHORITY_CONFLICT' };
		}
		for (const r of p.design.recipes) { try { decodeRecipe(r); } catch { return { ok: false as const, code: 'SPEC_CAPACITY' }; } }
		try {
			if (typeof input.source !== 'string') return { ok: false as const, code: 'SPEC_BINDING_STALE' };
			compileSlices({ mode: 'projection', source: input.source, baseline: '0'.repeat(64), candidateId: 'broker-recovery', slices: p.slices as never },
				{ spans: p.design.spans, recipes: p.design.recipes } as never);
		} catch (error) {
			return { ok: false as const, code: error instanceof Error && /^SPEC_[A-Z_]+$/.test(error.message) ? error.message : 'SPEC_FIELD_MISSING' };
		}
		return { ok: true as const, partitionChildCount: 0 };
	}
	if (draft.mode === 'v1') {
		const p = proposal as { slices?: unknown; recipes?: unknown };
		if (!Array.isArray(p.slices) || !Array.isArray(p.recipes) || draft.recipeCount === undefined || p.recipes.length !== draft.recipeCount) return { ok: false as const, code: 'SPEC_REFERENCE_INVALID' };
		if (draft.slicesCanonical !== undefined && canonical(p.slices) !== draft.slicesCanonical) return { ok: false as const, code: 'SPEC_AUTHORITY_CONFLICT' };
		for (const [key, expected] of Object.entries(draft.unaffectedCanonical)) {
			if (!key.startsWith('r:')) return { ok: false as const, code: 'SPEC_REFERENCE_INVALID' };
			const idx = Number(key.slice(2));
			if (idx < 0 || idx >= p.recipes.length || canonical(p.recipes[idx]) !== expected) return { ok: false as const, code: 'SPEC_AUTHORITY_CONFLICT' };
		}
		const ids = (p.slices as { steps?: { criteria?: unknown }[] }[]).flatMap(s => Array.isArray(s.steps) ? s.steps.flatMap(st => Array.isArray(st?.criteria) ? st.criteria : []) : []);
		for (const [i, r] of p.recipes.entries()) {
			try { const decoded = decodeRecipe(r); if (ids[i] !== decoded.unitId) return { ok: false as const, code: 'SPEC_REFERENCE_INVALID' }; }
			catch (e) { return { ok: false as const, code: e instanceof Error && e.message === 'SPEC_CAPACITY' ? 'SPEC_CAPACITY' : 'SPEC_REFERENCE_INVALID' }; }
		}
		if (ids.length !== p.recipes.length) return { ok: false as const, code: 'SPEC_REFERENCE_INVALID' };
		return { ok: true as const, partitionChildCount: 0 };
	}
	return { ok: false as const, code: 'SPEC_UNSUPPORTED_MODE' };
}
