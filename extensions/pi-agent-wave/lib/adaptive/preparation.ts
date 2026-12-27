import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { resolveAgentDir } from '../agent-paths.mjs';
import type { Criterion, PlanAuthority, ProofUnit } from './automatic-contract.ts';
import { catalogDigest, matchTemplate } from './check-catalog.ts';
import { checkTargets, indexStories, type ProofTargets } from './story-index.ts';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { runtimeDigest as digest } from '../runtime-results.ts';
import { approvalStore } from './approval-store.ts';
import { approved, fixtureDigest, reviewCheck, type ReviewUI } from './approval-proposal.ts';

export type PreparationRequest = {
	root: string; revision: string; documents: { name: string; text: string }[]; selection?: string[];
	policyDigest: string; environmentDigest: string; inputsDigest: string; windows: PlanAuthority['windows']; recovery: boolean;
};
type Ready = {
	status: 'ready'; id: string; authority: PlanAuthority; fixtures: { name: string; content: string }[];
	criteria: Criterion[]; pending: Criterion[]; receipts: string[]; catalogDigest: string;
};
type Result = Ready | { status: 'needs_approval' | 'needs_clarification' | 'blocked'; id: string; reason: string };

function identity(request: PreparationRequest) {
	return digest({ version: 1, request, catalogDigest });
}

const requestSchema = Type.Object({
	root: Type.String(), revision: Type.String(), documents: Type.Array(Type.Object({ name: Type.String(), text: Type.String() })),
	selection: Type.Optional(Type.Array(Type.String())), policyDigest: Type.String(), environmentDigest: Type.String(),
	inputsDigest: Type.String(), windows: Type.Record(Type.String(), Type.Object({ contextWindow: Type.Number(), maxTokens: Type.Number() })),
	recovery: Type.Boolean(),
}, { additionalProperties: false });

function load(id: string, agentDir: string) {
	const store = approvalStore(agentDir, id);
	const request = store.read('request');
	if (!Value.Check(requestSchema, request)) throw new Error('Missing or invalid preparation');
	if (identity(request) !== id) throw new Error('Preparation changed');
	return request;
}

function resolve(request: PreparationRequest, agentDir: string, now: number, persist: boolean): Result {
	const id = identity(request);
	try {
		if (!Value.Check(requestSchema, request)) throw new Error('Invalid preparation request');
		const store = approvalStore(agentDir, id);
		store.active();
		const { criteria, digest: sourceDigest } = indexStories(request.documents, request.selection);
		const pending = criteria.filter(c => c.kind !== 'automatic');
		const units: ProofUnit[] = [], fixtures: Ready['fixtures'] = [];
		const receipts: string[] = [], missing: string[] = [];
		const last = new Map<string, string>();
		const targets: ProofTargets = new Map();
		for (const [index, criterion] of criteria.entries()) {
			if (criterion.kind !== 'automatic') continue;
			const templates = matchTemplate(criterion);
			const record = templates.length ? undefined : store.read(`decision-${index}`);
			if (!templates.length && record === undefined) {
				missing.push(criterion.id);
				continue;
			}
			const proofs = templates.length ? templates : [approved({ id, request, criterion, catalogDigest }, record, now)];
			checkTargets(criterion, targets, proofs);
			if (record !== undefined) receipts.push(digest(record));
			let after = criterion.after.flatMap(key => last.get(key) ?? []);
			for (const [part, proof] of proofs.entries()) {
				const unit = `${criterion.id}-${part}`;
				const checkId = `check-${unit}`;
				const fixture = `${checkId}.py`;
				fixtures.push({ name: fixture, content: proof.fixture });
				units.push({ id: unit, storyId: criterion.storyId, criterionId: criterion.id, after, paths: proof.paths,
					kind: proof.kind, checkId, check: { fixture, digest: fixtureDigest(proof.fixture), expectedExit: proof.expectedExit, assertions: proof.assertions } });
				last.set(criterion.id, unit);
				after = [unit];
			}
		}
		const seal = store.read('seal');
		if (missing.length) {
			if (seal !== undefined) throw new Error('Frozen check missing; fresh preparation required');
			if (persist) store.save('request', request);
			const next = persist ? `Use /graph approval ${id}` : 'Preview is read-only. Run init with the same request before approval.';
			return { status: 'needs_approval', id, reason: `Novel checks required: ${missing.join(', ')}. ${next}` };
		}
		if (!units.length) return { status: 'blocked', id, reason: `Only pending manual/live criteria: ${pending.map(c => c.id).join(', ')}` };
		const authority = { sourceDigest, units, windows: request.windows, recovery: request.recovery };
		const binding = digest({ id, authority, receipts });
		if (seal !== undefined && seal !== binding) throw new Error('Sealed authority mismatch');
		if (persist) {
			store.save('request', request);
			store.save('seal', binding);
		}
		store.active();
		return { status: 'ready', id, authority, fixtures, criteria, pending, receipts: [binding, ...receipts], catalogDigest };
	} catch (error) {
		const reason = error instanceof Error ? error.message : 'Preparation failed';
		return { status: reason.startsWith('[needs_clarification]') ? 'needs_clarification' : 'blocked', id, reason };
	}
}

export function preview(request: PreparationRequest, agentDir: string, now: number) {
	return resolve(request, agentDir, now, false);
}

export function prepare(request: PreparationRequest, agentDir: string, now: number) {
	return resolve(request, agentDir, now, true);
}

export function requireValid(id: string, receipts: string[], agentDir: string, now: number): void {
	const current = preview(load(id, agentDir), agentDir, now);
	if (current.status !== 'ready') throw new Error(current.reason);
	const store = approvalStore(agentDir, id);
	if (current.receipts[0] !== store.read('seal') || digest(receipts) !== digest(current.receipts)) throw new Error('Approval seal or receipts mismatch');
	store.active();
}

type LocalContext = Pick<ExtensionContext, 'mode' | 'hasUI'> & { ui: ReviewUI };

export async function reviewWithUI(args: string, ctx: LocalContext, agentDir: string, clock: () => number) {
	if (ctx.mode !== 'tui' || !ctx.hasUI) throw new Error('Approval requires a local interactive terminal');
	const { ui } = ctx;
	const [id, action, extra] = args.trim().split(/\s+/);
	if (extra || (action && action !== 'revoke')) throw new Error('Usage: /graph approval <id> [revoke]');
	const store = approvalStore(agentDir, id);
	const request = load(id, agentDir);
	if (action === 'revoke') {
		if (await ui.confirm('Revoke all checks for this preparation?', id)) store.save('revoked', true);
		return;
	}
	store.active();
	if (store.read('seal') !== undefined) throw new Error('Already sealed; new checks require a fresh preparation');
	const { criteria } = indexStories(request.documents, request.selection);
	for (const [index, criterion] of criteria.entries()) {
		if (criterion.kind !== 'automatic' || matchTemplate(criterion).length || store.read(`decision-${index}`) !== undefined) continue;
		const decision = await reviewCheck({ id, request, criterion, catalogDigest }, ui, clock);
		if (!decision) continue;
		store.active();
		if (store.read('seal') !== undefined) throw new Error('Already sealed');
		store.save(`decision-${index}`, decision);
	}
}

export async function reviewPreparation(args: string, ctx: ExtensionContext): Promise<void> {
	await reviewWithUI(args, ctx, resolveAgentDir(), Date.now);
}
