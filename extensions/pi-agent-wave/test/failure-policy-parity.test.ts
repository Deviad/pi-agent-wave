import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mixedProposal } from './support/proposal-display.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { decisionBrief } from '../index.ts';
import { selectAcpAgent } from '../lib/acpx-select.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { sweepAutoCollection } from '../lib/auto-collect.ts';
import type { RuntimeOutcome } from '../lib/runtime-results.ts';
import type { SupervisorMessage } from '../lib/supervisor-messages.ts';
import { GraphStore } from '../store.ts';

const model = 'nosuchproviderxyz/dead-route';
const owner = 'offline-supervisor';
const rejection = 'verification.guest-rejected';
const guest = { kind: 'execute', phase: 'wait', reason: 'wait.timeout', exception: 'TimeoutExpired',
	elapsedMs: 20001, timeoutMs: 20000, programBytes: 32, entriesVisited: null, observedBytes: null, limitBytes: null };
const failed = (error: string): RuntimeOutcome => ({ kind: 'failed', exitCode: 1, error });
const controls = [
	['proposal', failed('VM provider invalid proposal (blocks)'), 'proposal.invalid', 'provider-proposal-invalid', true],
	['failed', failed('guest supervisor rejected execution'), rejection, 'unclassified', false],
	['interrupted', { kind: 'interrupted', reason: 'connection reset by provider' }, rejection, 'connection-reset', true],
	['provider', failed('HTTP 429'), 'provider.stream', 'http-429', true],
	['ownership', failed('[owned_path_escape] HTTP 429'), undefined, 'unclassified', false],
	['timeout', failed('worker timeout'), 'verification.timeout', 'timeout', true],
	['accepted', { kind: 'exited', exitCode: 0 }, rejection, null, false],
] as const;

function register(store: GraphStore, root: string) {
	const { runId } = store.initRun('T9', 'build', 'Plan a change', {
		input: { kind: 'model', model, reason: 'offline' },
		routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact', chain: [model], thinking: 'high',
			session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })),
	}, undefined, { supervisorSessionId: owner });
	const { operations, policy } = store.next(runId);
	const { id: operationId, task } = operations[0];
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: 'thinker', modelAttempt: 0,
		transientAttempt: 0, selectedModel: model, agent: selectAcpAgent(model) });
	const { sessionName, attemptKey } = identity;
	const dir = join(root, 'run', 'acpx', sessionName);
	mkdirSync(dir, { recursive: true });
	store.claimDispatch(runId, operationId, 0, 0, []);
	const agentId = store.registerAgent({ runId, name: 'dg-thinker', node: 'thinker_plan', role: 'thinker', transport: 'headless',
		policyDigest: policy.digest, selectedModel: model, modelAttempt: 0, currentTask: task, acpAgent: identity.agent,
		acpxRecordId: sessionName, acpxSessionId: sessionName, acpxState: 'alive', acpxAttemptKey: attemptKey,
		agentFsSessionId: sessionName, agentFsDbPath: join(dir, 'delta.db'), acpxCancelScript: join(dir, 'cancel-acpx.sh') });
	store.beginRuntimeAttempt({ identity, agentId, sessionId: sessionName, requestId: null, policyDigest: policy.digest });
	writeFileSync(join(dir, 'worker-result.json'), '{"ok":true}', { mode: 0o600 });
	return { runId, operationId, attemptKey, sessionName };
}

