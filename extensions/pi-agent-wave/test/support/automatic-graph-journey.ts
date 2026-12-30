import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { BUILD_GRAPH } from '../../graph-core.ts';
import { fixtureAnswer } from './review-report.ts';
import { GraphStore } from '../../store.ts';
import type { ResolvedPolicy } from '../../types.ts';
import { admit } from '../../lib/workflow-window.ts';
import { createHeadlessAcpxAttemptIdentity } from '../../lib/acpx-types.ts';
import { automaticEnvelope } from '../../lib/adaptive/automatic-dispatch.ts';
import { automaticView } from '../../lib/adaptive/automatic-view.ts';
import { repairAssignment, repairPage } from '../../lib/adaptive/repair-plan.ts';
import { replayGrant } from '../../lib/adaptive/replay-grant.ts';
import { RuntimeContentStore } from '../../lib/runtime-content.ts';
import { RuntimeIntegration } from '../../lib/runtime-integration.ts';
import { runtimeDigest } from '../../lib/runtime-results.ts';
import { stageVmDelta, validateVmAppliedBase } from '../../lib/runtime-staging.ts';

const model = 'openai-codex/gpt-5.6-sol';
const policy: ResolvedPolicy = { input: { kind: 'model', model, reason: 'offline' }, routes: BUILD_GRAPH.nodes.map(({ role }) => ({
	role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })) };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Fixture = {
	name: string; source: { 'tasks.md': string }; target: string; findings: string;
	initial: Record<string, string>; solution: Record<string, string>; fixtures: { name: string; content: string }[];
};

// The broker test has no ACPX process. Simulate its settlement and closure records only.
function interrupted(root: string, runId: string, attemptKey: string) {
	const outcome = { kind: 'interrupted' as const, reason: 'connection reset by provider' };
	const record = JSON.stringify({ resultContract: 'runtime-v1', attemptKey, outcome });
	const retained = join(root, 'evidence', runId);
	writeFileSync(join(retained, 'runtime-settlement-worker.json'), record, { mode: 0o600 });
	writeFileSync(join(retained, 'cleanup-worker.json'), JSON.stringify({ schemaVersion: 1, agent: 'worker', attemptKey,
		settlementSha256: hash(record), sessionClosureEvidence: 'close-proved', tabAbsent: true, paneAbsent: true,
		agentAbsent: true, queueOwnerAbsent: true, acpxSessionFilesAbsent: true, providerLinksAbsent: true,
		reportRepairChildAbsent: true, attemptDirectoryAbsent: true, ownedProcessesAbsent: true, sessionClosed: true }), { mode: 0o600 });
	return outcome;
}

// Fast graph tests only: stand in for the stopped archive, not Python replay verification.
function simulateArchive(root: string, run: string, attempt: string, owned: string[], adaptive: unknown) {
	const dir = join(root, 'evidence', run, `adaptive-${hash(attempt)}`);
	const ledger = join(dir, 'adaptive', 'ledger');
	mkdirSync(ledger, { recursive: true, mode: 0o700 });
	const binding = hash('synthetic ledger');
	const record = JSON.stringify({ binding, previous: binding, record: { kind: 'verified', step: 'first', checks: { status: {} } } });
	writeFileSync(join(ledger, hash(record)), record, { mode: 0o600 });
	writeFileSync(join(ledger, 'head'), JSON.stringify(hash(record)), { mode: 0o600 });
	writeFileSync(join(dir, 'vm.json'), JSON.stringify({ attempt, model, graphNode: 'implement', readOnly: false,
		workflow: { graph: 'build' }, owned, adaptive }), { mode: 0o600 });
}

