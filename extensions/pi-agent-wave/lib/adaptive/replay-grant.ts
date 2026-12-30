import { createHash } from 'node:crypto';
import { implementationAttemptMs, implementationStepMs } from './build-policy-resolver.ts';
import { lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { GraphStore } from '../../store.ts';
import type { EventRow, OperationRow } from '../../types.ts';
import { selectAcpAgent } from '../acpx-select.ts';
import { acpxAttemptKey } from '../acpx-types.ts';
import { readPublishedRecord } from '../failure-diagnostic.ts';
import { assertRunDirectory } from '../run-directory.ts';
import { runtimeDigest, type RuntimeAttempt } from '../runtime-results.ts';

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const closure = ['tabAbsent', 'paneAbsent', 'agentAbsent', 'queueOwnerAbsent', 'acpxSessionFilesAbsent',
	'providerLinksAbsent', 'reportRepairChildAbsent', 'attemptDirectoryAbsent', 'ownedProcessesAbsent', 'sessionClosed'];

function requireProof(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error(`[adaptive_replay] ${reason}`);
}

function object(bytes: string | Buffer): Record<string, unknown> {
	const value: unknown = JSON.parse(bytes.toString());
	requireProof(isObject(value), 'invalid record');
	return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function privateDirectory(path: string) {
	const info = lstatSync(path);
	requireProof(info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077), 'unsafe archive directory');
	return path;
}

// The headless launcher publishes its resource *before* spawning a worker. A caller's error
// string, even a verbatim preflight diagnostic, is never proof that no resource was registered.
export function verifyUnlaunched(dbPath: string, dir: string, run: string, operation: string) {
	const path = privateDirectory(assertRunDirectory(dbPath, dir));
	const state = object(readPublishedRecord(join(path, 'state.json'), 65536));
	requireProof(state.transport === 'headless' && state.run_label === `${run}-${operation}` && isDeepStrictEqual(state.resources, []),
		'launch uncertain; reconcile the worker before retrying');
}

// Collapse only claim/edge pairs with an authenticated preflight refusal. Do not forgive
// missing events, caller-supplied launch failures, or another registered attempt.
function launches(store: GraphStore, op: OperationRow) {
	const events = store.events(op.run_id, 10_000).filter(e => e.operation_id === op.id);
	const attempts: EventRow[] = [];
	let model = 0, transient = 0;
	for (const event of events) {
		if (event.type === 'dispatch_claimed') {
			const claim = object(event.payload_json);
			requireProof(claim.modelAttempt === model && claim.transientAttempt === transient && isDeepStrictEqual(claim.services, []), 'unexpected launch identity');
			attempts.push(event);
		} else if (event.type === 'retry' || event.type === 'model_fallback') {
			const edge = object(event.payload_json);
			if (edge.previousAttemptKey === null) {
				const claim = attempts.pop();
				requireProof(claim?.type === 'dispatch_claimed' && edge.preflightClaim === claim.id, 'launch not proved absent');
			} else attempts.push(event);
			if (event.type === 'retry') transient++;
			else { model++; transient = 0; }
			requireProof(edge.modelAttempt === model && edge.retryAttempt === transient, 'stale retry identity');
		} else if (event.type === 'runtime_attempt_settled' || event.type === 'resume') attempts.push(event);
	}
	requireProof(model === op.model_attempt && transient === op.transient_attempts, 'incomplete launch history');
	return attempts;
}

// Follow only records committed by the pinned head. A reserved call or an orphan
// receipt is not a prefix. The VM verifier independently checks semantics and bytes.
function hasVerifiedPrefix(directory: string, head: string) {
	let cursor = head, binding: string | undefined;
	let verified = false;
	for (let depth = 0; depth < 1024; depth++) {
		const bytes = readPublishedRecord(join(directory, cursor), 65536);
		if (digest(bytes) !== cursor) return false;
		const item = object(bytes);
		if (typeof item.binding !== 'string' || !hex.test(item.binding) || typeof item.previous !== 'string' ||
			!hex.test(item.previous) || !isObject(item.record)) return false;
		binding ??= item.binding;
		if (binding !== item.binding) return false;
		const event = item.record;
		if (event.kind === 'verified') {
			if (typeof event.step !== 'string' || !event.step || !isObject(event.checks) || !Object.keys(event.checks).length) return false;
			verified = true;
		}
		cursor = item.previous;
		if (cursor === binding) return verified;
	}
	return false;
}

function proof(store: GraphStore, op: OperationRow, prior: RuntimeAttempt, capturing: boolean) {
	const { attemptKey, outcome, startedAt, finishedAt } = prior;
	requireProof(prior.runId === op.run_id && prior.operationId === op.id && !prior.candidate && !prior.candidateId && !prior.decision &&
		(outcome?.kind === 'failed' || outcome?.kind === 'interrupted') && finishedAt, 'ineligible settlement');
	const claims = launches(store, op).filter(event => event.type === 'dispatch_claimed');
	const claim = claims[0];
	requireProof(claim && claims.length === 1 && Date.parse(claim.ts) <= Date.parse(startedAt) && Date.parse(startedAt) <= Date.parse(finishedAt), 'ambiguous launch time');
	const {modelAttempt, transientAttempt} = object(claim.payload_json);
	requireProof(typeof modelAttempt === 'number' && typeof transientAttempt === 'number', 'missing launch counters');
	const elapsedMs = Date.parse(finishedAt) - Date.parse(claim.ts);
	requireProof(elapsedMs > 0 && elapsedMs <= implementationAttemptMs, 'missing or exhausted time debit');
	const agent = store.agents(op.run_id).find(row => row.id === prior.agentId && row.acpx_attempt_key === attemptKey);
	requireProof(agent?.transport === 'headless' && agent.acpx_cancel_script && agent.acp_agent && agent.selected_model &&
		!lstatSync(dirname(agent.acpx_cancel_script), { throwIfNoEntry: false }), 'worker not fenced');
	const provider = selectAcpAgent(agent.selected_model);
	requireProof(provider === agent.acp_agent && attemptKey === acpxAttemptKey({ runId: op.run_id, operationId: op.id, role: 'implementer', modelAttempt,
		transientAttempt, selectedModel: agent.selected_model, agent: provider }), 'not an initial implementation');
	requireProof(/^[a-zA-Z0-9_-]+$/.test(op.run_id), 'invalid run');
	const evidence = privateDirectory(join(dirname(resolve(store.dbPath)), 'evidence'));
	const retained = privateDirectory(join(evidence, op.run_id));
	// Ordinary collection settles before copying the two records. Crash recovery copies them first.
	const source = capturing && agent.run_directory ? privateDirectory(assertRunDirectory(store.dbPath, agent.run_directory)) : retained;
	const slug = agent.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'worker';
	const bytes = readPublishedRecord(join(source, `runtime-settlement-${slug}.json`));
	const settlement = object(bytes);
	const cleanup = readPublishedRecord(join(source, `cleanup-${slug}.json`));
	const audit = object(cleanup);
	requireProof(settlement.attemptKey === attemptKey && settlement.resultContract === 'runtime-v1' && settlement.candidate == null &&
		isDeepStrictEqual(settlement.outcome, outcome) && isDeepStrictEqual(settlement.observation ?? null, prior.observation) &&
		audit.schemaVersion === 1 && audit.agent === agent.name && audit.attemptKey === attemptKey && audit.settlementSha256 === digest(bytes) &&
		audit.sessionClosureEvidence === 'close-proved' && closure.every(key => audit[key] === true), 'incomplete settlement or cleanup');

	const attempt = digest(attemptKey);
	const directory = privateDirectory(join(retained, `adaptive-${attempt}`));
	const vm = readPublishedRecord(join(directory, 'vm.json'), 25 * 1024 * 1024);
	const spec = object(vm);
	const adaptive = spec.adaptive;
	requireProof(spec.attempt === attemptKey && spec.model === agent.selected_model && spec.graphNode === 'implement' &&
		spec.readOnly === false && isObject(spec.workflow) && spec.workflow.graph === 'build' && !spec.network && !spec.interactive &&
		!spec.operation && !spec.workspaceTools && !spec.evidenceOnly && isDeepStrictEqual(spec.owned, JSON.parse(op.owned_paths_json)) &&
		isObject(adaptive) && adaptive.run === op.run_id && adaptive.operation === op.id, 'foreign archive');
	requireProof(elapsedMs <= 3_300_000 || isObject(adaptive.plan) && adaptive.plan.stepWallMs === implementationStepMs,
		'missing or exhausted time debit');
	const auto = adaptive.automatic;
	requireProof(isObject(auto) && auto.version === 2 && auto.recovery === true && auto.slice === op.slice_id &&
		typeof auto.binding === 'string' && hex.test(auto.binding) && !('replay' in auto) && !('repair' in auto), 'invalid replay source');
	const ledger = privateDirectory(join(privateDirectory(join(directory, 'adaptive')), 'ledger'));
	const encoded = readPublishedRecord(join(ledger, 'head'), 66).toString();
	const head: unknown = JSON.parse(encoded);
	requireProof(typeof head === 'string' && hex.test(head) && encoded === JSON.stringify(head) &&
		hasVerifiedPrefix(ledger, head), 'missing or invalid verified prefix');
	// Python verifies the entire chain, reconstructs all non-time debits and reruns the checks before reuse.
	const grant = { directory, attempt, head, elapsedMs };
	return { grant, pin: runtimeDigest({ grant, cleanup: digest(cleanup), vm: digest(vm) }) };
}

/** Store only on the first runtime_attempt_settled event. Missing evidence must not prevent settlement. */
export function captureReplayPin(store: GraphStore, attemptKey: string): string | undefined {
	try {
		const prior = store.runtimeAttempt(attemptKey);
		const op = store.getOperation(prior.operationId);
		if (op.node !== 'implement' || prior.supersededAt) return;
		return proof(store, op, prior, true).pin;
	} catch { return undefined; }
}

export function replayGrant(store: GraphStore, operation: OperationRow, allowed: boolean) {
	return resolveGrant(store, operation, allowed, false);
}

/** Inside the retry transaction only. Admission cannot issue a grant or waive dispatch backoff. */
export function requireReplacement(store: GraphStore, operation: OperationRow) {
	const plan = store.automaticOperation(operation);
	if (plan) resolveGrant(store, operation, plan.sealed.authority.recovery, true);
}

function resolveGrant(store: GraphStore, operation: OperationRow, allowed: boolean, admission: boolean) {
	const op = store.getOperation(operation.id);
	const state = store.getState(op.run_id);
	requireProof(Object.entries(op).every(([key, value]) => Reflect.get(operation, key) === value) && op.node === 'implement' &&
		op.status === 'pending' && op.slice_id && !op.command_json && !op.read_only && state.status === 'active' && state.graph === 'build' &&
		state.currentNode === op.node && state.round === op.round && state.fixIteration === op.fix_iteration, 'stale operation');
	const prior = store.priorAutomaticAttempt(op.id);
	const events = launches(store, op);
	const dispatchInfo = store.dispatchInfo(op);
	requireProof((admission || !dispatchInfo.waiting) && !dispatchInfo.claimed, 'retry waiting or already claimed');
	if (!prior && !events.length) return undefined;
	const run = store.getRun(op.run_id);
	requireProof(allowed === true && prior?.supersededAt && run.supervisor_session_id && run.dispatch_workspace_root && !run.workspace_root &&
		!store.review(op.run_id) && op.round === 1 && op.fix_iteration === 0, 'replacement not authorized');
	const claims = events.filter(event => event.type === 'dispatch_claimed');
	const settlements = events.filter(event => event.type === 'runtime_attempt_settled');
	const edges = events.filter(event => ['retry', 'model_fallback', 'resume'].includes(event.type));
	const claim = claims[0], settled = settlements[0], edge = edges[0];
	requireProof(claims.length === 1 && settlements.length === 1 && edges.length === 1 && claim && settled && edge &&
		claim.id < settled.id && settled.id < edge.id && edge.type !== 'resume' &&
		object(edge.payload_json).previousAttemptKey === prior.attemptKey, 'ambiguous retry edge');
	const dispatch = object(claim.payload_json);
	const fence = object(settled.payload_json);
	requireProof(dispatch.allowReplacement === true &&
		isDeepStrictEqual(dispatch.services, []) && fence.attemptKey === prior.attemptKey && typeof fence.replayPin === 'string', 'no settlement pin');
	try {
		const { grant, pin } = proof(store, op, prior, false);
		requireProof(pin === fence.replayPin, 'changed archive');
		return grant;
	} catch { throw new Error('[adaptive_replay] retained evidence missing, changed or unsafe'); }
}
