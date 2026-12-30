import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { canonical } from '../runtime-results.ts';
import { guestPathSupported } from '../runtime-staging.ts';
import { capacityMs, type AdaptiveBuild } from './build-policy-resolver.ts';

const strict = { additionalProperties: false };
const id = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' });
const text = Type.String({ pattern: '\\S', maxLength: 8192 });
const ids = Type.Array(id, { minItems: 1, uniqueItems: true });
const paths = Type.Array(text, { minItems: 1, uniqueItems: true });
const fields = { id, goal: text, criteria: ids, checks: ids, paths, after: Type.Array(id, { uniqueItems: true }) };
export const adaptiveStepSchema = Type.Object({ ...fields, fallback: Type.Array(Type.Unknown()) }, strict);
const sliceSchema = Type.Object({ id, name: text, task: text, ownedPaths: paths, steps: Type.Array(adaptiveStepSchema, { minItems: 1 }) }, strict);
const check = Type.Object({ fixture: text, digest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
	expectedExit: Type.Union([Type.Literal(0), Type.Literal(1)]),
	assertions: Type.Array(Type.Object({ key: id, equals: text }, strict), { minItems: 1 }) }, strict);
const manifestSchema = Type.Object({ required: Type.Record(id, ids, strict), checks: Type.Record(id, check, strict) }, strict);

function requirePlan(condition: unknown): asserts condition {
	if (!condition) throw new Error('[adaptive_plan] invalid step tree, coverage or check authority');
}

function same(actual: string[], expected: string[]) {
	return actual.length === expected.length && new Set(actual).size === actual.length && expected.every(key => actual.includes(key));
}

export function validateTree(value: unknown, limits: AdaptiveBuild['defaults'], authority?: Static<typeof manifestSchema>) {
	requirePlan(Buffer.byteLength(JSON.stringify(value) ?? '') <= 48_000 && Value.Check(sliceSchema, value));
	const names = new Set<string>();
	const owned = value.ownedPaths;
	requirePlan(owned.every(path => guestPathSupported(path) && !owned.some(other => path.startsWith(`${other}/`))));
	function visit(nodes: unknown[], parent: string[], depth: number, expected?: string[], terminal = true) {
		requirePlan(depth <= limits.maxDepth);
		const prior = new Set<string>();
		const criteria: string[] = [];
		const checks = new Set<string>();
		for (const node of nodes) {
			requirePlan(Value.Check(adaptiveStepSchema, node) && !names.has(node.id) && names.size < limits.maxSteps);
			requirePlan(node.after.every(key => prior.has(key)));
			requirePlan(node.paths.every(path => guestPathSupported(path) && parent.some(p => path === p || path.startsWith(`${p}/`))));
			if (expected && depth > 0) requirePlan(node.criteria.length < expected.length);
			if (node.criteria.length > 1) requirePlan(limits.profile === 'cohesive' && node.fallback.length > 1);
			const last = terminal && node === nodes.at(-1);
			if (authority) {
				const needed = new Set(node.criteria.flatMap(key => {
					requirePlan(Object.hasOwn(authority.required, key));
					return authority.required[key]!;
				}));
				requirePlan(same(node.checks, [...needed]));
				if (last) requirePlan(node.checks.some(key => authority.checks[key]?.expectedExit === 0));
			}
			names.add(node.id);
			if (node.fallback.length) requirePlan(same(node.checks, visit(node.fallback, node.paths, depth + 1, node.criteria, last)));
			prior.add(node.id);
			criteria.push(...node.criteria);
			for (const key of node.checks) checks.add(key);
		}
		requirePlan(same(criteria, expected ?? criteria));
		return [...checks];
	}
	const all = visit(value.steps, owned, 0, authority && Object.keys(authority.required));
	if (authority) requirePlan(same(all, Object.keys(authority.checks)));
	requirePlan(value.steps.length <= limits.maxProviderCalls && value.steps.reduce((n, item) => n + item.checks.length, 0) <= 3);
	return value;
}

export function acceptedPlans(payload: Record<string, unknown> | undefined, policy: AdaptiveBuild, inputs: readonly {name: string; sha256: string}[]) {
	const slices = payload?.slices;
	const manifests = payload?.manifests;
	requirePlan(Array.isArray(slices) && Value.Check(Type.Record(id, manifestSchema, strict), manifests));
	const plans = slices.map(slice => {
		requirePlan(Value.Check(sliceSchema, slice) && Object.hasOwn(manifests, slice.id));
		return validatePlan(slice, manifests[slice.id], policy, inputs);
	});
	requirePlan(same(plans.map(p => p.slice.id), Object.keys(manifests)));
	return plans;
}

export function implementationEnvelope(accepted: ReturnType<typeof validatePlan> | undefined, policy: AdaptiveBuild, model: string, assignment: string) {
	requirePlan(accepted);
	const { slice, manifest, digest, policyDigest } = accepted;
	const routes = Object.hasOwn(policy.taskRoutes, slice.id) ? policy.taskRoutes[slice.id]! : policy.routes;
	requirePlan(slice.task === assignment && policy.digest === policyDigest && Object.hasOwn(routes, model));
	const limits = routes[model]!;
	requirePlan(slice.steps.length * limits.stepWallMs + policy.reserveMs <= capacityMs(limits.stepWallMs));
	return { digest, policyDigest, owned: slice.ownedPaths, checks: manifest.checks, required: manifest.required,
		...(policy.callPolicy === undefined ? {} : { callPolicy: policy.callPolicy, callPolicyDigest: policy.callPolicyDigest }),
		plan: { ...limits, reserveMs: policy.reserveMs, steps: slice.steps } };
}

export function validatePlan(slice: unknown, manifest: unknown, policy: AdaptiveBuild, inputs: readonly {name: string; sha256: string}[]) {
	requirePlan(Buffer.byteLength(JSON.stringify(manifest) ?? '') <= 48_000 && Value.Check(manifestSchema, manifest));
	for (const proof of Object.values(manifest.checks)) {
		requirePlan(inputs.some(input => input.name === proof.fixture && input.sha256 === proof.digest));
		if (proof.expectedExit === 1) requirePlan(proof.assertions.some(a => a.key === 'assertion' || a.key === 'missing-target'));
	}
	requirePlan(Value.Check(sliceSchema, slice));
	const limits = Object.hasOwn(policy.byTask, slice.id) ? policy.byTask[slice.id]! : policy.defaults;
	const plan = { slice: validateTree(slice, limits, manifest), manifest, policyDigest: policy.digest };
	const routes = Object.hasOwn(policy.taskRoutes, slice.id) ? policy.taskRoutes[slice.id]! : policy.routes;
	for (const route of Object.values(routes)) {
		requirePlan(plan.slice.steps.length * route.stepWallMs + policy.reserveMs <= capacityMs(route.stepWallMs));
	}
	return { ...plan, digest: createHash('sha256').update(canonical(plan)).digest('hex') };
}
