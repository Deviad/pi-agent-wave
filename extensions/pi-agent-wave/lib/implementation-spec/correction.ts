import { closeSync, fsyncSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeDigest } from '../runtime-results.ts';
import { issue, type Issue } from './validate.ts';
import { compileSpecifications, type CompileResult } from './compile.ts';
import type { Ledger } from './obligations.ts';
import type { AdaptiveBuild } from '../adaptive/build-policy-resolver.ts';

type State = 'available' | 'format-used' | 'cancelled' | 'uncertain';
type Budget = { calls: number; remainingMs: number; requiredMs: number; tokens: number; requiredTokens: number };
type Key = { runId: string; operationId: string; scope: string; implementationSpecVersion: 1 };
const block = (code: string) => ({ action: 'block' as const, code });

export function decideCorrection(state: State, issues: readonly Issue[], budget: Budget) {
	const permanent = issues.find(item => !item.correctable);
	if (permanent) return block(permanent.code);
	if (state === 'format-used') return block('SPEC_CORRECTION_EXHAUSTED');
	if (state !== 'available' || !issues.length) return block('SPEC_CORRECTION_UNCERTAIN');
	const { calls, tokens, requiredTokens, remainingMs, requiredMs } = budget;
	if (![calls, tokens, requiredTokens, remainingMs, requiredMs].every(n => Number.isSafeInteger(n) && n > 0) ||
		tokens < requiredTokens || remainingMs < requiredMs) return block('SPEC_CAPACITY');
	return { action: 'correct' as const, issues };
}

type Owner = Pick<Key, 'runId' | 'operationId'> & {
	directory: string; ledger: Ledger; policy: AdaptiveBuild; state(): State; budget: Budget;
};

// Offline adapter. The responder is the existing planning turn, never a new worker.
export async function correctPlan(owner: Owner, proposal: unknown,
	respond: (issues: readonly Issue[]) => Promise<unknown>): Promise<CompileResult> {
	const { ledger, policy } = structuredClone({ ledger: owner.ledger, policy: owner.policy });
	const first = compileSpecifications(ledger, proposal, policy);
	if (first.ok) return first;
	const stop = (code: string): CompileResult => ({ ok: false, issues: [issue(code, 'plan', 'correction')] });
	const key: Key = { runId: owner.runId, operationId: owner.operationId, implementationSpecVersion: 1,
		scope: runtimeDigest({ ledger, policy: policy.digest }) };
	const decision = claimCorrection(owner.directory, key, owner.state(), first.issues, owner.budget);
	if (decision.action === 'block') return first.issues.some(i => !i.correctable) ? first : stop(decision.code);
	if (owner.state() !== 'available') return stop('SPEC_CORRECTION_UNCERTAIN');
	try {
		const replacement = await respond(first.issues.slice(0, 8));
		if (owner.state() !== 'available') return stop('SPEC_CORRECTION_UNCERTAIN');
		const result = compileSpecifications(ledger, replacement, policy);
		return result.ok || result.issues.some(i => !i.correctable) ? result : stop('SPEC_CORRECTION_EXHAUSTED');
	} catch {
		return stop('SPEC_CORRECTION_UNCERTAIN');
	}
}

// The owner supplies a private, run-durable evidence directory under its lock.
// Even an empty file is a spent allowance. Never unlink it during attempt cleanup.
export function claimCorrection(directory: string, key: Key, state: State, issues: readonly Issue[], budget: Budget) {
	const decision = decideCorrection(state, issues, budget);
	if (decision.action === 'block') return decision;
	const { runId, operationId, scope, implementationSpecVersion } = key;
	const identity = runtimeDigest({ runId, operationId, scope, implementationSpecVersion });
	try {
		const claim = openSync(join(directory, `spec-correction-${identity}`), 'wx', 0o600);
		try { fsyncSync(claim); } finally { closeSync(claim); }
		const parent = openSync(directory, 'r');
		try { fsyncSync(parent); } finally { closeSync(parent); }
		return decision;
	} catch (error) {
		return block(error instanceof Error && 'code' in error && error.code === 'EEXIST'
			? 'SPEC_CORRECTION_EXHAUSTED' : 'SPEC_CORRECTION_UNCERTAIN');
	}
}
