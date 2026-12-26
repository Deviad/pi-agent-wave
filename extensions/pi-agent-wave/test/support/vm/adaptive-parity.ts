// Offline only. Real Git, store, implementation broker and guests. Scripted planner and gate workers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphStore } from '../../../store.ts';
import { initializePreparedRun } from '../../../index.ts';
import { BUILD_GRAPH } from '../../../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../../../lib/acpx-types.ts';
import { stageVmDelta } from '../../../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../../../lib/runtime-content.ts';
import { implementationEnvelope } from '../../../lib/adaptive/step-plan-validator.ts';

function trial(data: unknown) {
	return JSON.parse(execFileSync('python3', ['-I', '-B', 'test/support/vm/timer_trial.py', 'graph-offline'], {
		input: JSON.stringify(data), encoding: 'utf8', timeout: 910000, stdio: ['pipe', 'pipe', 'inherit'],
	}));
}
const {task, model, inputs, steps, checks} = trial(null);
const ownedPaths = ['timer.py'];
function rehearse(enabled: boolean, repair = false) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adaptive-parity-')));
	const repo = join(dir, 'repo');
	const dbPath = join(dir, 'graph.db');
	const store = new GraphStore({dbPath});
	try {
		execFileSync('git', ['init', '-q', repo]);
		const git = (...args: string[]) => execFileSync('git', args, {cwd: repo, encoding: 'utf8'}).trim();
		const file = join(repo, 'timer.py');
		writeFileSync(file, ''); git('add', '.');
		git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
		const baseRevision = git('rev-parse', 'HEAD');
		const frozen = Object.keys(inputs).map(name => {
			const path = join(dir, name);
			writeFileSync(path, Buffer.from(inputs[name], 'base64'));
			return {name, path};
		});
		const {runId} = initializePreparedRun(store, {story: 'timer', graph: 'build', task, dispatchWorkspaceRoot: repo, inputs: frozen, adaptiveBuild: {version: 1, enabled, defaults: {profile: 'cohesive'}}}, {
			input: {kind: 'model', model, reason: 'loopback'},
			routes: BUILD_GRAPH.nodes.map(({role}) => ({role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null})),
		}, repo);
		const tree = store.buildWorkspace(runId)!;
		const policy = store.adaptiveBuild(runId);
		assert.equal(Boolean(policy), enabled);
		const slice = {id: 'timer', name: 'Timer', task, ownedPaths};
		const required = Object.fromEntries(Object.keys(checks).map(key => [key, [key]]));
		const plan = enabled ? {slices: [{...slice, steps}], manifests: {timer: {required, checks}}} : {slices: [slice]};
		for (const {role, name} of BUILD_GRAPH.nodes) {
			const op = store.next(runId).operations[0]!;
			assert.equal(op.node, name);
			const identity = createHeadlessAcpxAttemptIdentity({runId, operationId: op.id, role, modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'pi'});
			const {attemptKey} = identity;
			store.beginRuntimeAttempt({identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest});
			const outcome = {kind: 'exited' as const, exitCode: 0};
			if (repair && name === 'review') {
				const feedback = 'correct timer';
				const answer = store.retainRuntimeContent(Buffer.from(`${feedback}\nVERDICT: FAIL`));
				store.settleRuntimeAttempt({attemptKey, outcome, candidate: {kind: 'research', answer, sources: []}});
				store.decideRuntimeCandidate({attemptKey, decision: 'accepted', reason: 'exercise repair dispatch', verdict: 'FAIL', payload: {feedback}});
				const fix = store.next(runId).operations[0]!;
				assert.equal(fix.node, 'implement');
				assert.ok(fix.task.endsWith(feedback));
				assert.equal(store.adaptiveForDispatch(runId, fix), undefined);
				assert.throws(() => store.publishBuild(runId), /audit/);
				return readFileSync(file, 'utf8');
			}
			const verdict = name === 'test' ? 'GREEN' : name === 'review' || name === 'audit' ? 'PASS' : undefined;
			if (name === 'implement') {
				assert.deepEqual(store.adaptiveForDispatch(runId, op), policy);
				const implementation = policy && implementationEnvelope(store.adaptivePlan(runId, op.slice_id!), policy, model, op.task);
				const {edits, calls, proofs, delta} = trial({model, inputs, implementation, identity: {acpx_attempt_key: attemptKey, operation_id: op.id, run_id: runId, base_revision: baseRevision}});
				assert.deepEqual(calls, enabled ? ['seconds','finish','remaining','expired'] : ['control']);
				if (enabled) assert.equal(proofs.length, 3);
				console.log({enabled, calls, proofs, delta});
				const input = {baseDir: tree, baseRevision, attemptKey, ownedPaths};
				const staged = stageVmDelta(input, {...input, edits}, new RuntimeContentStore(dbPath));
				store.settleRuntimeAttempt({attemptKey, outcome, observation: {sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest}, candidate: {kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision}});
				store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
			} else {
				const answer = store.retainRuntimeContent(Buffer.from(verdict ? `fixture\nVERDICT: ${verdict}` : JSON.stringify(plan)));
				store.settleRuntimeAttempt({attemptKey, outcome, candidate: {kind: 'research', answer, sources: []}});
			}
			assert.equal(readFileSync(file, 'utf8'), '');
			assert.throws(() => store.publishBuild(runId), /audit/);
			store.decideRuntimeCandidate({attemptKey, decision: 'accepted', reason: 'offline single dependent slice', verdict, payload: name === 'thinker_plan' ? plan : undefined});
			console.log(enabled, name, verdict);
		}
		assert.equal(store.publishBuild(runId)?.state, 'applied');
		return readFileSync(file, 'utf8');
	} finally { store.close(); rmSync(dir, {recursive: true, force: true}); }
}
const result = rehearse(true);
assert.ok(result.length);
assert.equal(result, rehearse(false));
assert.equal(rehearse(true, true), '');
console.log('offline graph parity and feedback selection passed');
