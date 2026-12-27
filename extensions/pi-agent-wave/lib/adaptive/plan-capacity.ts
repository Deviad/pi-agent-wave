import { admit } from '../workflow-window.ts';
import type { CompiledManifest, CompiledSlice, PlanAuthority } from './automatic-contract.ts';
import { adaptiveAfterStartupMs, type AdaptiveBuild } from './build-policy-resolver.ts';

export type Leaf = CompiledSlice['steps'][number];
export type Group = Leaf & { fallback: Leaf[] };

// A stop precedes verification. Charge the spent parent activation AND the children,
// but only the executed branch's checks. Children are atomic (one split level).
export function capacityBlocker(slice: CompiledSlice & { steps: Group[] }, manifest: CompiledManifest,
	sealed: PlanAuthority, policy: AdaptiveBuild): string | undefined {
	const routes = Object.hasOwn(policy.taskRoutes, slice.id) ? policy.taskRoutes[slice.id]! : policy.routes;
	const steps: Group[] = slice.steps;
	const leaves = steps.flatMap(step => step.fallback.length ? step.fallback : [step]);
	const nodes = steps.reduce((n, step) => n + 1 + step.fallback.length, 0);
	const split = nodes > steps.length;
	const replay = sealed.recovery ? leaves.slice(0, -1) : [];
	// Interrupt the last call after the longest verified prefix. Nodes already
	// include the original prefix, split parents and all remaining work.
	const interrupted = replay.length ? 1 : 0;
	const calls = nodes + interrupted;
	const activations = calls + replay.length;
	const replacementStartupMs = interrupted * 60_000;
	const checks = [...leaves, ...replay].reduce((n, leaf) => n + leaf.checks.length, 0);
	if (checks > 3) return `checks (${checks} including replay; maximum 3)`;
	if (slice.task.length > 8192 || steps.some(step => step.goal.length > 8192)) return 'task or goal length';
	const sections = { slice: JSON.stringify(slice), manifest: JSON.stringify(manifest) };
	if (Object.values(sections).some(text => Buffer.byteLength(text) > 48_000)) return 'plan bytes';
	if (!Object.keys(policy.routes).length || !Number.isSafeInteger(policy.reserveMs) || policy.reserveMs <= 0) return 'missing frozen routes or reserve';
	for (const model of new Set([...Object.keys(policy.routes), ...Object.keys(routes)])) {
		if (!Object.hasOwn(policy.routes, model) || !Object.hasOwn(routes, model) || !Object.hasOwn(sealed.windows, model)) return `${model}: missing frozen capacity`;
		const limits = routes[model];
		if (!limits || !Number.isSafeInteger(limits.maxDepth) || limits.maxDepth < 0 ||
			![limits.maxSteps, limits.maxProviderCalls, limits.stepWallMs].every(n => Number.isSafeInteger(n) && n > 0) ||
			!['narrow', 'cohesive'].includes(limits.profile)) return `${model}: invalid frozen capacity`;
		if (split && (limits.profile !== 'cohesive' || limits.maxDepth < 1)) return `${model}: profile or maxDepth`;
		if (activations > limits.maxSteps) return `${model}: maxSteps`;
		if (calls > limits.maxProviderCalls) return `${model}: maxProviderCalls`;
		if (activations * limits.stepWallMs + replacementStartupMs + policy.reserveMs > adaptiveAfterStartupMs) return `${model}: stepWallMs plus reserve`;
		try {
			// Full tree includes every pending fallback. Dispatch still admits the actual source and prompt.
			admit(sealed.windows, model, sections);
		} catch (error) {
			return `${model}: context ${String(error)}`;
		}
	}
}