async function replay(outcome: RuntimeOutcome, vmFailure: string | undefined, detailed: boolean) {
	const root = mkdtempSync(join(tmpdir(), 'wave-t9-'));
	let now = Date.parse('2026-08-17T12:00:00Z');
	const store = new GraphStore({ dbPath: join(root, 'graph.db'), now: () => new Date(now), random: () => 0.5 });
	try {
		const { runId, operationId, attemptKey, sessionName } = register(store, root);
		// Even a matching stray failure file must not displace a successful capture.
		store.retainRunEvidence(runId, `failure-${operationId}.json`, JSON.stringify({ runId, operationId, attemptKey, vmFailure,
			proposalDiagnostic: detailed ? mixedProposal(attemptKey) : undefined,
			vmDiagnostic: detailed ? { version: 1, guest: vmFailure === rejection ? guest : null, secondary: 'journal.ambiguous-launch' } : undefined }));
		const budgets: number[] = [];
		const messages: SupervisorMessage[] = [];
		await sweepAutoCollection({ store, runIds: () => store.runsForSupervisor(owner), now: () => now, processes: () => [],
			brief: (run, op, attempt) => decisionBrief(store, run, op, attempt),
			deliver: (message, confirm) => { messages.push(message); confirm(); return 'started'; },
			collect: async (target, limits) => {
				budgets.push(limits.timeoutMs);
				store.settleRuntimeAttempt({ attemptKey: target.attemptKey, outcome, ...(outcome.kind === 'exited' ? {
					candidate: { kind: 'research', answer: store.retainRuntimeContent(Buffer.from('Plan: one slice')), sources: [] },
					observation: { sessionId: sessionName, requestId: null, sessionOrigin: 'created', captureStatus: 'complete', manifest: null },
				} : {}) });
				return { settled: true };
			},
		});
		assert.equal(budgets.length, 1);
		assert.equal(messages.length, 1);
		const { content, details } = messages[0];
		assert.doesNotMatch(content, /secondary:|ambiguous launch|guest child|detail unavailable/);
		const settled = store.runtimeAttempt(attemptKey);
		assert.deepEqual(settled.outcome, outcome);
		assert.equal(settled.decision, null);
		const input = { runId, operationId };
		let retry = null;
		if (outcome.kind === 'exited') {
			assert.match(content, /Plan: one slice/);
			assert.throws(() => store.retryRuntimeAttempt(input), /must be decided/);
			store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'plan checked',
				payload: { slices: [{ id: 'one', name: 'one', task: 'edit one', ownedPaths: ['one.ts'] }] } });
		} else {
			const { displayContent } = details;
			assert.ok(displayContent);
			assert.equal(displayContent.includes('Call 3: text + toolCall'), detailed);
			assert.equal(displayContent.includes('secondary: recovery refused an ambiguous launch'), detailed);
			if (vmFailure === rejection) assert.match(displayContent, detailed ? /guest child exceeded its execution deadline/ : /detail unavailable/);
			assert.match(displayContent, /recovery: Inspect the retained failure/);
			assert.match(content, /recovery: Inspect the retained failure/);
			assert.throws(() => store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'no candidate' }), /candidate/);
			retry = store.retryRuntimeAttempt(input).retry;
			if (retry) {
				const { modelAttempt, attempt } = retry;
				const claim = () => store.claimDispatch(runId, operationId, modelAttempt, attempt, []);
				now = Date.parse(retry.notBefore) - 1;
				assert.throws(claim, /deadline not reached/);
				now++;
				claim();
				assert.throws(claim, /already claimed/);
			}
		}
		const { runId: _, ...state } = store.getState(runId);
		const op = store.getOperation(operationId);
		const attempt = store.runtimeAttempt(attemptKey);
		// Count durable launch claims at the dispatch boundary, never start a worker.
		const launches = store.events(runId).filter(event => event.type === 'dispatch_claimed').length;
		return { state, status: op.status, classification: op.classifier_reason, retry, deadline: op.retry_not_before, budgets,
			model: op.selected_model, modelAttempt: op.model_attempt, transient: op.transient_attempts, routes: store.policy(runId).routes,
			launches, acceptance: attempt.acceptance, decision: attempt.decision, candidate: attempt.candidate,
			recovery: (details.displayContent ?? content).split('\n').find(line => line.startsWith('recovery:')) };
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
}

for (const [name, outcome, category, classification, eligible] of controls) {
	test(`T9 ${name}: VM detail changes no policy or result`, async () => {
		const baseline = await replay(outcome, category, false);
		assert.equal(baseline.classification, classification);
		assert.equal(Boolean(baseline.retry), eligible);
		assert.equal(baseline.launches, eligible ? 2 : 1);
		assert.equal(baseline.model, model);
		if (name === 'accepted') {
			assert.equal(baseline.acceptance, 'accepted');
			assert.equal(baseline.state.currentNode, 'implement');
			assert.ok(baseline.candidate);
		}
		assert.deepEqual(await replay(outcome, category, true), baseline);
	});
}
