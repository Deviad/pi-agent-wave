import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { canonical } from '../runtime-results.ts';
import { guestPathSupported } from '../runtime-staging.ts';
import type { CompiledManifest, CompiledPlan, Criterion, PlanAuthority, ProofUnit } from './automatic-contract.ts';
import type { AdaptiveBuild } from './build-policy-resolver.ts';
import { capacityBlocker, type Group, type Leaf } from './plan-capacity.ts';
import { validatePlan } from './step-plan-validator.ts';

const strict = { additionalProperties: false };
const envelope = Type.Object({ sourceDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }), units: Type.Array(Type.Unknown()) }, strict);
const strings = Type.Array(Type.String());
const assignment = Type.Object({ id: Type.String(), goal: Type.String({ pattern: '\\S' }), paths: strings, after: strings, checks: strings }, strict);
type Unit = ProofUnit & { goal: string };

function invalid(unit: ProofUnit, detail: string): never {
	throw new Error(`[adaptive_plan] ${unit.criterionId} (${unit.id}): ${detail}`);
}
function capacity(units: ProofUnit[], reason: string): never {
	throw new Error(`[capacity_exceeded] ${units.map(u => u.criterionId).join(', ')}: ${reason}; select a smaller independently verifiable scope`);
}
type Requirements = readonly Pick<Criterion, 'id' | 'text'>[];

function assignments(sealed: PlanAuthority, proposal: unknown, criteria?: Requirements): Unit[] {
	const first = sealed.units[0];
	if (!first) throw new Error('[adaptive_plan] no sealed obligations');
	if (!Value.Check(envelope, proposal) || proposal.sourceDigest !== sealed.sourceDigest) invalid(first, 'proposal or source digest');
	const requirements = criteria && new Map(criteria.map(c => [c.id, c.text]));
	if (criteria && requirements?.size !== criteria.length) invalid(first, 'duplicate frozen criterion');
	const prior = new Set<string>();
	const proofs = new Map<string, string>();
	const fixtures = new Map<string, string>();
	const units = sealed.units.map((unit, index) => {
		const item = proposal.units[index];
		if (!Value.Check(assignment, item) || item.id !== unit.id || prior.has(unit.id)) invalid(unit, 'missing, repeated or out-of-order assignment');
		if (item.goal.length > 8192) capacity([unit], 'goal length');
		if (!unit.paths.length || !unit.paths.every(guestPathSupported) || new Set(unit.paths).size !== unit.paths.length ||
			canonical(item.paths) !== canonical(unit.paths)) invalid(unit, 'ownership');
		if (!unit.after.every(id => prior.has(id)) || new Set(unit.after).size !== unit.after.length ||
			canonical(item.after) !== canonical(unit.after)) invalid(unit, 'dependency order');
		const { checkId, check } = unit;
		if (item.checks.length !== 1 || item.checks[0] !== checkId ||
			(proofs.has(checkId) && proofs.get(checkId) !== canonical(check)) ||
			(fixtures.has(check.fixture) && fixtures.get(check.fixture) !== check.digest) ||
			(unit.kind === 'lasting' && check.expectedExit !== 0)) invalid(unit, 'check binding');
		proofs.set(checkId, canonical(check));
		fixtures.set(check.fixture, check.digest);
		prior.add(unit.id);
		if (!requirements) return { ...unit, goal: item.goal };
		const text = requirements.get(unit.criterionId);
		if (!text?.trim()) invalid(unit, 'missing frozen criterion');
		const phase = unit.kind === 'transitional' ? 'RED' : 'GREEN';
		return { ...unit, goal: `Mandatory ${phase} (${unit.criterionId}): ${text}\nAdvisory Thinker goal: ${JSON.stringify(item.goal)}` };
	});
	if (proposal.units.length !== units.length) invalid(first, 'extra assignment');
	return units;
}

function includesPath(parent: string, path: string) {
	return path === parent || path.startsWith(`${parent}/`);
}
function ownership(units: Unit[]) {
	const paths = [...new Set(units.flatMap(unit => unit.paths))];
	return paths.filter(path => !paths.some(other => other !== path && includesPath(other, path)));
}

