import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeDigest } from '../runtime-results.ts';
import { issue, type Issue } from './validate.ts';
import { isMeasuredCapacityIssue, validateSpecIssue } from './limits.ts';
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

export type SpecAdmissionInput = {
	readonly remainingMs: number;
	readonly remainingCalls: number;
	readonly requestBytes: number;
	readonly correctionUsed: boolean;
	readonly inputBudgetBytes?: number;
	readonly modelLimits?: { readonly contextWindow: number; readonly maxTokens: number } | null;
	readonly finalReserveMs?: number;
	readonly correctionReserveMs?: number;
	readonly settlementMarginMs?: number;
	readonly finalProposalBytes?: number;
	readonly correctionOverheadBytes?: number;
	readonly explorationOverheadBytes?: number;
	readonly explorationReserveMs?: number;
};

// Pure budget admission before optional exploration: exploration is allowed only while residual
// budget still covers final submission plus the one reserved correction. Token headroom is reported
// as 'unknown' unless a trustworthy counter exists (never a guessed token count).
export function admitSpecExploration(input: SpecAdmissionInput) {
	const finalMs = input.finalReserveMs ?? 20_000;
	const repairMs = input.correctionReserveMs ?? 20_000;
	const settleMs = input.settlementMarginMs ?? 5_000;
	const finalBytes = input.finalProposalBytes ?? 65_536;
	const correctionBytes = input.correctionOverheadBytes ?? 131_072;
	const exploreBytes = input.explorationOverheadBytes ?? 32_768;
	const budgetBytes = input.inputBudgetBytes;
	const nums = [input.remainingMs, input.remainingCalls, input.requestBytes, finalMs, repairMs, settleMs, finalBytes, correctionBytes, exploreBytes];
	const finite = nums.every(n => Number.isFinite(n) && n >= 0) && Number.isSafeInteger(input.remainingCalls) &&
		(input.inputBudgetBytes === undefined || (Number.isSafeInteger(input.inputBudgetBytes) && input.inputBudgetBytes > 0));
	const finalOnlyTime = input.remainingMs >= finalMs + settleMs;
	const repairTime = input.remainingMs >= finalMs + repairMs + settleMs;
	const fitsFinalBytes = budgetBytes === undefined || input.requestBytes + finalBytes <= budgetBytes;
	const fitsRepairBytes = budgetBytes === undefined || input.requestBytes + finalBytes + correctionBytes <= budgetBytes;
	const fitsExploreBytes = budgetBytes === undefined || input.requestBytes + finalBytes + correctionBytes + exploreBytes <= budgetBytes;
	const exploreMs = input.explorationReserveMs ?? 10_000;
	const canSubmitFinal = finite && finalOnlyTime && input.remainingCalls >= 1 && fitsFinalBytes;
	const canCorrect = canSubmitFinal && !input.correctionUsed && repairTime && input.remainingCalls >= 2 && fitsRepairBytes;
	const allowExploration = canCorrect && input.remainingMs >= finalMs + repairMs + settleMs + exploreMs &&
		input.remainingCalls >= 3 && fitsExploreBytes;
	const reason = !canSubmitFinal ? 'final-budget-insufficient' : input.correctionUsed ? 'correction-exhausted' : allowExploration ? 'reserved' : 'reduced-headroom';
	return {
		canSubmitFinal, canCorrect, allowExploration, reason,
		headroom: {
			remainingMs: Math.max(0, Math.floor(input.remainingMs)),
			remainingCalls: Math.max(0, input.remainingCalls),
			requestBytesRemaining: budgetBytes !== undefined && finite ? Math.max(0, budgetBytes - input.requestBytes) : 'unknown' as const,
			tokens: 'unknown' as const,
		},
	};
}