export async function runGraphJourney(fixture: Fixture, mode: 'auto' | 'off', simulate: boolean) {
	const root = process.cwd();
	const repo = join(root, 'repo');
	const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
	mkdirSync(repo);
	git('init', '-q');
	writeFileSync(join(repo, 'tasks.md'), fixture.source['tasks.md']);
	git('add', 'tasks.md');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	const pinnedHead = git('rev-parse', 'HEAD');
	let offset = 0;
	if (simulate) process.env.PI_WAVE_VM_IMAGES = join(root, 'images');
	const store = new GraphStore({ dbPath: join(root, 'graph.db'), random: () => 0, now: () => new Date(Date.now() + offset) });
	const journal = new RuntimeIntegration(store.dbPath);
	const lines = simulate ? undefined : createInterface({ input: process.stdin });
	const replies = lines?.[Symbol.asyncIterator]();
	const send = (data: unknown) => process.stdout.write(`${JSON.stringify(data)}\n`);
	try {
		const automatic = mode === 'auto';
		const { runId } = store.initRun(fixture.name, 'build', 'Implement tasks.md', policy, undefined, {
			dispatchWorkspaceRoot: repo, supervisorSessionId: 'owner', adaptiveBuild: automatic ? undefined : { version: 2, mode: 'off' }, implementationSpec: false,
		});
		assert.equal(store.automaticView(runId)?.mode, automatic ? 'auto' : 'ordinary');
		const tree = store.buildWorkspace(runId)!;
		const inputs = store.runInputs(runId);
		const inputBudget = admit(store.autonomousWorkflow(runId)!.windows, model, {});
		assert.deepEqual(inputs.map(({ name, sha256 }) => ({ name, sha256 })), automatic
			? fixture.fixtures.map(({ name, content }) => ({ name, sha256: hash(content) })) : []);
		const gates: string[] = [];
		function next(node: string) {
			const [op] = store.next(runId).operations;
			assert.ok(op && op.node === node, `expected ${node}, got ${op?.node}`);
			assert.equal(store.dispatchInfo(op).waiting, false);
			return op;
		}
		function begin(op: ReturnType<typeof next>, register = false) {
			const role = BUILD_GRAPH.nodes.find(n => n.name === op.node)!.role;
			const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role, modelAttempt: op.model_attempt,
				transientAttempt: op.transient_attempts, selectedModel: model, agent: 'codex' });
			const { attemptKey, sessionName: sessionId } = identity;
			const policyDigest = store.policy(runId).digest;
			if (register) store.claimDispatch(runId, op.id, 0, 0, [], true);
			const agentId = register ? store.registerAgent({ runId, name: 'worker', node: op.node, role, transport: 'headless',
				policyDigest, selectedModel: model, modelAttempt: 0, currentTask: op.task, acpAgent: identity.agent,
				acpxRecordId: sessionId, acpxSessionId: sessionId, acpxState: 'alive', acpxAttemptKey: attemptKey,
				agentFsSessionId: sessionId, agentFsDbPath: join(root, 'delta.db'), acpxCancelScript: join(root, 'closed', 'cancel.sh') }) : undefined;
			store.beginRuntimeAttempt({ identity, agentId, sessionId, requestId: null, policyDigest });
			return { attemptKey, outcome: { kind: 'exited' as const, exitCode: 0 },
				observation: { sessionId, requestId: '1', sessionOrigin: 'created' as const, captureStatus: 'complete' as const, manifest: null } };
		}
		function report(node: string, text: string) {
			const attempt = begin(next(node));
			const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attempt.attemptKey, text)));
			store.settleRuntimeAttempt({ ...attempt, candidate: { kind: 'research', answer, sources: [] } });
			return attempt.attemptKey;
		}
		const large = automatic && fixture.target === 'settings.json';
		const findings = (large ? 'Context. '.repeat(3000) : '') + fixture.findings;
		async function gate(node: string, verdict: string) {
			if (simulate && node === 'review') {
				const { inspectReview } = await import('./review-dispatch-probe.mjs');
				const inspect = async () => {
					const op = next(node);
					const { attemptKey } = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: 'reviewer', modelAttempt: op.model_attempt,
						transientAttempt: op.transient_attempts, selectedModel: model, agent: 'codex' });
					await inspectReview(store, repo, runId, op, attemptKey);
				};
				await inspect();
				if (verdict === 'FAIL') {
					const op = next(node);
					const { attemptKey } = begin(op);
					store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'interrupted', reason: 'connection reset by provider' } });
					store.retryRuntimeAttempt({ runId, operationId: op.id });
					await inspect();
				}
			}
			const attemptKey = report(node, `${verdict === 'FAIL' ? findings : 'fixture'}\nVERDICT: ${verdict}`);
			store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'scripted gate', verdict });
			gates.push(`${node} ${verdict}`);
		}
		const slices = [{ id: fixture.name, name: fixture.name, task: fixture.source['tasks.md'], ownedPaths: Object.keys(fixture.solution) }];
		const planner = report('thinker_plan', JSON.stringify(automatic ? store.automaticProposal(runId) : { slices }));
		const payload = automatic ? { digest: store.previewAutomaticPlan(planner)!.digest } : { slices };
		store.decideRuntimeCandidate({ attemptKey: planner, decision: 'accepted', reason: 'one dependent proof', payload });

		for (const stage of ['interrupt', 'retry', 'repair']) {
			const op = next('implement');
			const repair = stage === 'repair';
			const files = journal.acceptedVmFiles(runId, tree);
			validateVmAppliedBase(files);
			const source = { ...fixture.source, ...Object.fromEntries(files.map(file => [file.path, file.text])) };
			assert.deepEqual(source, repair ? { ...fixture.source, ...fixture.initial } : fixture.source);
			assert.ok(!existsSync(join(repo, fixture.target)));
			const plan = automatic && store.automaticOperation(op);
			if (plan) assert.equal(plan.sealed.revision, pinnedHead);
			if (plan && repair) {
				assert.ok(op.task.length <= 8192, 'oversized findings must be paged');
				assert.match(op.task, /read_files.*@wave\/report-repair/);
				assert.equal(JSON.parse(plan.findings!.split('\n')[0]!)[7][0][4], findings);
				assert.equal(op.task, repairAssignment(plan.plan.slice, plan.findings));
			}
			const envelope = plan ? automaticEnvelope({ identity: runtimeDigest([plan.digest, plan.sealed]),
				baseDigest: runtimeDigest({ pinnedHead, files }), authority: plan.sealed.authority, accepted: plan.plan, findings: plan.findings,
				policy: store.adaptiveForDispatch(runId, op)!, assignment: op.task, inputs, model, repair: op.fix_iteration > 0 || op.round > 1,
				replay: replayGrant(store, op, plan.sealed.authority.recovery) }) : undefined;
			assert.equal(Boolean(envelope), automatic);
			assert.equal(Boolean(envelope?.automatic.replay), automatic && stage === 'retry');
			assert.equal(Boolean(envelope?.automatic.repair), automatic && repair);
			if (envelope && repair) {
				const step = envelope.plan.steps[0]!.id;
				const display = automaticView(store.automaticView(runId, op.id), {
					sequence: 1, at: 1, calls: 1, phase: 'provider', snapshot: 'inline', reads: 0, repeats: 0, correction: false, reason: null,
					adaptive: { step, event: 'step_verified', verified: 1, verifiedAt: 1, queued: null, callsLeft: 1, timeLeft: 1 },
				});
				assert.ok(display?.includes(`step ${step} · verified 1 · remaining 0`), display);
			}
			const ownedPaths: string[] = JSON.parse(op.owned_paths_json);
			const attempt = begin(op, automatic && stage === 'interrupt');
			const { attemptKey } = attempt;
			const input = { baseDir: tree, baseRevision: pinnedHead, attemptKey, ownedPaths, vmAppliedBase: files };
			let delta: unknown;
			if (replies) {
				const report = plan && repair && plan.findings ? repairPage(plan.plan.slice, plan.findings) : undefined;
				send({ stage, source, model, inputBudget, task: op.task, revision: pinnedHead, run: runId, operation: op.id, attemptKey, ownedPaths, envelope, report });
				const reply = await replies.next();
				assert.ok(!reply.done, `missing ${stage} response`);
				delta = JSON.parse(reply.value);
			} else if (stage === 'interrupt') {
				if (automatic) simulateArchive(root, runId, attemptKey, ownedPaths, { ...envelope, run: runId, operation: op.id });
			} else {
				delta = { attemptKey, baseRevision: pinnedHead, ownedPaths, edits: repair ? { [fixture.target]: fixture.solution[fixture.target] } : fixture.initial };
			}
			if (stage === 'interrupt') {
				if (simulate) offset += 1;
				const outcome = automatic ? interrupted(root, runId, attemptKey) : { kind: 'interrupted' as const, reason: 'connection reset by provider' };
				store.settleRuntimeAttempt({ attemptKey, outcome });
				if (automatic && simulate) {
					const before = store.getOperation(op.id);
					process.env.PI_WAVE_ADAPTIVE_RECOVERY = '0';
					assert.throws(() => store.retryRuntimeAttempt({runId, operationId:op.id}), /permission withdrawn/);
					assert.deepEqual(store.getOperation(op.id), before);
					assert.ok(!store.runtimeAttempt(attemptKey).supersededAt);
					process.env.PI_WAVE_ADAPTIVE_RECOVERY = '1';
				}
				const { retry } = store.retryRuntimeAttempt({ runId, operationId: op.id });
				assert.ok(retry);
				offset += retry.delayMs;
				continue;
			}
			const staged = stageVmDelta(input, delta, new RuntimeContentStore(store.dbPath));
			store.settleRuntimeAttempt({ ...attempt, observation: { ...attempt.observation, manifest: staged.manifest },
				candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision: pinnedHead } });
			store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
			store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'verified delta' });
			if (simulate && automatic && !repair && process.env.TEST_NOVEL_REPAIR === '1') {
				const review = report('review', 'Add a new regression test for malformed input\nVERDICT: FAIL');
				assert.throws(() => store.decideRuntimeCandidate({ attemptKey: review, decision: 'accepted',
					verdict: 'FAIL', reason: 'novel check required' }), /needs_approval/);
				assert.equal(store.getState(runId).currentNode, 'review');
				send({ blocked: 'needs_approval' });
				return;
			}
			if (simulate && plan && repair && process.env.TEST_SECOND_REPAIR === '1') {
				const second = `Recheck ${fixture.target}\nVERDICT: FAIL`;
				const review = report('review', second);
				store.decideRuntimeCandidate({ attemptKey: review, decision: 'accepted', verdict: 'FAIL', reason: 'second repair' });
				const later = next('implement');
				assert.equal(JSON.parse(store.automaticOperation(later)!.findings!.split('\n')[0]!)[7][0][4], second.split('\n')[0]);
				assert.equal(store.automaticOperation(op)?.findings, plan.findings);
				assert.deepEqual(store.automaticView(runId, op.id)?.steps, envelope!.plan.steps.map(step => step.id));
				send({ repairs: later.fix_iteration });
				return;
			}
			await gate('review', repair ? 'PASS' : 'FAIL');
		}
		await gate('test', 'GREEN');
		await gate('audit', 'PASS');
		const graphOutcome = store.getState(runId).status;
		assert.equal(graphOutcome, 'terminal');
		assert.ok(!existsSync(join(repo, fixture.target)));
		const publication = store.publishBuild(runId)!.state;
		assert.equal(publication, 'applied');
		for (const [path, text] of Object.entries({ ...fixture.source, ...fixture.solution })) {
			assert.equal(readFileSync(join(repo, path), 'utf8'), text);
		}
		send({ graphOutcome, publication, gates });
	} finally { lines?.close(); journal.close(); store.close(); }
}
