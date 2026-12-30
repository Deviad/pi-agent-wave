import { createHash } from 'node:crypto';
import { callPolicyDigest, normalizeCallPolicy } from '../call-policy.ts';

export const implementationStepMs = 3 * 60 * 60 * 1000;
const defaults = {
	thresholds: [70, 85, 95, 100], stepWallMs: implementationStepMs, maxDepth: 2,
	maxSteps: 8, maxProviderCalls: 12, profile: 'narrow',
};
const reserveMs = 60_000;
export const implementationAttemptMs = defaults.maxSteps * implementationStepMs + 600_000;
export const adaptiveAfterStartupMs = implementationAttemptMs - 60_000;
const legacyAfterStartupMs = 3_300_000 - 60_000;

// Frozen short routes retain their original admission and dispatch ceiling.
export function capacityMs(stepWallMs: number) {
	return stepWallMs === implementationStepMs ? adaptiveAfterStartupMs : legacyAfterStartupMs;
}

function refuse(reason: string): never {
	throw new Error(`[adaptive_build] ${reason}`);
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function entries(value: unknown) {
	if (!record(value)) refuse('expected a configuration object');
	return Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function validate(value: unknown): asserts value is Partial<typeof defaults> {
	for (const [key, item] of entries(value)) {
		if (key === 'stepOutputTokens' || key === 'totalOutputTokens') refuse('output cap enforcement unavailable');
		if (!Object.hasOwn(defaults, key)) refuse('unknown setting');
		if (key === 'thresholds') {
			if (!Array.isArray(item) || item.length !== 4 || item[3] !== 100) refuse('invalid thresholds');
			let previous = 0;
			for (const percent of item) {
				if (!Number.isSafeInteger(percent) || percent <= previous) refuse('invalid thresholds');
				previous = percent;
			}
		} else if (key === 'profile') {
			if (item !== 'cohesive' && item !== 'narrow') refuse('invalid profile');
		} else if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < (key === 'maxDepth' ? 0 : 1) || (key === 'maxDepth' && item > 8)) {
			refuse('invalid budget');
		}
	}
}

function overrides(value: unknown, allowed: (key: string) => boolean) {
	return new Map(entries(value).map(([name, settings]) => {
		if (!allowed(name)) refuse('invalid override key');
		validate(settings);
		return [name, settings] as const;
	}));
}

function strictest(routes: Record<string, typeof defaults>) {
	const values = Object.values(routes);
	const min = (key: 'stepWallMs' | 'maxDepth' | 'maxSteps' | 'maxProviderCalls') => Math.min(...values.map(v => v[key]));
	return {
		thresholds: defaults.thresholds.map((_, i) => Math.min(...values.map(v => v.thresholds[i]!))),
		stepWallMs: min('stepWallMs'), maxDepth: min('maxDepth'), maxSteps: min('maxSteps'),
		maxProviderCalls: min('maxProviderCalls'), profile: values.some(v => v.profile === 'narrow') ? 'narrow' : 'cohesive',
	};
}

export function freezeAdaptiveBuild(input: unknown, repository: boolean, chain: string[],
	windows: Record<string, { contextWindow: number; maxTokens: number }>) {
	if (input === undefined) return undefined;
	if (!record(input) || input.version !== 1 || typeof input.enabled !== 'boolean' ||
		Object.keys(input).some(k => !['version', 'enabled', 'defaults', 'byModel', 'byTask', 'callPolicy'].includes(k))) refuse('invalid policy');
	const callPolicy = input.callPolicy === undefined ? undefined : normalizeCallPolicy(input.callPolicy);
	if (input.enabled && !repository) refuse('requires ordinary repository build');
	const { defaults: base = {}, byModel = {}, byTask = {} } = input;
	validate(base);
	const baseline = { ...defaults, ...base };
	const models = [...new Set(chain)].sort();
	const modelOverrides = overrides(byModel, model => models.includes(model));
	const tasks = overrides(byTask, name => /^[a-z0-9][a-z0-9-]{0,63}$/.test(name));
	if (!input.enabled) return undefined;
	if (!models.length || models.some(model => !Object.hasOwn(windows, model))) refuse('missing frozen implementer capabilities');
	function resolve(task: Partial<typeof defaults>) {
		return Object.fromEntries(models.map(model => {
			const limits = { ...baseline, ...modelOverrides.get(model), ...task };
			if (limits.stepWallMs !== implementationStepMs) {
				limits.stepWallMs = Math.min(legacyAfterStartupMs - reserveMs, limits.stepWallMs);
			}
			limits.maxProviderCalls = Math.min(defaults.maxProviderCalls, limits.maxProviderCalls);
			limits.thresholds = [...limits.thresholds];
			return [model, limits] as const;
		}));
	}
	const routes = resolve({});
	const taskRoutes = Object.fromEntries([...tasks].map(([key, task]) => [key, resolve(task)] as const));
	const policy = { version: 1, offlineProjection: true, reserveMs, routes, taskRoutes, defaults: strictest(routes),
		byTask: Object.fromEntries(Object.entries(taskRoutes).map(([key, group]) => [key, strictest(group)] as const)),
		...(callPolicy === undefined ? {} : { callPolicy, callPolicyDigest: callPolicyDigest(callPolicy) }) };
	// Fixed field order, sorted route and task keys, no caller-owned objects.
	return { ...policy, digest: createHash('sha256').update(JSON.stringify(policy)).digest('hex') };
}

export type AdaptiveBuild = NonNullable<ReturnType<typeof freezeAdaptiveBuild>>;