function writePrivateExclusive(path: string, body: string): void {
	const fd = openSync(path, 'wx', 0o600);
	try {
		writeFileSync(fd, body, 'utf8');
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

export type CapacityEdit = {
	readonly id: number;
	readonly recipeIndex: number;
	readonly stepIndex: number;
	readonly field: 'detail';
	readonly currentBytes: number;
	readonly maxBytes: number;
};

export type RecoveryDraft = {
	readonly version: 1;
	readonly mode: 'adaptive' | 'ordinary' | 'v1';
	readonly editMode?: 'capacity-edits';
	readonly allowedEdits?: readonly CapacityEdit[];
	readonly affectedCanonical?: Record<string, string>;
	readonly sourceDigest?: string;
	readonly slicesCanonical?: string;
	readonly spansCanonical?: string;
	readonly unaffectedCanonical: Record<string, string>;
	readonly affectedUnitIds: readonly string[];
	readonly recipeCount?: number;
};

export type RecoveryClaimExtra = {
	readonly draft: RecoveryDraft;
	readonly policyDigest: string;
	readonly recoveryDigest: string;
};

// Size-only durable correction claim. Keeps the exact durable claim filename from claimCorrection
// (so format/schema/semantic/size share one allowance per logical planning decision) and binds the
// frozen recovery policy digest and draft/proposal digest in an immutable sidecar record.
export function claimRecoveryCorrection(directory: string, key: Key, state: State, rawIssues: readonly unknown[], budget: Budget, extra: RecoveryClaimExtra) {
	const issues = rawIssues.map(validateSpecIssue);
	const bad = rawIssues.find(item => !isMeasuredCapacityIssue(item));
	if (!issues.length || issues.some(i => i === null) || bad !== undefined) {
		const firstCode = bad && typeof (bad as { code?: unknown }).code === 'string' && /^SPEC_[A-Z_]{1,48}$/.test((bad as { code: string }).code)
			&& (bad as { code: string }).code !== 'SPEC_CAPACITY' ? (bad as { code: string }).code : 'SPEC_CAPACITY';
		return { action: 'block' as const, code: firstCode, disposition: 'not-eligible' as const };
	}
	if (state === 'format-used') return { action: 'block' as const, code: 'SPEC_CORRECTION_EXHAUSTED', disposition: 'exhausted' as const };
	if (state !== 'available') return { action: 'block' as const, code: 'SPEC_CORRECTION_UNCERTAIN', disposition: 'uncertain' as const };
	const { calls, tokens, requiredTokens, remainingMs, requiredMs } = budget;
	if (![calls, tokens, requiredTokens, remainingMs, requiredMs].every(n => Number.isSafeInteger(n) && n > 0) ||
		tokens < requiredTokens || remainingMs < requiredMs) return { action: 'block' as const, code: 'SPEC_CAPACITY', disposition: 'no-budget' as const };
	const hex = /^[a-f0-9]{64}$/;
	if (!hex.test(extra.policyDigest) || !hex.test(extra.recoveryDigest) || !extra.draft || typeof extra.draft !== 'object' || extra.draft.version !== 1 ||
		!['adaptive', 'ordinary', 'v1'].includes(extra.draft.mode)) {
		return { action: 'block' as const, code: 'SPEC_CORRECTION_UNCERTAIN', disposition: 'uncertain' as const };
	}
	const unaffectedKeys = Object.keys(extra.draft.unaffectedCanonical ?? {});
	if (!Array.isArray(extra.draft.affectedUnitIds) || !extra.draft.affectedUnitIds.length || extra.draft.affectedUnitIds.length > 128 ||
		!extra.draft.affectedUnitIds.every(id => typeof id === 'string' && id.length <= 128) ||
		new Set(extra.draft.affectedUnitIds).size !== extra.draft.affectedUnitIds.length ||
		!unaffectedKeys.every(k => typeof k === 'string' && k.length <= 256)) {
		return { action: 'block' as const, code: 'SPEC_CORRECTION_UNCERTAIN', disposition: 'uncertain' as const };
	}
	const proposalDigest = runtimeDigest(extra.draft);
	const { runId, operationId, scope, implementationSpecVersion } = key;
	const identity = runtimeDigest({ runId, operationId, scope, implementationSpecVersion });
	const binding = {
		version: 1 as const, claimId: identity, runId, operationId, scope, policyDigest: extra.policyDigest,
		recoveryDigest: extra.recoveryDigest, proposalDigest,
		draft: extra.draft,
		issues: issues.filter(Boolean), measuredSummary: issues.filter(Boolean).map(i => ({ kind: i!.kind, unitId: i!.unitId, field: i!.field, actual: i!.actual, limit: i!.limit, measure: i!.measure })),
	};
	const serialized = JSON.stringify(binding);
	if (Buffer.byteLength(serialized, 'utf8') > 4 * 1024 * 1024) {
		return { action: 'block' as const, code: 'SPEC_CORRECTION_UNCERTAIN', disposition: 'uncertain' as const };
	}
	try {
		const claimPath = join(directory, `spec-correction-${identity}`);
		const fd = openSync(claimPath, 'wx', 0o600);
		try { fsyncSync(fd); } finally { closeSync(fd); }
		writePrivateExclusive(join(directory, `spec-recovery-${identity}.json`), serialized);
		const parent = openSync(directory, 'r');
		try { fsyncSync(parent); } finally { closeSync(parent); }
		return { action: 'correct' as const, disposition: 'claimed' as const, claimId: identity, proposalDigest, issues: binding.measuredSummary };
	} catch (error) {
		const exists = error instanceof Error && 'code' in error && error.code === 'EEXIST';
		if (exists) {
			// A prior completed recovery claim has a matching binding record; a bare pre-existing claim
			// file (duplicate delivery, another process or crash before binding) is uncertain, never spent cleanly.
			try {
				const prior = JSON.parse(readFileSync(join(directory, `spec-recovery-${identity}.json`), 'utf8')) as Record<string, unknown>;
				if (prior && prior.claimId === identity && prior.policyDigest === extra.policyDigest && prior.recoveryDigest === extra.recoveryDigest) {
					return { action: 'block' as const, code: 'SPEC_CORRECTION_EXHAUSTED', disposition: 'exhausted' as const };
				}
			} catch { /* fall through to uncertain */ }
			return { action: 'block' as const, code: 'SPEC_CORRECTION_UNCERTAIN', disposition: 'uncertain' as const };
		}
		return { action: 'block' as const, code: 'SPEC_CORRECTION_UNCERTAIN', disposition: 'uncertain' as const };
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
