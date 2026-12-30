import { createHash } from 'node:crypto';

export const DEFAULT_CALL_POLICY = {
	version: 1,
	normalMaxMs: 600_000,
	finalMaxMs: 180_000,
	minUsefulMs: 15_000,
	reapMaxMs: 5_000,
	finishReserveMs: 60_000,
	maxFinalCalls: 1,
} as const;

export type CallPolicyV1 = {
	readonly version: 1;
	readonly normalMaxMs: number;
	readonly finalMaxMs: number;
	readonly minUsefulMs: number;
	readonly reapMaxMs: number;
	readonly finishReserveMs: number;
	readonly maxFinalCalls: 1;
};

const KEYS = ['version', 'normalMaxMs', 'finalMaxMs', 'minUsefulMs', 'reapMaxMs', 'finishReserveMs', 'maxFinalCalls'] as const;

function refuse(): never {
	throw new Error('[call_policy] invalid callPolicy');
}

/** Canonical alphabetical field order; JSON.stringify then matches Python sort_keys canonical JSON byte-for-byte. */
export function normalizeCallPolicy(input: unknown): CallPolicyV1 {
	if (!input || typeof input !== 'object' || Array.isArray(input)) refuse();
	const value = input as Record<string, unknown>;
	const keys = Object.keys(value).sort();
	const expected = [...KEYS].sort();
	if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) refuse();
	for (const key of KEYS) {
		if (key === 'version' || key === 'maxFinalCalls') {
			if (value[key] !== 1) refuse();
		} else if (typeof value[key] !== 'number' || !Number.isSafeInteger(value[key]) || (value[key] as number) < 1) {
			refuse();
		}
	}
	const normalMaxMs = value.normalMaxMs as number;
	const finalMaxMs = value.finalMaxMs as number;
	const minUsefulMs = value.minUsefulMs as number;
	const reapMaxMs = value.reapMaxMs as number;
	const finishReserveMs = value.finishReserveMs as number;
	if (minUsefulMs > Math.min(normalMaxMs, finalMaxMs)) refuse();
	const sumMs = normalMaxMs + finalMaxMs + reapMaxMs + finishReserveMs;
	if (!Number.isSafeInteger(sumMs) || sumMs * 1_000_000 > Number.MAX_SAFE_INTEGER) refuse();
	return {
		finalMaxMs,
		finishReserveMs,
		maxFinalCalls: 1,
		minUsefulMs,
		normalMaxMs,
		reapMaxMs,
		version: 1,
	};
}

export function callPolicyDigest(policy: CallPolicyV1): string {
	return createHash('sha256').update(JSON.stringify(normalizeCallPolicy(policy))).digest('hex');
}
