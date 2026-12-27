// Real offline implementation, native delta staging, graph settlement and local publication.
// Inference, graph planner and non-coding verdicts are fixtures, not a provider/transport gate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GraphStore } from '../../store.ts';
import { initializePreparedRun } from '../../index.ts';
import { BUILD_GRAPH } from '../../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../../lib/acpx-types.ts';
import { stageVmDelta } from '../../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../../lib/runtime-content.ts';
import { compare } from './progress-replay-parity.ts';
import { worker } from './progress-replay-observer.ts';

const output = process.argv[2];
const model = 'alibaba/deepseek-v4.1-flash-1214';
const task = 'Write the sum of squares of integers from 0 to 249999 to result.txt';
const ownedPaths = ['result.txt'];
const plan = {slices: [{id: 'sum', name: 'sum', task, ownedPaths}]};
function save(folder: string, file: string, data: unknown) {
	writeFileSync(join(folder, file), JSON.stringify(data, null, 2));
}

async function run(label: string, enabled: boolean) {
	const out = join(output, label);
	mkdirSync(out);
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'arm-')));
	const repo = join(dir, 'repo');
	const dbPath = join(dir, 'graph.db');
	const store = new GraphStore({dbPath});
	try {
		const git = (...args: string[]) => execFileSync('git', args, {cwd: repo, encoding: 'utf8',
			env: {...process.env, GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z'}}).trim();
		mkdirSync(repo);
		git('init', '-q');
		const file = join(repo, 'result.txt');
		writeFileSync(file, '');
		git('add', '.');
		git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
		const baseRevision = git('rev-parse', 'HEAD');
		const {runId} = initializePreparedRun(store, {story: 'offline', graph: 'build', task, dispatchWorkspaceRoot: repo}, {
			input: {kind: 'model', model, reason: 'scripted only'},
			routes: BUILD_GRAPH.nodes.map(({role}) => ({role, tier: 'exact', chain: [model], thinking: 'high', session: true,
				capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null})),
		}, repo);
		const baseDir = store.buildWorkspace(runId)!;
		const decisions = [];
		let measurement;
		const start = performance.now();
		for (const {role, name} of BUILD_GRAPH.nodes) {
			const op = store.next(runId).operations[0]!;
			assert.equal(op.node, name);
			const identity = createHeadlessAcpxAttemptIdentity({runId, operationId: op.id, role, modelAttempt: 0,
				transientAttempt: 0, selectedModel: model, agent: 'pi'});
			const {attemptKey} = identity;
			store.beginRuntimeAttempt({identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest});
			const outcome = {kind: 'exited' as const, exitCode: 0};
			const verdict = name === 'test' ? 'GREEN' : name === 'review' || name === 'audit' ? 'PASS' : undefined;
			if (name === 'implement') {
				const fixture = {model, task, source: {'result.txt': git('show', 'HEAD:result.txt')}, identity: {
					acpx_attempt_key: attemptKey, operation_id: op.id, run_id: runId, base_revision: baseRevision}};
				save(out, 'fixture.json', fixture);
				const {report, ...metrics} = await worker(dir, attemptKey, fixture, enabled, out);
				measurement = metrics;
				const {delta, calls, checks, proofs, boots, rows, quietSeconds} = report;
				assert.deepEqual(calls.map(({policy}: {policy: {check: boolean}}) => policy.check), [true, true, true, false]);
				assert.deepEqual(boots.map(({kind}: {kind: string}) => kind), ['check', 'check', 'check', 'execute']);
				assert.deepEqual(proofs.map(({status}: {status: number}) => status), [0, 0, 0]);
				const content = new RuntimeContentStore(dbPath);
				const staged = stageVmDelta({baseDir, baseRevision, attemptKey, ownedPaths}, delta, content);
				const candidate = content.read(staged.files[0]!, 1024);
				writeFileSync(join(out, 'candidate.bin'), candidate);
				const manifest = JSON.parse(content.read(staged.manifest, 65536).toString());
				save(out, 'manifest.json', manifest);
				store.settleRuntimeAttempt({attemptKey, outcome, observation: {sessionId: identity.sessionName, requestId: '1',
					sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest},
					candidate: {kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision}});
				assert.equal(store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply').state, 'applied');
				const {attemptKey: binding, ...verified} = delta;
				assert.equal(binding, attemptKey);
				measurement = {...metrics, implementation: {candidate: candidate.toString('base64'), changes: manifest.changes,
					verified, calls, checks, proofs, rows, quietSeconds, remaining: metrics.remaining}};
			} else {
				const answer = store.retainRuntimeContent(Buffer.from(verdict ? `fixture\nVERDICT: ${verdict}` : JSON.stringify(plan)));
				store.settleRuntimeAttempt({attemptKey, outcome, candidate: {kind: 'research', answer, sources: []}});
			}
			store.decideRuntimeCandidate({attemptKey, decision: 'accepted', reason: 'offline single dependent slice', verdict,
				payload: name === 'thinker_plan' ? plan : undefined});
			const settled = store.runtimeAttempt(attemptKey);
			save(out, `${name}.json`, settled);
			assert.ok(settled.candidateId && settled.decision);
			const {decision, reason, verdict: recorded, integrationId} = settled.decision;
			decisions.push({name, role, decision, reason, verdict: recorded, integrated: integrationId !== null,
				processState: settled.processState, outcome: settled.outcome, acceptance: settled.acceptance,
				candidate: settled.candidate?.kind, capture: settled.observation?.captureStatus});
		}
		assert.ok(measurement && 'implementation' in measurement);
		const publication = store.publishBuild(runId)?.state;
		assert.equal(publication, 'applied');
		const elapsedMs = performance.now() - start;
		assert.deepEqual(readFileSync(file), readFileSync(join(out, 'candidate.bin')));
		const {implementation, ...metrics} = measurement;
		const arm = {...metrics, elapsedMs, authority: {model, baseRevision, implementation, decisions, publication}};
		save(out, 'result.json', arm);
		console.log(label, metrics, elapsedMs);
		return arm;
	} finally { store.close(); }
}

const pairs = [];
for (const i of [1, 2]) {
	const first = await run(`${i}-${i === 1 ? 'off' : 'on'}`, i !== 1);
	const second = await run(`${i}-${i === 1 ? 'on' : 'off'}`, i === 1);
	const [off, on] = i === 1 ? [first, second] : [second, first];
	compare(off, on);
	if (pairs.length) assert.deepEqual(pairs[0].authority, off.authority);
	pairs.push({authority: off.authority, offMs: off.elapsedMs, onMs: on.elapsedMs,
		wallDeltaMs: on.elapsedMs - off.elapsedMs, observerMs: on.observerMs,
		perObservationMs: on.observerMs / on.invocations, receiptMs: on.receipts[0]});
}
const measurements = pairs.map(({authority, ...timings}) => timings);
save(output, 'summary.json', {clock: 'performance.now() ms, planning through local publication; Date.now() for producer epoch',
	latency: 'provider_quiet threshold to isolated sink acceptance including sampling and confirmation; 250ms sampling',
	comparison: 'candidate bytes, verified delta, check proofs and balances, provider exchanges, semantic settlement and decisions; omit per-run IDs, private paths, identity-bound manifest hashes and elapsed times',
	fixtures: 'scripted provider and gate answers, store API settlement; real offline VM checks and implementation', measurements});
console.log(JSON.stringify(measurements));