// A later obligation can join previously independent components. Preserve source
// order both within each merged component and among its remaining siblings.
function components(units: Unit[]) {
	const groups: Unit[][] = [];
	for (const unit of units) {
		const linked = groups.filter(group => group.some(other => unit.after.includes(other.id) || unit.criterionId === other.criterionId ||
			unit.paths.some(a => other.paths.some(b => includesPath(a, b) || includesPath(b, a)))));
		const [target, ...merged] = linked;
		if (!target) groups.push([unit]);
		else {
			for (const group of merged) {
				groups.splice(groups.indexOf(group), 1);
				target.push(...group);
			}
			target.push(unit);
			if (target.length > 3) capacity(target, 'fallback leaf checks exceed 3');
			if (merged.length) target.sort((a, b) => units.indexOf(a) - units.indexOf(b));
		}
	}
	return groups;
}

function manifestFor(units: Unit[]): CompiledManifest {
	const lasting = units.filter(unit => unit.kind === 'lasting').map(unit => unit.checkId);
	const last = units.at(-1)!;
	if (last.kind !== 'lasting') invalid(last, 'missing terminal lasting proof');
	return {
		required: Object.fromEntries(units.map(unit => [unit.id, unit === last ? [...new Set([unit.checkId, ...lasting])] : [unit.checkId]])),
		checks: Object.fromEntries(units.map(unit => [unit.checkId, structuredClone(unit.check)])),
	};
}

function leaf(unit: Unit, manifest: CompiledManifest, previous?: string): Leaf {
	return { id: unit.id, goal: unit.goal, paths: [...unit.paths], criteria: [unit.id], checks: [...manifest.required[unit.id]!],
		after: previous ? [previous] : [], fallback: [] };
}

// Each atomic proof consumes at least one check on the all-split path. Thus
// there are at most three leaves, regardless of the configured depth ceiling.
function* partitions(units: Unit[], manifest: CompiledManifest, previous?: string): Generator<Group[]> {
	if (!units.length) { yield []; return; }
	const first = units[0]!;
	for (let size = units.length; size > 0; size--) {
		const batch = units.slice(0, size);
		if (size > 1 && batch.some(u => u.kind !== 'lasting' || u.storyId !== first.storyId)) continue;
		const fallback = size === 1 ? [] : batch.map((u, i) => leaf(u, manifest, batch[i - 1]?.id));
		let id = first.id;
		if (fallback.length) {
			let suffix = 0;
			do { id = `group-${suffix++}`; } while (Object.hasOwn(manifest.required, id));
		}
		const step = { id, goal: batch.map(u => u.goal).join('\n'), paths: size === 1 ? [...first.paths] : ownership(batch),
			criteria: batch.map(u => u.id), checks: [...new Set(batch.flatMap(u => manifest.required[u.id]!))],
			after: previous ? [previous] : [], fallback };
		for (const tail of partitions(units.slice(size), manifest, id)) yield [step, ...tail];
	}
}

function compileSlice(units: Unit[], sealed: PlanAuthority, policy: AdaptiveBuild) {
	const manifest = manifestFor(units);
	const id = units[0]!.id;
	const ownedPaths = ownership(units);
	const task = units.map(unit => unit.goal).join('\n');
	let reason = 'no admissible partition';
	for (const steps of partitions(units, manifest)) {
		const slice = { id, name: `Implement ${id}`, task, ownedPaths, steps };
		const blocker = capacityBlocker(slice, manifest, sealed, policy);
		if (blocker) { reason = blocker; continue; }
		try {
			return validatePlan(slice, manifest, policy, units.map(({ check }) => ({ name: check.fixture, sha256: check.digest })));
		} catch (error) {
			invalid(units[0]!, `${units.map(unit => unit.criterionId).join(', ')}: ${String(error)}`);
		}
	}
	return capacity(units, reason);
}

export function compilePlan(sealed: PlanAuthority, proposal: unknown, policy: AdaptiveBuild, criteria?: Requirements): CompiledPlan {
	const plans = components(assignments(sealed, proposal, criteria)).map(group => compileSlice(group, sealed, policy));
	const slices = plans.map(plan => plan.slice);
	const manifests = Object.fromEntries(plans.map(plan => [plan.slice.id, plan.manifest]));
	const digest = createHash('sha256').update(canonical({ sealed, policyDigest: policy.digest, slices, manifests })).digest('hex');
	return { slices, manifests, digest };
}
