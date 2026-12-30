import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureAnswer } from './support/review-report.ts';
import { GraphStore } from '../store.ts';
import { materializeRuntimeEvidence } from '../index.ts';
import { parseRuntimeObservation } from '../lib/runtime-results.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';

const model = 'openai-codex/gpt-5.6-sol';
const policy = {
	input: { kind: 'model' as const, model, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [model], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};
const paths = ['quantity.py', 'test_quantity.py'];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

const proof = (revision: string, status: number) => ({ revision, snapshotSha256: digest('snapshot'), checks: [{ status, programSha256: digest('program'), outputSha256: digest('output') }] });

test('only bounded check proofs survive observation parsing', () => {
	const observed = { sessionId: 'fixture', requestId: null, sessionOrigin: 'created', captureStatus: 'complete' };
	const verified = proof('a'.repeat(40), 1);
	assert.deepEqual(parseRuntimeObservation({ ...observed, buildProof: verified }).buildProof, verified);
	assert.equal(parseRuntimeObservation(observed).buildProof, undefined);
	const v2 = { ...verified, inspectionV2: true, checks: Array(5).fill(verified.checks[0]) };
	assert.deepEqual(parseRuntimeObservation({ ...observed, buildProof: v2 }).buildProof, v2);
	assert.throws(() => parseRuntimeObservation({ ...observed, buildProof: { ...v2, checks: [...v2.checks, verified.checks[0]] } }), /build proof/);
	for (const checks of [Array(4).fill(verified.checks[0]), [{ ...verified.checks[0], output: 'private' }], [{ ...verified.checks[0], status: 256 }]]) {
		assert.throws(() => parseRuntimeObservation({ ...observed, buildProof: { ...verified, checks } }), /build proof/);
	}
});

for (const scenario of ['repair', 'missing prerequisite', 'ambiguous launch', 'publication conflict']) {
	test(`offline quantity: ${scenario} (scripted inference and guest, real broker, Git and SQLite)`, t => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave-quantity-')));
		const repo = join(root, 'repo'); mkdirSync(repo);
		const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
		git(repo, 'init', '-q', '-b', 'main');
		git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture');
		const old = process.env.PI_CODING_AGENT_DIR;
		const agent = join(root, 'agent'); process.env.PI_CODING_AGENT_DIR = agent;
		const store = new GraphStore({ dbPath: join(root, 'graph.db') });
		t.after(() => {
			store.close(); rmSync(root, { recursive: true, force: true });
			if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
		});
		const dir = join(agent, 'skills/testing'); mkdirSync(dir, { recursive: true });
		const text = 'Check zero and positive boundaries.';
		writeFileSync(join(dir, 'SKILL.md'), text);
		const skill = { name: 'testing', description: 'Boundary checks', nodes: ['implement'], documents: [{ key: 'main', file: 'SKILL.md', sha256: digest(text) }] };
		writeFileSync(join(agent, 'wave-workflow-skills.json'), JSON.stringify({ version: 1, skills: [skill] }), { mode: 0o600 });
		const { runId } = store.initRun('quantity', 'build', 'Reject zero quantities; keep positive quantities valid.', policy, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch', implementationSpec: false });
		rmSync(dir, { recursive: true });
		const tree = store.buildWorkspace(runId)!;
		const seen = new Set<string>();
		const nodes: string[] = [];
		while (store.getState(runId).status !== 'terminal') {
			const op = store.next(runId).operations[0]!;
			assert.ok(op && nodes.length < 8, 'expected a bounded handoff without operator intervention');
			const capsule = store.workflowCapsule(runId, op.id, 'worker');
			assert.equal(capsule.readOnly, op.node !== 'implement');
			assert.equal(capsule.history.decisions.filter(fact => fact.applied).length,
				nodes.filter(node => node === 'implement').length);
			if (op.node === 'implement' && nodes.includes('review')) {
				const failed = capsule.history.decisions.find(fact => fact.verdict === 'FAIL');
				assert.equal(failed?.decision, 'accepted');
				assert.equal(failed?.applied, 0);
				assert.equal(failed?.historical, true);
				assert.equal(capsule.assignment.split('quantity.py accepts zero').length, 2);
			}
			const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: BUILD_GRAPH.nodes.find(n => n.name === op.node)!.role, modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
			const { attemptKey } = identity;
			assert.ok(!seen.has(attemptKey)); seen.add(attemptKey);
			const launch = { identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest };
			store.beginRuntimeAttempt(launch);
			if (scenario === 'ambiguous launch') {
				assert.throws(() => store.beginRuntimeAttempt({ ...launch, sessionId: 'other' }), /conflicting runtime attempt/);
				assert.equal(store.getOperation(op.id).status, 'running');
				assert.equal(store.next(runId).operations.filter(row => row.status === 'pending').length, 0);
				return;
			}
			const baseRevision = git(tree, 'rev-parse', 'HEAD');
			const source = Object.fromEntries(paths.filter(p => existsSync(join(tree, p))).map(p => [p, readFileSync(join(tree, p), 'utf8')]));
			const skills = store.autonomousWorkflow(runId)!.skills.filter(s => s.nodes?.includes(op.node));
			const response = execFileSync('python3', ['-I', '-B', join(import.meta.dirname, 'support/quantity-broker.py')], {
				input: JSON.stringify({ capsule, skills, source, scenario }), encoding: 'utf8', cwd: root,
			});
			const { answer, edits } = JSON.parse(response);
			const outcome = { kind: 'exited' as const, exitCode: 0 };
			if (op.node === 'audit') {
				const reports = materializeRuntimeEvidence(store, runId, join(root, 'audit')).answers;
				const review = reports.filter(r => r.node === 'review').at(-1)!;
				const tester = reports.find(r => r.node === 'test')!;
				assert.notEqual(review.attemptKey, tester.attemptKey);
				assert.deepEqual(review.buildProof, proof(baseRevision, 1));
				assert.deepEqual(tester.buildProof, proof(baseRevision, 0));
			}
			const observation = { buildProof: proof(baseRevision, op.node === 'review' ? 1 : 0), sessionId: identity.sessionName, requestId: 'scripted', sessionOrigin: 'created' as const, captureStatus: 'complete' as const };
			nodes.push(op.node);
			if (op.node === 'implement') {
				assert.deepEqual(capsule.ownedPaths, paths);
				const input = { baseDir: tree, baseRevision, attemptKey, ownedPaths: paths };
				const staged = stageVmDelta(input, { ...input, edits }, new RuntimeContentStore(store.dbPath));
				store.settleRuntimeAttempt({ attemptKey, outcome, observation: { ...observation, manifest: staged.manifest }, candidate: { kind: 'coding', answer: store.retainRuntimeContent(Buffer.from(answer)), artifacts: [staged.manifest, ...staged.files], baseRevision } });
				const pending = store.workflowCapsule(runId, op.id, 'supervisor', attemptKey);
				assert.ok(!pending.history.decisions.some(fact => fact.id === op.id));
				store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
				store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: answer });
				continue;
			}
			store.recordExaminedRevision(attemptKey, baseRevision);
			store.settleRuntimeAttempt({ attemptKey, outcome, observation, candidate: { kind: 'research', answer: store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, answer))), sources: [] } });
			const verdict = answer.match(/\nVERDICT: (\w+)$/)?.[1];
			const payload = op.node === 'thinker_plan' ? JSON.parse(answer) : verdict === 'FAIL' ? { feedback: answer } : undefined;
			store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: answer, payload, verdict });
			if (scenario === 'missing prerequisite' && op.node === 'test') {
				assert.equal(verdict, 'NOT_OK');
				assert.notEqual(store.getState(runId).status, 'terminal');
				assert.ok(store.gateStatus(runId)!.blockers.length);
				return;
			}
		}
		assert.deepEqual(nodes, ['thinker_plan', 'implement', 'review', 'implement', 'review', 'test', 'audit']);
		assert.deepEqual(store.gateStatus(runId)!.gates.map(g => g.state), ['fresh', 'fresh', 'fresh']);
		const target = join(repo, 'quantity.py');
		assert.ok(!existsSync(target), 'terminal is not publication');
		if (scenario === 'publication conflict') {
			writeFileSync(target, 'operator');
			assert.equal(store.publishBuild(runId)!.state, 'needs_reconciliation');
			assert.equal(readFileSync(target, 'utf8'), 'operator');
		} else {
			assert.equal(store.publishBuild(runId)!.state, 'applied');
			assert.match(readFileSync(target, 'utf8'), /value > 0/);
		}
	});
}
