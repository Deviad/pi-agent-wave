import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Type } from 'typebox';
import { BUILD_GRAPH } from '../graph-core.ts';
import { classifyFailure, selectModelFallback } from '../retry.ts';
import { canonical, runtimeDigest } from '../lib/runtime-results.ts';
import { measureSpecProposal } from '../lib/implementation-spec/capacity.ts';
import { verifyRecoveredProposal } from '../lib/implementation-spec/partition.ts';
import { SPEC_RECIPE_LIMITS, validateSpecIssue, validateSpecRecoveryPolicy } from '../lib/implementation-spec/limits.ts';
import { designFields } from '../lib/implementation-spec/contract.ts';
import { ordinaryFields } from '../lib/implementation-spec/ordinary.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { makeAdaptiveSpec, overflowAdaptiveProposal, toolPolicyFor } from './support/spec-recovery-fixture.ts';

// Point environment at private temporary directories BEFORE dynamically importing store.ts and index.ts.
const MODULE_TMP = realpathSync(mkdtempSync(join(tmpdir(), 'spec-matrix-module-')));
process.env.PI_CODING_AGENT_DIR = join(MODULE_TMP, 'agent');
process.env.DELEGATE_GRAPH_DB = join(MODULE_TMP, 'graph.db');
process.on('exit', () => rmSync(MODULE_TMP, { recursive: true, force: true }));

const { GraphStore } = await import('../store.ts');
const { decisionBrief } = await import('../index.ts');

const REPO_ROOT = realpathSync(join(import.meta.dirname, '..', '..', '..'));
const EXT_DIR = join(REPO_ROOT, 'extensions', 'pi-agent-wave');
const DRIVER_PATH = join(EXT_DIR, 'test', 'support', 'spec-capacity-broker-driver.py');
const SCRIPTS_DIR = join(EXT_DIR, 'scripts');
const PARAMS_ADAPTIVE = Type.Object(designFields, { additionalProperties: false });

type Fixture = ReturnType<typeof makeAdaptiveSpec>;
type Workflow = ReturnType<typeof makeAdaptiveSpec>['workflow'];

type DriverOutput = {
	error: string | null;
	providerFailure: boolean;
	settlementCode: string | null;
	terminal: boolean;
	driverException: string | null;
	driverTraceback: string | null;
	sends: number;
	result: { answer: string } | null;
	systemLengths: number[];
	systemHasLimitNote: boolean[];
	systemHasMeasuredOverflow: boolean[];
	claimFiles: string[];
	claimModes: string[];
	recoveryFiles: string[];
	recoveryModes: string[];
	capacityClaims: Array<{ action: string; code: string | null; disposition: string }>;
	faultsInjected: Array<{ index: number; fault: string }>;
};

function makeTempRoot(t: TestContext, prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function submitPlan(argumentsValue: unknown) {
	return { tool: 'submit_plan', arguments: argumentsValue };
}

function runDriver(cfg: Record<string, unknown>): DriverOutput {
	const proc = spawnSync('python3', [DRIVER_PATH], {
		input: JSON.stringify(cfg),
		encoding: 'utf8',
		cwd: REPO_ROOT,
		timeout: 120_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	assert.equal(proc.status, 0, `driver exited ${proc.status}: ${proc.stderr.slice(-1500)}`);
	const out = JSON.parse(proc.stdout) as DriverOutput;
	assert.equal(out.driverException, null, `driver uncaught ${out.driverException}: ${out.driverTraceback ?? ''}`);
	return out;
}

function adaptiveWorkflow(f: Fixture, dir: string): Workflow {
	const wf = structuredClone(f.workflow);
	wf.specificationCorrection.directory = dir;
	return wf;
}

function storePolicy(model = 'openai-codex/gpt-5.6-sol') {
	return {
		input: { kind: 'model' as const, model, reason: 'offline' },
		routes: BUILD_GRAPH.nodes.map(({ role }) => ({
			role, tier: 'exact' as const, chain: [model], thinking: 'high' as const, session: true,
			capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null,
		})),
	};
}

function setupStoreEnv(t: TestContext, dir: string): void {
	const keys = ['PI_CODING_AGENT_DIR', 'DELEGATE_GRAPH_DB', 'PI_WAVE_SPEC_RECOVERY'] as const;
	const saved: Record<string, string | undefined> = {};
	for (const k of keys) saved[k] = process.env[k];
	t.after(() => {
		for (const k of keys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	});
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
	process.env.DELEGATE_GRAPH_DB = join(dir, 'graph.db');
	delete process.env.PI_WAVE_SPEC_RECOVERY;
}

function initGitRepo(path: string): void {
	execFileSync('git', ['init', '-q', path]);
	writeFileSync(join(path, 'tasks.md'), '- [ ] Set locale\n');
	writeFileSync(join(path, 'check.py'), 'pass');
	execFileSync('git', ['-C', path, 'add', '.']);
	execFileSync('git', ['-C', path, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init']);
}

function ordinaryCompactFixture() {
	const partFr = 'Use français for labels.\n';
	const partEn = 'Use English for errors.';
	const source = partFr + partEn;
	const recFr = {
		version: 1, unitId: 'fr', kind: 'configuration', obligations: ['fr'],
		artifacts: [{ path: 'labels.txt', action: 'modify', symbol: 'label' }], collaborators: [],
		cases: [{ id: 'c1', input: 'read labels.txt', expect: 'français' }], exclusions: ['errors.txt'],
		decisions: [{ choice: 'Write locale labels', basis: 'convention', strength: 'suggested' }],
		steps: [{ op: 'configure', target: 0, detail: 'Set default label locale to français.' }],
		done: { proofRefs: [] as string[], predicate: 'existing-review-and-test-gates' },
	};
	const recEnOver = { ...structuredClone(recFr), unitId: 'en', obligations: ['en'],
		artifacts: [{ path: 'errors.txt', action: 'modify', symbol: 'message' }],
		steps: [{ op: 'configure', target: 0, detail: 'x'.repeat(1500) }] };
	const recEnOk = { ...structuredClone(recEnOver), steps: [{ op: 'configure', target: 0, detail: 'Set English error messages.' }] };
	const slices = [
		{ id: 'fr', name: 'Labels', task: partFr.trim(), ownedPaths: ['labels.txt'] },
		{ id: 'en', name: 'Errors', task: partEn.trim(), ownedPaths: ['errors.txt'] },
	];
	const spans = [
		{ id: 'fr', start: 0, end: Buffer.byteLength(partFr), shared: false },
		{ id: 'en', start: Buffer.byteLength(partFr), end: Buffer.byteLength(source), shared: false },
	];
	const overPlan = { slices, design: { spans, recipes: [recFr, recEnOver] } };
	const okPlan = { slices, design: { spans, recipes: [recFr, recEnOk] } };
	return { source, recFr, recEnOver, recEnOk, slices, spans, overPlan, okPlan };
}

function runOrdinaryEditSpliceRecovery(root: string) {
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const c = ordinaryCompactFixture();
	const claimsDir = join(root, 'claims-ordinary-compact');
	const scope = runtimeDigest({ mode: 'branch', source: c.source });
	const workflow = {
		version: 1, graph: 'build', inputBudget: 600000, implementationSpecVersion: 1,
		specificationSource: c.source, specRecoveryPolicy: f.workflow.specRecoveryPolicy,
		specificationCorrection: { directory: claimsDir, runId: 'run-branch-ord', operationId: 'op-plan-ord', scope },
	};
	const r = runDriver({
		root: join(root, 'run-ordinary-compact'), workflow,
		sequence: [submitPlan(c.overPlan), submitPlan({ edits: [{ id: 0, text: c.recEnOk.steps[0].detail }] })],
		sourceText: c.source, claimsDir,
	});
	return { r, c, claimsDir, scope, recoveryPolicy: f.workflow.specRecoveryPolicy };
}

// ---------------------------------------------------------------------------
// A. Medium 1 (US-003, FR-6): post-claim stop / validator-failure / deadline / non-capacity
// ---------------------------------------------------------------------------

test('A: post-claim stop, validator-failure, deadline, timeout, and invalid non-capacity replacement fail permanently at 2 sends', (t) => {
	const root = makeTempRoot(t, 'spec-matrix-a-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));

	const scenarios: Array<{ name: string; turn2: Record<string, unknown>; expectFault?: string }> = [
		{ name: 'stop', turn2: { fault: 'stop' }, expectFault: 'stop' },
		{ name: 'validator-failure', turn2: { fault: 'validator-failure' }, expectFault: 'validator-failure' },
		{ name: 'deadline', turn2: { fault: 'deadline' }, expectFault: 'deadline' },
		{ name: 'subprocess-timeout', turn2: { fault: 'subprocess-timeout' }, expectFault: 'subprocess-timeout' },
		{ name: 'invalid-non-capacity-payload', turn2: submitPlan({ sourceDigest: f.proposal.sourceDigest }) },
	];

	for (const sc of scenarios) {
		const claimsDir = join(root, `claims-${sc.name}`);
		const wf = adaptiveWorkflow(f, claimsDir);
		const r = runDriver({
			root: join(root, `run-${sc.name}`), workflow: wf,
			sequence: [submitPlan(over), sc.turn2], claimsDir,
		});

		// Driver surfaces ValueError('SPEC_CORRECTION_EXHAUSTED') in error and vm_diagnostic settlement_code in settlementCode.
		assert.equal(r.error, 'SPEC_CORRECTION_EXHAUSTED', `${sc.name}: broker ValueError code`);
		assert.equal(r.settlementCode, 'spec.correction-exhausted', `${sc.name}: vm_diagnostic settlement code`);
		assert.equal(r.providerFailure, false, `${sc.name}: post-claim failure must not be ProviderFailure`);
		assert.equal(r.terminal, true, `${sc.name}: vm_diagnostic TERMINAL_FAILURE must match spec.correction-exhausted`);
		assert.equal(r.sends, 2, `${sc.name}: exactly two model sends`);
		assert.equal(r.result, null, `${sc.name}: no partial plan returned`);

		// Durable claim file and sidecar written on turn 1 survive the turn-2 failure on disk.
		assert.equal(r.claimFiles.length, 1, `${sc.name}: exactly one durable bare claim file`);
		assert.match(r.claimFiles[0]!, /^spec-correction-[0-9a-f]{64}$/);
		assert.deepEqual(r.claimModes, ['0o600']);
		assert.equal(r.recoveryFiles.length, 1, `${sc.name}: exactly one sidecar file`);
		assert.deepEqual(r.recoveryModes, ['0o600']);
		assert.ok(existsSync(join(claimsDir, r.claimFiles[0]!)), `${sc.name}: bare claim exists on disk`);
		const sidecarPath = join(claimsDir, r.recoveryFiles[0]!);
		assert.ok(existsSync(sidecarPath), `${sc.name}: sidecar exists on disk`);
		const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8')) as { claimId: string; draft: { mode: string } };
		assert.equal(`spec-correction-${sidecar.claimId}`, r.claimFiles[0], `${sc.name}: sidecar claimId matches bare claim`);
		assert.equal(sidecar.draft.mode, 'adaptive');
		assert.ok(r.capacityClaims.some(c => c.disposition === 'claimed'), `${sc.name}: real bridge capacity-claim granted on turn 1`);
		assert.deepEqual(r.systemHasMeasuredOverflow, [false, true], `${sc.name}: turn 1 measured overflow, turn 2 not capacity-measured`);

		if (sc.expectFault) {
			assert.deepEqual(r.faultsInjected, [{ index: 1, fault: sc.expectFault }], `${sc.name}: fault injected only on turn 2`);
		} else {
			assert.deepEqual(r.faultsInjected, []);
		}

		const message = `VM execution failed: ${r.settlementCode}`;
		assert.deepEqual(classifyFailure(message), { kind: 'permanent', reason: 'specification-block' }, `${sc.name}: classifyFailure`);
		const fb = selectModelFallback(['openai-codex/gpt-5.6-sol', 'alibaba/qwen4-max'], 0, message);
		assert.equal(fb.advance, false, `${sc.name}: selectModelFallback must not advance model chain`);
		assert.equal(fb.model, 'openai-codex/gpt-5.6-sol');
		assert.equal(fb.attempt, 0);

		// vm_diagnostic directly maps the exact ValueError code to spec.correction-exhausted.
		const pyMap = execFileSync('python3', ['-c', [
			'import sys, json', `sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
			'import vm_diagnostic as vd',
			"print(json.dumps(vd.settlement_code(ValueError('SPEC_CORRECTION_EXHAUSTED'))))",
		].join('\n')], { encoding: 'utf8' });
		assert.equal(JSON.parse(pyMap), 'spec.correction-exhausted');
	}
});

// ---------------------------------------------------------------------------
// B. Medium 3 (US-005): ordinary branch build edit-splice recovery through real broker
// ---------------------------------------------------------------------------

test('B: ordinary branch marked build edit-splice recovery via real broker loop (2 sends, 1 claim, unaffected sibling byte-identical)', (t) => {
	const root = makeTempRoot(t, 'spec-matrix-b-');
	const { r, c, claimsDir, recoveryPolicy } = runOrdinaryEditSpliceRecovery(root);

	assert.equal(r.error, null, `ordinary edit-splice recovery failed: ${r.error} ${r.settlementCode}`);
	assert.equal(r.settlementCode, null);
	assert.ok(r.result, 'broker returned a plan');
	assert.equal(r.sends, 2, 'exactly 2 model sends');
	assert.equal(r.claimFiles.length, 1, 'exactly 1 durable bare claim file');
	assert.deepEqual(r.claimModes, ['0o600']);
	assert.equal(r.recoveryFiles.length, 1);
	assert.deepEqual(r.recoveryModes, ['0o600']);
	assert.ok(existsSync(join(claimsDir, r.claimFiles[0]!)));

	const answer = JSON.parse(r.result.answer) as { slices: unknown[]; design: { spans: unknown[]; recipes: unknown[] } };
	assert.deepEqual(answer.slices, c.slices, 'slices unchanged');
	assert.deepEqual(answer.design.recipes[0], c.recFr, 'unaffected fr recipe values unchanged');
	assert.equal(canonical(answer.design.recipes[0]), canonical(c.recFr), 'unaffected fr recipe canonical bytes identical');
	assert.equal(canonical(answer.design.recipes[1]), canonical(c.recEnOk), 'repaired en recipe equals compact recipe');
	assert.deepEqual(answer.design.spans, c.spans, 'spans unchanged');

	// Independent store-side check for the branch model: initRun freezes ordinarySpecVersion 1 + specRecoveryPolicy
	// on a branch ordinary run, matching the specRecoveryPolicy used by the broker loop above.
	const storeDir = makeTempRoot(t, 'spec-matrix-b-store-');
	setupStoreEnv(t, storeDir);
	const repo = join(storeDir, 'repo');
	initGitRepo(repo);
	const dbPath = join(storeDir, 'branch.db');
	const store = new GraphStore({ dbPath });
	t.after(() => store.close());
	const branchInit = store.initRun('branch-b', 'build', c.source, storePolicy(), undefined, {
		dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' }, workspaceModel: 'branch',
	});
	assert.equal(store.ordinaryMarked(branchInit.runId), true, 'store branch ordinary run is ordinary-marked');
	const frozenBranch = store.specRecoveryPolicy(branchInit.runId);
	assert.ok(frozenBranch, 'branch ordinary run freezes specRecoveryPolicy');
	assert.ok(validateSpecRecoveryPolicy(frozenBranch), 'frozen branch policy validates');
	assert.deepEqual(frozenBranch.limits, recoveryPolicy.limits, 'recipe byte/list limits match broker recovery policy');
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const row = db.prepare('SELECT definition_json FROM graphs WHERE run_id=?').get(branchInit.runId) as { definition_json: string };
		const def = JSON.parse(row.definition_json) as { ordinarySpecVersion?: number; workspaceModel?: string; specRecoveryPolicy?: unknown };
		assert.equal(def.ordinarySpecVersion, 1);
		assert.equal(def.workspaceModel, 'branch');
		assert.deepEqual(def.specRecoveryPolicy, frozenBranch);
	} finally {
		db.close();
	}
});

// ---------------------------------------------------------------------------
// C. Medium 3 (US-005): adaptive v1 compact recovery through real broker loop
// ---------------------------------------------------------------------------

test('C: adaptive v1 planner recipe overflow recovers compactly in 2 sends and verifyRecoveredProposal accepts v1', (t) => {
	const root = makeTempRoot(t, 'spec-matrix-c-');
	const recPol = makeAdaptiveSpec(join(root, 'fixture')).workflow.specRecoveryPolicy;
	const v1Source = 'Build timer.py to report status and state.';
	const v1Slices = [
		{ id: 'timer-a', name: 'Timer A', task: 'report status', ownedPaths: ['timer.py'],
			steps: [{ id: 'st-a', goal: 'prove timer status', paths: ['timer.py'], criteria: ['ok-a'], checks: ['proof'], after: [] as string[], fallback: [] as string[] }] },
		{ id: 'timer-b', name: 'Timer B', task: 'report state', ownedPaths: ['state.py'],
			steps: [{ id: 'st-b', goal: 'prove timer state', paths: ['state.py'], criteria: ['ok-b'], checks: ['proof'], after: [] as string[], fallback: [] as string[] }] },
	];
	const mkV1Rec = (uid: string, path: string, detail: string) => ({
		version: 1, unitId: uid, kind: 'implementation', obligations: [uid],
		artifacts: [{ path, action: 'create', symbol: 'status' }], collaborators: [],
		cases: [{ id: 'status', input: 'read status', expect: 'passed' }], exclusions: ['dependencies'],
		decisions: [{ choice: 'Print status', basis: 'source', strength: 'suggested' }],
		steps: [{ op: 'define', target: 0, detail }],
		done: { proofRefs: ['proof'], predicate: 'all-authorized-proofs-match' },
	});
	const rA = mkV1Rec('ok-a', 'timer.py', 'Return status');
	const rBOver = mkV1Rec('ok-b', 'state.py', 'y'.repeat(1400));
	const rBOk = mkV1Rec('ok-b', 'state.py', 'Return state');
	const scope = runtimeDigest({ mode: 'v1', v1Source });
	const claimsDir = join(root, 'claims-v1');
	const workflow = {
		version: 1, graph: 'build', inputBudget: 600000, specificationSource: v1Source, specRecoveryPolicy: recPol,
		adaptive: { version: 1, implementationSpecVersion: 1, maxDepth: 2, maxSteps: 8, profile: 'cohesive', maxProviderCalls: 12 },
		specificationCorrection: { directory: claimsDir, runId: 'run-v1', operationId: 'op-v1', scope },
	};
	const r = runDriver({
		root: join(root, 'run-v1'), workflow, sourceText: v1Source, claimsDir,
		sequence: [
			submitPlan({ slices: v1Slices, recipes: [rA, rBOver] }),
			submitPlan({ slices: v1Slices, recipes: [rA, rBOk] }),
		],
	});

	assert.equal(r.error, null, `v1 compact recovery failed: ${r.error} ${r.settlementCode}`);
	assert.equal(r.settlementCode, null);
	assert.ok(r.result, 'v1 broker returned a plan');
	assert.equal(r.sends, 2, 'v1 recovery must take exactly 2 sends');
	assert.equal(r.claimFiles.length, 1, 'exactly 1 durable v1 claim file');
	assert.deepEqual(r.claimModes, ['0o600']);
	assert.equal(r.recoveryFiles.length, 1);
	assert.deepEqual(r.recoveryModes, ['0o600']);

	const answer = JSON.parse(r.result.answer) as { slices: unknown[]; recipes: unknown[] };
	assert.deepEqual(answer.slices, v1Slices, 'v1 slices unchanged');
	assert.deepEqual(answer.recipes[0], rA, 'unaffected v1 recipe values unchanged');
	assert.equal(canonical(answer.recipes[0]), canonical(rA), 'unaffected v1 recipe canonical bytes identical');
	assert.equal(canonical(answer.recipes[1]), canonical(rBOk), 'repaired v1 recipe matches compact repair');

	const sidecar = JSON.parse(readFileSync(join(claimsDir, r.recoveryFiles[0]!), 'utf8')) as {
		draft: { mode: string }; policyDigest: string; recoveryDigest: string;
	};
	assert.equal(sidecar.draft.mode, 'v1');
	assert.equal(sidecar.policyDigest, scope);
	assert.equal(sidecar.recoveryDigest, recPol.digest);
	const verified = verifyRecoveredProposal(sidecar, answer, { policyDigest: scope, recoveryDigest: recPol.digest });
	assert.equal(verified.ok, true, `verifyRecoveredProposal v1 must accept compact repair: ${JSON.stringify(verified)}`);

	// Negative control: editing the unaffected sibling recipe fails verification.
	const tampered = { ...answer, recipes: [rBOk, rBOk] };
	assert.equal(verifyRecoveredProposal(sidecar, tampered, { policyDigest: scope, recoveryDigest: recPol.digest }).ok, false);
});

// ---------------------------------------------------------------------------
// D. Low 4 (US-001): previewBuild vs initRun specRecoveryPolicy parity matrix
// ---------------------------------------------------------------------------

test('D: previewBuild and initRun specRecoveryPolicy parity matrix across ordinary, branch, non-git, review, env, and v1 cases', (t) => {
	const dir = makeTempRoot(t, 'spec-matrix-d-');
	setupStoreEnv(t, dir);
	const repo = join(dir, 'repo');
	initGitRepo(repo);
	const plain = join(dir, 'plain-dir');
	execFileSync('mkdir', ['-p', plain]);

	const dbPath = join(dir, 'parity.db');
	const store = new GraphStore({ dbPath });
	t.after(() => store.close());
	const policy = storePolicy();

	const input = { ...store.retainRuntimeContent(Buffer.from('pass')), name: 'check.py', sourcePath: join(repo, 'check.py') };
	const manifests = {
		timer: { required: { ok: ['proof'] }, checks: { proof: { fixture: 'check.py', digest: input.sha256, expectedExit: 0, assertions: [{ key: 'status', equals: 'passed' }] } } },
	};

	type Case = {
		label: string;
		options: Record<string, unknown>;
		envOff?: boolean;
		expectOutcome: 'policy' | 'no-policy' | 'both-throw';
	};
	const cases: Case[] = [
		{ label: 'git ordinary projection', options: { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' } }, expectOutcome: 'policy' },
		{ label: 'git branch ordinary', options: { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' }, workspaceModel: 'branch' }, expectOutcome: 'policy' },
		{ label: 'non-git existing dispatchWorkspaceRoot', options: { dispatchWorkspaceRoot: plain, adaptiveBuild: { version: 2, mode: 'off' } }, expectOutcome: 'no-policy' },
		{ label: 'reviewPaths independent review on git', options: { dispatchWorkspaceRoot: repo, reviewPaths: ['tasks.md'], adaptiveBuild: { version: 2, mode: 'off' } }, expectOutcome: 'no-policy' },
		{ label: 'PI_WAVE_SPEC_RECOVERY=0 on ordinary git', options: { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' } }, envOff: true, expectOutcome: 'no-policy' },
		{ label: 'v1 adaptive (version 1 enabled) on git projection', options: { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 1, enabled: true }, v1Manifests: manifests, inputs: [input] }, expectOutcome: 'policy' },
		{ label: 'v1 adaptive mode:auto on git projection (both refuse policy)', options: { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 1, mode: 'auto' }, v1Manifests: manifests, inputs: [input] }, expectOutcome: 'both-throw' },
		{ label: 'reviewPaths + v1 enabled (both refuse identically)', options: { dispatchWorkspaceRoot: repo, reviewPaths: ['check.py'], adaptiveBuild: { version: 1, enabled: true }, v1Manifests: manifests }, expectOutcome: 'both-throw' },
		{ label: 'reviewPaths + v1 mode:auto (both refuse identically)', options: { dispatchWorkspaceRoot: repo, reviewPaths: ['check.py'], adaptiveBuild: { version: 1, mode: 'auto' }, v1Manifests: manifests, inputs: [input] }, expectOutcome: 'both-throw' },
	];

	for (let i = 0; i < cases.length; i++) {
		const c = cases[i]!;
		if (c.envOff) process.env.PI_WAVE_SPEC_RECOVERY = '0';
		else delete process.env.PI_WAVE_SPEC_RECOVERY;
		const story = `story-d-${i}`;
		const task = c.label.includes('v1') ? 'timer' : 'Set locale';

		let previewValue: ReturnType<typeof store.previewBuild> | undefined;
		let previewError: string | undefined;
		try {
			previewValue = store.previewBuild(story, task, policy, c.options as Parameters<typeof store.previewBuild>[3]);
		} catch (e) {
			previewError = e instanceof Error ? e.message : String(e);
		}
		let initRunId: string | undefined;
		let initError: string | undefined;
		try {
			initRunId = store.initRun(story, 'build', task, policy, undefined, c.options as Parameters<typeof store.initRun>[5]).runId;
		} catch (e) {
			initError = e instanceof Error ? e.message : String(e);
		}

		if (c.expectOutcome === 'both-throw') {
			assert.ok(previewError !== undefined, `${c.label}: previewBuild should throw; got ${JSON.stringify(previewValue?.specRecoveryPolicy)}`);
			assert.ok(initError !== undefined, `${c.label}: initRun should throw; got runId ${initRunId}`);
			assert.equal(initError, previewError, `${c.label}: previewBuild and initRun must throw identical refusal`);
			t.diagnostic(`${c.label}: both refused consistently with ${previewError}`);
			continue;
		}

		assert.equal(previewError, undefined, `${c.label}: previewBuild must succeed, threw ${previewError}`);
		assert.ok(initRunId !== undefined, `${c.label}: initRun must succeed, threw ${initError}`);
		const frozen = store.specRecoveryPolicy(initRunId);
		const previewPolicy = previewValue!.specRecoveryPolicy;

		assert.equal(Boolean(previewPolicy), Boolean(frozen), `${c.label}: truthiness parity`);
		assert.deepEqual(previewPolicy, frozen, `${c.label}: deep equality parity`);

		const db = new DatabaseSync(dbPath, { readOnly: true });
		let def: { ordinarySpecVersion?: number; v1SpecVersion?: number; specRecoveryPolicy?: { digest: string } };
		try {
			const row = db.prepare('SELECT definition_json FROM graphs WHERE run_id=?').get(initRunId) as { definition_json: string };
			def = JSON.parse(row.definition_json);
		} finally {
			db.close();
		}

		if (c.expectOutcome === 'policy') {
			assert.ok(previewPolicy, `${c.label}: specRecoveryPolicy present`);
			assert.ok(validateSpecRecoveryPolicy(frozen), `${c.label}: frozen policy passes validateSpecRecoveryPolicy`);
			assert.deepEqual(def.specRecoveryPolicy, frozen, `${c.label}: graphs.definition_json matches store getter`);
			assert.equal(previewPolicy.digest, frozen!.digest, `${c.label}: digest equality`);
			const { version, limits, modelLimits } = frozen!;
			assert.equal(runtimeDigest({ version, limits, modelLimits }), frozen!.digest, `${c.label}: digest recomputes from components`);
		} else {
			assert.equal(frozen, undefined, `${c.label}: frozen specRecoveryPolicy must be undefined`);
			assert.equal(previewPolicy, undefined, `${c.label}: preview specRecoveryPolicy must be undefined`);
			assert.equal(def.specRecoveryPolicy, undefined, `${c.label}: definition_json has no specRecoveryPolicy`);
		}
	}
	delete process.env.PI_WAVE_SPEC_RECOVERY;
});

// ---------------------------------------------------------------------------
// E. Medium 3: store-level decide acceptance -> implement binding for recovered plan
// ---------------------------------------------------------------------------

test('E: broker-recovered compact ordinary plan survives store candidate decide binding and binds implement operations', (t) => {
	// First produce the candidate answer from a REAL broker edit-splice recovery run (from B).
	const root = makeTempRoot(t, 'spec-matrix-e-');
	const { r: brokerOut } = runOrdinaryEditSpliceRecovery(root);
	assert.equal(brokerOut.error, null, 'broker edit-splice recovery succeeded');
	assert.ok(brokerOut.result);
	const recoveredAnswer = brokerOut.result.answer;
	const compactPlan = JSON.parse(recoveredAnswer) as { slices: Array<{ id: string }>; design: { recipes: Array<{ unitId: string }> } };

	// Simulate worker execution at store boundary with the broker-recovered candidate answer.
	const source = 'Use français for labels.\nUse English for errors.';
	const dir = makeTempRoot(t, 'spec-matrix-e-store-');
	setupStoreEnv(t, dir);
	const repo = join(dir, 'repo');
	initGitRepo(repo);
	const dbPath = join(dir, 'e.db');
	const store = new GraphStore({ dbPath });
	t.after(() => store.close());
	const policy = storePolicy();

	const init = store.initRun('story-e', 'build', source, policy, undefined, {
		dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' },
	});
	const runId = init.runId;
	assert.equal(store.ordinaryMarked(runId), true, 'ordinary plan marked');
	assert.ok(store.specRecoveryPolicy(runId), 'specRecoveryPolicy frozen on ordinary run');

	const op = store.next(runId).operations[0]!;
	assert.equal(op.node, 'thinker_plan');
	const identity = createHeadlessAcpxAttemptIdentity({
		runId, operationId: op.id, role: 'thinker', modelAttempt: 0, transientAttempt: 0,
		selectedModel: policy.input.model, agent: 'codex',
	});
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	const answer = store.retainRuntimeContent(Buffer.from(recoveredAnswer));
	store.settleRuntimeAttempt({
		attemptKey: identity.attemptKey, outcome: { kind: 'exited', exitCode: 0 },
		observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: null },
		candidate: { kind: 'research', answer, sources: [] },
	});

	const plan = store.previewOrdinary(identity.attemptKey);
	const brief = decisionBrief(store, runId, op.id, store.runtimeAttempt(identity.attemptKey));
	const briefDecide = brief.decide as { payload?: { slices?: unknown[]; digest?: string } };
	assert.ok(briefDecide.payload, 'decisionBrief supplies decide.payload for ordinary plan');
	assert.deepEqual(briefDecide.payload, { slices: plan.slices, digest: plan.digest });

	// 1) Wrong payload.digest and wrong canonical slices payload are rejected.
	assert.throws(() => store.decideRuntimeCandidate({
		attemptKey: identity.attemptKey, decision: 'accepted', reason: 'wrong digest',
		payload: { slices: plan.slices, digest: '0'.repeat(64) },
	}), /SPEC_BINDING_STALE/);
	const wrongSlices = structuredClone(plan.slices) as Array<{ task: string }>;
	wrongSlices[0] = { ...wrongSlices[0]!, task: 'Tampered task text' };
	assert.throws(() => store.decideRuntimeCandidate({
		attemptKey: identity.attemptKey, decision: 'accepted', reason: 'wrong payload slices',
		payload: { slices: wrongSlices, digest: plan.digest },
	}), /SPEC_BINDING_STALE/);

	// 2) Exact recomputed payload succeeds and advances graph to implement.
	const accepted = store.decideRuntimeCandidate({
		attemptKey: identity.attemptKey, decision: 'accepted', reason: 'verified compact digest',
		payload: briefDecide.payload,
	});
	assert.equal(accepted.state.currentNode, 'implement');
	assert.equal(accepted.state.status, 'active');

	const implOps = store.next(runId).operations.filter(o => o.node === 'implement');
	assert.equal(implOps.length, compactPlan.slices.length, 'one implement operation per recovered slice');
	const reopened = new GraphStore({ dbPath });
	try {
		for (const io of implOps) {
			const binding = reopened.scopedOperation(reopened.getOperation(io.id));
			assert.ok(binding, `scopedOperation binding exists for ${io.id}`);
			assert.equal(binding.digest, plan.digest, 'implement binding digest equals previewOrdinary digest');
			const expectedRecipe = plan.recipes.find(rec => rec.unitId === binding.recipe.unitId);
			assert.ok(expectedRecipe, `plan recipe exists for ${binding.recipe.unitId}`);
			assert.equal(canonical(binding.recipe), canonical(expectedRecipe), 'bound recipe matches previewOrdinary compact recipe');
			const recoveredRecipe = compactPlan.design.recipes.find(rec => rec.unitId === binding.recipe.unitId);
			assert.ok(recoveredRecipe, `broker-recovered recipe exists for ${binding.recipe.unitId}`);
			assert.equal(canonical(binding.recipe), canonical(recoveredRecipe), 'bound recipe matches broker-recovered compact recipe');
		}
	} finally {
		reopened.close();
	}
});

// ---------------------------------------------------------------------------
// F. Low 5: overflow field/index dedup and omitted accounting
// ---------------------------------------------------------------------------

test('F: measureSpecProposal dedups (kind, unitId, field), caps steps indices at 0..31, and accounts exact omitted total', (t) => {
	const root = makeTempRoot(t, 'spec-matrix-f-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const proposal = structuredClone(f.proposal);
	const unit = proposal.units[0]!;
	const recipe = unit.recipe;
	const artifactCount = recipe.artifacts.length;
	assert.ok(artifactCount > 0, 'fixture recipe has at least one artifact');
	const baseStep = recipe.steps[0]!;
	const totalSteps = SPEC_RECIPE_LIMITS.listItems + 3; // 35 steps (> 32 limit)
	assert.ok(totalSteps === 35);

	recipe.steps = Array.from({ length: totalSteps }, (_, j) => ({
		op: baseStep.op,
		target: j % artifactCount,
		detail: 'x'.repeat(SPEC_RECIPE_LIMITS.stringBytes + 176), // 1200 UTF-8 bytes > 1024
	}));
	assert.ok(Buffer.byteLength(JSON.stringify(recipe), 'utf8') > SPEC_RECIPE_LIMITS.recipeBytes, 'recipe also overflows recipe_bytes');

	const m = measureSpecProposal(proposal, { parameters: PARAMS_ADAPTIVE, policy: toolPolicyFor(f.workflow), ledger: f.ledger });
	assert.equal(m.kind, 'capacity', `expected capacity measurement: ${JSON.stringify(m)}`);

	for (const issue of m.issues) {
		assert.ok(validateSpecIssue(issue), `validateSpecIssue accepts ${JSON.stringify(issue)}`);
	}
	const keys = m.issues.map(i => `${i.kind}|${i.unitId}|${i.field}`);
	assert.equal(new Set(keys).size, keys.length, 'no duplicate (kind, unitId, field) in returned issues');
	assert.ok(m.omitted >= 0);

	const stepIndicesSeen: number[] = [];
	for (const issue of m.issues) {
		// Every steps element reference must carry an explicit index, never bare steps.detail.
		assert.ok(!/\.steps\./.test(issue.field), `no index-less steps field in ${issue.field}`);
		const re = /steps\[(\d+)\]/g;
		let match: RegExpExecArray | null;
		while ((match = re.exec(issue.field)) !== null) {
			const idx = Number(match[1]);
			assert.ok(idx >= 0 && idx < SPEC_RECIPE_LIMITS.listItems, `steps index ${idx} within 0..31 in ${issue.field}`);
			stepIndicesSeen.push(idx);
		}
	}
	assert.ok(m.issues.some(i => i.kind === 'string_bytes' && i.field.includes('steps[')), 'string_bytes element issues present in returned slice');

	// Independently compute exact unique overflow tuples from SPEC_RECIPE_LIMITS:
	// 1 list_count on steps + min(35, 32) string_bytes on steps[j].detail + 1 recipe_bytes on the recipe object.
	const unitPrefix = `units[0].recipe`;
	const expectedTuples: Array<{ kind: string; field: string }> = [
		{ kind: 'list_count', field: `${unitPrefix}.steps` },
		...Array.from({ length: Math.min(totalSteps, SPEC_RECIPE_LIMITS.listItems) }, (_, j) => ({
			kind: 'string_bytes', field: `${unitPrefix}.steps[${j}].detail`,
		})),
		{ kind: 'recipe_bytes', field: unitPrefix },
	];
	const expectedKeys = new Set(expectedTuples.map(x => `${x.kind}|${unit.id}|${x.field}`));
	assert.equal(expectedKeys.size, expectedTuples.length, 'expected tuples themselves are unique');
	for (const k of keys) {
		assert.ok(expectedKeys.has(k), `returned issue ${k} belongs to exact expected overflow set`);
	}
	assert.equal(m.issues.length + m.omitted, expectedKeys.size, `issues (${m.issues.length}) + omitted (${m.omitted}) must equal total unique overflow count ${expectedKeys.size}`);
});

test('G: verifyCapacityEdits bridge enforces exact slot ids, per-slot UTF-8/JSON-escaped byte caps and binding digests', () => {
	const root = mkdtempSync(join(tmpdir(), 'spec-matrix-g-'));
	try {
		const f = makeAdaptiveSpec(join(root, 'fixture'));
		const c = ordinaryCompactFixture();
		const bdir = join(root, 'claims-edit-verify');
		const scope = runtimeDigest({ mode: 'projection', source: c.source });
		const m = measureSpecProposal(c.overPlan, {
			parameters: Type.Object(ordinaryFields, { additionalProperties: false }),
			policy: { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: c.source, specRecovery: f.workflow.specRecoveryPolicy },
			ledger: f.ledger,
		});
		if (m.kind !== 'capacity') throw new Error(`expected capacity measurement, got ${JSON.stringify(m)}`);
		const baseDraft = m.draft;
		if (!baseDraft || baseDraft.editMode !== 'capacity-edits' || !baseDraft.allowedEdits || baseDraft.allowedEdits.length !== 1) {
			throw new Error(`expected single-slot edit draft, got ${JSON.stringify(baseDraft)}`);
		}
		const allowed = baseDraft.allowedEdits;
		// Use maxBytes = 300 (< global stringBytes 1024) so per-slot byte checks are isolated from global decodeRecipe caps.
		const draft = { ...baseDraft, allowedEdits: allowed.map(slot => ({ ...slot, maxBytes: 300 })) };

		const runId = 'run-edit-verify-g';
		const operationId = 'op-plan-edit-g';
		const bridgePath = join(SCRIPTS_DIR, 'spec-correction-claim.mjs');
		const runClaimBridge = (input: Record<string, unknown>): Record<string, unknown> => {
			const res = spawnSync(process.execPath, [bridgePath], { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
			assert.equal(res.status, 0, `bridge stderr: ${res.stderr}`);
			return JSON.parse(res.stdout) as Record<string, unknown>;
		};

		const claimed = runClaimBridge({
			op: 'capacity-claim', directory: bdir, runId, operationId, scope, state: 'available',
			issues: m.issues,
			budget: { calls: 5, tokens: 100000, requiredTokens: 1000, remainingMs: 600000, requiredMs: 10000 },
			draft, policyDigest: scope, recoveryDigest: f.workflow.specRecoveryPolicy.digest,
		});
		assert.equal(claimed.action, 'correct', `claim failed: ${JSON.stringify(claimed)}`);
		const claimId = String(claimed.claimId);
		const sidecarPath = join(bdir, `spec-recovery-${claimId}.json`);
		assert.ok(existsSync(join(bdir, `spec-correction-${claimId}`)), 'bare durable claim exists on disk');
		assert.ok(existsSync(sidecarPath), 'sidecar record exists on disk');
		assert.equal(statSync(sidecarPath).mode & 0o777, 0o600, 'sidecar is mode 0600');

		const baseVerify: Record<string, unknown> = {
			op: 'verify', editMode: 'capacity-edits', directory: bdir, runId, operationId, scope, claimId,
			policyDigest: scope, recoveryDigest: f.workflow.specRecoveryPolicy.digest, source: c.source,
		};
		const slotId = allowed[0]!.id;
		const goodText = c.recEnOk.steps[0]!.detail;

		const ok = runClaimBridge({ ...baseVerify, edits: [{ id: slotId, text: goodText }] });
		assert.equal(ok.ok, true, `valid slot edit must verify: ${JSON.stringify(ok)}`);
		assert.equal(ok.partitionChildCount, 0);
		const rebuilt = JSON.parse(String(ok.canonical)) as { slices: unknown; design: { spans: unknown; recipes: unknown[] } };
		assert.equal(canonical(rebuilt.slices), canonical(c.slices), 'slices rebuilt from sidecar canonical');
		assert.equal(canonical(rebuilt.design.spans), canonical(c.spans), 'spans rebuilt from sidecar canonical');
		assert.equal(canonical(rebuilt.design.recipes[0]), canonical(c.recFr), 'unaffected sibling canonical-identical');
		const expectedEn = { ...c.recEnOver, steps: [{ ...c.recEnOver.steps[0]!, detail: goodText }] };
		assert.equal(canonical(rebuilt.design.recipes[1]), canonical(expectedEn), 'only listed detail spliced into affected recipe');

		// Boundary positives at exactly maxBytes (300 UTF-8 bytes).
		assert.equal(runClaimBridge({ ...baseVerify, edits: [{ id: slotId, text: 'a'.repeat(300) }] }).ok, true, 'exact 300 UTF-8 bytes accepted');
		assert.equal(runClaimBridge({ ...baseVerify, edits: [{ id: slotId, text: 'é'.repeat(150) }] }).ok, true, 'exact 300 multi-byte UTF-8 bytes accepted');

		const badEdits: Array<{ name: string; edits: unknown }> = [
			{ name: '301 raw UTF-8 bytes (> maxBytes 300, < global 1024 cap)', edits: [{ id: slotId, text: 'a'.repeat(301) }] },
			{ name: '301 multi-byte UTF-8 bytes', edits: [{ id: slotId, text: `${'é'.repeat(150)}a` }] },
			{ name: 'JSON-escape expansion over maxBytes (160 backslashes = 160 raw bytes, 320 JSON bytes)', edits: [{ id: slotId, text: '\\'.repeat(160) }] },
			{ name: 'whitespace-only text', edits: [{ id: slotId, text: '     ' }] },
			{ name: 'control character in text', edits: [{ id: slotId, text: 'Set\u0007English' }] },
			{ name: 'code fence in text', edits: [{ id: slotId, text: 'Set ```js English' }] },
			{ name: 'missing slot id (empty array)', edits: [] },
			{ name: 'wrong unknown slot id', edits: [{ id: slotId + 99, text: goodText }] },
			{ name: 'duplicate/oversized edit count with duplicate id', edits: [{ id: slotId, text: goodText }, { id: slotId, text: goodText }] },
			{ name: 'extra key on edit entry', edits: [{ id: slotId, text: goodText, path: 'design.recipes[0]' }] },
			{ name: 'negative integer id', edits: [{ id: -1, text: goodText }] },
			{ name: 'non-integer string id', edits: [{ id: String(slotId), text: goodText }] },
			{ name: 'edits not an array', edits: { id: slotId, text: goodText } },
		];
		for (const tc of badEdits) {
			const v = runClaimBridge({ ...baseVerify, edits: tc.edits });
			assert.equal(v.ok, false, `${tc.name} must be rejected`);
			assert.equal(v.code, 'SPEC_CORRECTION_EXHAUSTED', `${tc.name} returns SPEC_CORRECTION_EXHAUSTED`);
		}

		// Cannot mix proposal and capacity-edits on the same verify call.
		const mixed = runClaimBridge({ ...baseVerify, edits: [{ id: slotId, text: goodText }], proposal: c.okPlan });
		assert.equal(mixed.ok, false);
		assert.equal(mixed.code, 'SPEC_CORRECTION_EXHAUSTED');

		// Binding digest mismatches fail closed with SPEC_BINDING_STALE.
		for (const badBind of [
			{ policyDigest: runtimeDigest('other-policy-digest') },
			{ recoveryDigest: runtimeDigest('other-recovery-digest') },
			{ claimId: '0'.repeat(64) },
		]) {
			const v = runClaimBridge({ ...baseVerify, ...badBind, edits: [{ id: slotId, text: goodText }] });
			assert.equal(v.ok, false);
			assert.equal(v.code, 'SPEC_BINDING_STALE');
		}

		// Tampered source cannot pass frozen span/source compile verification.
		const badSource = runClaimBridge({ ...baseVerify, source: 'Completely different source bytes for another task.', edits: [{ id: slotId, text: goodText }] });
		assert.equal(badSource.ok, false, 'tampered source must fail verification');

		// Sanity: original valid request still verifies after all negative attempts (read-only verify).
		assert.equal(runClaimBridge({ ...baseVerify, edits: [{ id: slotId, text: goodText }] }).ok, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('H: ordinary non-edit bridge verify enforces unaffectedCanonical recipe bytes, slices and spans', () => {
	const root = mkdtempSync(join(tmpdir(), 'spec-matrix-h-'));
	try {
		const f = makeAdaptiveSpec(join(root, 'fixture'));
		const c = ordinaryCompactFixture();
		const bdir = join(root, 'claims-compact-verify');
		const scope = runtimeDigest({ mode: 'projection', source: c.source });
		// Overflow ONLY a suggested decision choice on recipe index 1 so measureSpecProposal selects
		// the topology-compact full-plan replacement draft (editMode undefined), not capacity-edits.
		const overPlan = structuredClone(c.okPlan);
		overPlan.design.recipes[1]!.decisions = [{ choice: 'x'.repeat(1400), basis: 'convention', strength: 'suggested' }];
		const m = measureSpecProposal(overPlan, {
			parameters: Type.Object(ordinaryFields, { additionalProperties: false }),
			policy: { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: c.source, specRecovery: f.workflow.specRecoveryPolicy },
			ledger: f.ledger,
		});
		if (m.kind !== 'capacity') throw new Error(`expected compact capacity measurement, got ${JSON.stringify(m)}`);
		assert.equal(m.draft.mode, 'ordinary');
		assert.equal(m.draft.editMode, undefined, 'suggested decision overflow selects non-edit compact draft');
		assert.ok(m.draft.unaffectedCanonical && Object.hasOwn(m.draft.unaffectedCanonical, 'r:0'), 'draft pins unaffected recipe r:0');

		const runId = 'run-compact-verify-h';
		const operationId = 'op-plan-compact-h';
		const bridgePath = join(SCRIPTS_DIR, 'spec-correction-claim.mjs');
		const runClaimBridge = (input: Record<string, unknown>): Record<string, unknown> => {
			const res = spawnSync(process.execPath, [bridgePath], { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
			assert.equal(res.status, 0, `bridge stderr: ${res.stderr}`);
			return JSON.parse(res.stdout) as Record<string, unknown>;
		};
		const claimed = runClaimBridge({
			op: 'capacity-claim', directory: bdir, runId, operationId, scope, state: 'available',
			issues: m.issues,
			budget: { calls: 5, tokens: 100000, requiredTokens: 1000, remainingMs: 600000, requiredMs: 10000 },
			draft: m.draft, policyDigest: scope, recoveryDigest: f.workflow.specRecoveryPolicy.digest,
		});
		assert.equal(claimed.action, 'correct', `claim failed: ${JSON.stringify(claimed)}`);
		const claimId = String(claimed.claimId);
		const baseVerify: Record<string, unknown> = {
			op: 'verify', directory: bdir, runId, operationId, scope, claimId,
			policyDigest: scope, recoveryDigest: f.workflow.specRecoveryPolicy.digest, source: c.source,
		};

		// Positive control: valid compact replacement with unaffected sibling r:0 preserved verifies.
		const ok = runClaimBridge({ ...baseVerify, proposal: c.okPlan });
		assert.equal(ok.ok, true, `valid ordinary compact proposal must verify: ${JSON.stringify(ok)}`);
		assert.equal(ok.partitionChildCount, 0);

		// Unaffected sibling recipe detail edit is semantically valid and passes decodeRecipe,
		// so rejection must come from unaffectedCanonical byte binding (SPEC_AUTHORITY_CONFLICT).
		const badSibDetail = structuredClone(c.okPlan);
		badSibDetail.design.recipes[0]!.steps[0]!.detail = 'Set default label locale to de instead.';
		const rSib = runClaimBridge({ ...baseVerify, proposal: badSibDetail });
		assert.equal(rSib.ok, false, `unaffected sibling detail change must fail: ${JSON.stringify(rSib)}`);
		assert.equal(rSib.code, 'SPEC_AUTHORITY_CONFLICT');

		const badSlice = structuredClone(c.okPlan);
		badSlice.slices[0]!.name = 'Changed slice name';
		const rSlice = runClaimBridge({ ...baseVerify, proposal: badSlice });
		assert.equal(rSlice.ok, false);
		assert.equal(rSlice.code, 'SPEC_AUTHORITY_CONFLICT');

		const badSpan = structuredClone(c.okPlan);
		badSpan.design.spans[0]!.start += 1;
		const rSpan = runClaimBridge({ ...baseVerify, proposal: badSpan });
		assert.equal(rSpan.ok, false);
		assert.equal(rSpan.code, 'SPEC_AUTHORITY_CONFLICT');

		const extraRecipe = structuredClone(c.okPlan);
		extraRecipe.design.recipes.push(structuredClone(c.recFr));
		const rCount = runClaimBridge({ ...baseVerify, proposal: extraRecipe });
		assert.equal(rCount.ok, false);
		assert.equal(rCount.code, 'SPEC_REFERENCE_INVALID');

		// Verify is read-only: valid proposal still verifies after negatives.
		assert.equal(runClaimBridge({ ...baseVerify, proposal: c.okPlan }).ok, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// Late adversarial review remediation (del_mye6hmwu_qivf Finding 2):
// 1) bridge stdout over pipe must arrive intact above the 64 KiB pipe buffer;
// 2) retained planner answer (canonical rebuilt / content['answer']) must never exceed
//    the 128 KiB RuntimeContentStore read limit used by previewOrdinary/previewV1/compileRetained.
// ---------------------------------------------------------------------------

function makeSizedOrdinaryPlan(count: number, unaffectedTargetBytes: number, overflow: 'detail' | 'decision') {
	const base = ordinaryCompactFixture();
	const slices: Array<{ id: string; name: string; task: string; ownedPaths: string[] }> = [];
	const spans: Array<{ id: string; start: number; end: number; shared: boolean }> = [];
	const okRecipes: Array<Record<string, unknown>> = [];
	const overRecipes: Array<Record<string, unknown>> = [];
	let cursor = 0;
	let source = '';
	for (let i = 0; i < count; i++) {
		const id = `u${i}`;
		const part = `Section ${id}: configure component ${id} for the service.\n`;
		const start = cursor;
		const end = start + Buffer.byteLength(part, 'utf8');
		cursor = end;
		source += part;
		slices.push({ id, name: `Component ${id}`, task: part.trim(), ownedPaths: [`file-${id}.txt`] });
		spans.push({ id, start, end, shared: false });
		const last = i === count - 1;
		const baseRecipe: Record<string, unknown> = {
			...structuredClone(base.recFr),
			unitId: id,
			obligations: [id],
			artifacts: [{ path: `file-${id}.txt`, action: 'modify', symbol: 'label' }],
			steps: [{ op: 'configure', target: 0, detail: `Configure component ${id} with default settings.` }],
		};
		if (!last) {
			const steps = baseRecipe.steps as Array<{ op: string; target: number; detail: string }>;
			while (Buffer.byteLength(canonical(baseRecipe), 'utf8') < unaffectedTargetBytes - 96) {
				const sizeNow = Buffer.byteLength(canonical(baseRecipe), 'utf8');
				const detailLen = Math.min(860, Math.max(16, unaffectedTargetBytes - sizeNow - 44));
				const detail = `Step for ${id} `.padEnd(detailLen, 'a');
				steps.push({ op: 'configure', target: 0, detail });
			}
			const size = Buffer.byteLength(canonical(baseRecipe), 'utf8');
			assert.ok(size > unaffectedTargetBytes - 96 && size <= unaffectedTargetBytes && size < SPEC_RECIPE_LIMITS.recipeBytes - 200, `unaffected recipe ${id} size ${size} in bounds`);
			okRecipes.push(baseRecipe);
			overRecipes.push(structuredClone(baseRecipe));
		} else {
			okRecipes.push(baseRecipe);
			const over = structuredClone(baseRecipe);
			if (overflow === 'detail') {
				(over.steps as Array<{ detail: string }>)[0]!.detail = 'x'.repeat(1500);
			} else {
				(over.decisions as Array<{ choice: string }>)[0]!.choice = 'x'.repeat(1500);
			}
			overRecipes.push(over);
		}
	}
	const overPlan = { slices, design: { spans, recipes: overRecipes } };
	const okPlan = { slices, design: { spans, recipes: okRecipes } };
	return { source, slices, spans, overPlan, okPlan };
}

function measureOrdinaryForPlan(plan: { source: string } & Record<string, unknown>, recoveryPolicy: unknown) {
	const measured = measureSpecProposal(plan, {
		parameters: Type.Object(ordinaryFields, { additionalProperties: false }),
		policy: { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: plan.source, specRecovery: recoveryPolicy },
	});
	if (measured.kind !== 'capacity') throw new Error(`expected capacity measurement, got ${JSON.stringify(measured)}`);
	return measured;
}

test('I: capacity-edits bridge returns intact >64 KiB canonical over pipe and rejects >128 KiB canonical', () => {
	const root = mkdtempSync(join(tmpdir(), 'spec-matrix-i-'));
	try {
		const f = makeAdaptiveSpec(join(root, 'fixture'));
		const policy = f.workflow.specRecoveryPolicy;
		const bridgePath = join(SCRIPTS_DIR, 'spec-correction-claim.mjs');

		// Part 1: rebuilt canonical ~93 KB (> 65536 pipe buffer, < 131072 read cap) must arrive complete.
		const planA = makeSizedOrdinaryPlan(17, 5600, 'detail');
		const mA = measureOrdinaryForPlan(planA.overPlan, policy);
		if (!mA.draft || mA.draft.editMode !== 'capacity-edits' || mA.draft.allowedEdits?.length !== 1) {
			throw new Error(`expected single-slot capacity-edits draft for planA, got ${JSON.stringify(mA.draft)}`);
		}
		const scopeA = runtimeDigest({ mode: 'branch', source: planA.source });
		const bdirA = join(root, 'claims-i-a');
		const runA = 'run-bridge-i-a';
		const opA = 'op-plan-i-a';
		const claimA = spawnSync(process.execPath, [bridgePath], {
			input: JSON.stringify({
				op: 'capacity-claim', directory: bdirA, runId: runA, operationId: opA, scope: scopeA, state: 'available',
				issues: mA.issues, budget: { calls: 5, tokens: 100000, requiredTokens: 1000, remainingMs: 600000, requiredMs: 10000 },
				draft: mA.draft, policyDigest: scopeA, recoveryDigest: policy.digest,
			}),
			encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
		});
		assert.equal(claimA.status, 0, `claimA stderr: ${claimA.stderr}`);
		const claimADoc = JSON.parse(claimA.stdout) as { action: string; claimId?: string };
		assert.equal(claimADoc.action, 'correct', `planA claim failed: ${claimA.stdout}`);
		const editText = 'Configure component u16 cleanly.';
		const verifyA = spawnSync(process.execPath, [bridgePath], {
			input: JSON.stringify({
				op: 'verify', editMode: 'capacity-edits', directory: bdirA, runId: runA, operationId: opA, scope: scopeA,
				claimId: claimADoc.claimId, policyDigest: scopeA, recoveryDigest: policy.digest, source: planA.source,
				edits: [{ id: mA.draft.allowedEdits[0]!.id, text: editText }],
			}),
			encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
		});
		assert.equal(verifyA.status, 0, `verifyA stderr: ${verifyA.stderr}`);
		assert.ok(Buffer.byteLength(verifyA.stdout, 'utf8') > 65536, `bridge stdout must exceed 64 KiB pipe buffer to exercise pipe drain, got ${Buffer.byteLength(verifyA.stdout, 'utf8')}`);
		const okA = JSON.parse(verifyA.stdout) as { ok: boolean; canonical?: string; partitionChildCount?: number };
		assert.equal(okA.ok, true, 'planA large canonical edit must verify');
		const canonicalBytesA = Buffer.byteLength(String(okA.canonical), 'utf8');
		assert.ok(canonicalBytesA > 65536 && canonicalBytesA < 131072, `planA canonical bytes ${canonicalBytesA} between 64 KiB and 128 KiB`);
		const parsedA = JSON.parse(String(okA.canonical)) as { design: { recipes: Array<{ steps: Array<{ detail: string }> }> } };
		assert.equal(parsedA.design.recipes[16]!.steps[0]!.detail, editText, 'spliced detail intact inside >64 KiB canonical');
		assert.equal(canonical(parsedA), okA.canonical, 'canonical payload byte-exact and complete (not pipe-truncated)');

		// Also verify a Python pipe reader (broker run_spec_bridge transport) receives all bytes with exit 0.
		const pyRead = spawnSync('python3', ['-c',
			'import json, subprocess, sys\n'
			+ 'p = subprocess.run([sys.argv[1], sys.argv[2]], input=sys.argv[3].encode("utf-8"), capture_output=True)\n'
			+ 'doc = json.loads(p.stdout.decode("utf-8"))\n'
			+ 'print(p.returncode, len(p.stdout), len(doc["canonical"].encode("utf-8")) if doc.get("canonical") else -1)\n',
			process.execPath, bridgePath, JSON.stringify({
				op: 'verify', editMode: 'capacity-edits', directory: bdirA, runId: runA, operationId: opA, scope: scopeA,
				claimId: claimADoc.claimId, policyDigest: scopeA, recoveryDigest: policy.digest, source: planA.source,
				edits: [{ id: mA.draft.allowedEdits[0]!.id, text: editText }],
			}),
		], { encoding: 'utf8' });
		assert.equal(pyRead.status, 0, `pyRead stderr: ${pyRead.stderr}`);
		const [pyRc, pyStdoutLen, pyCanonicalLen] = pyRead.stdout.trim().split(/\s+/).map(Number);
		assert.equal(pyRc, 0, 'python subprocess reader exit 0');
		assert.ok(pyStdoutLen! > 65536 && pyCanonicalLen === canonicalBytesA, `python reader got stdout=${pyStdoutLen} canonical=${pyCanonicalLen}, expected canonical=${canonicalBytesA}`);

		// Part 2: rebuilt canonical > 128 KiB (131072) must be refused by bridge verifyCapacityEdits.
		const planB = makeSizedOrdinaryPlan(28, 5600, 'detail');
		const mB = measureOrdinaryForPlan(planB.overPlan, policy);
		if (!mB.draft || mB.draft.editMode !== 'capacity-edits' || mB.draft.allowedEdits?.length !== 1) {
			throw new Error(`expected single-slot capacity-edits draft for planB, got ${JSON.stringify(mB.draft)}`);
		}
		const scopeB = runtimeDigest({ mode: 'branch', source: planB.source });
		const bdirB = join(root, 'claims-i-b');
		const runB = 'run-bridge-i-b';
		const opB = 'op-plan-i-b';
		const claimB = spawnSync(process.execPath, [bridgePath], {
			input: JSON.stringify({
				op: 'capacity-claim', directory: bdirB, runId: runB, operationId: opB, scope: scopeB, state: 'available',
				issues: mB.issues, budget: { calls: 5, tokens: 100000, requiredTokens: 1000, remainingMs: 600000, requiredMs: 10000 },
				draft: mB.draft, policyDigest: scopeB, recoveryDigest: policy.digest,
			}),
			encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
		});
		assert.equal(claimB.status, 0, `claimB stderr: ${claimB.stderr}`);
		const claimBDoc = JSON.parse(claimB.stdout) as { action: string; claimId?: string };
		assert.equal(claimBDoc.action, 'correct', `planB claim failed: ${claimB.stdout}`);
		const verifyB = spawnSync(process.execPath, [bridgePath], {
			input: JSON.stringify({
				op: 'verify', editMode: 'capacity-edits', directory: bdirB, runId: runB, operationId: opB, scope: scopeB,
				claimId: claimBDoc.claimId, policyDigest: scopeB, recoveryDigest: policy.digest, source: planB.source,
				edits: [{ id: mB.draft.allowedEdits[0]!.id, text: editText }],
			}),
			encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
		});
		assert.equal(verifyB.status, 0, `verifyB stderr: ${verifyB.stderr}`);
		assert.ok(Buffer.byteLength(verifyB.stdout, 'utf8') < 4096, `verifyB refusal must be a small complete JSON payload, got ${Buffer.byteLength(verifyB.stdout, 'utf8')} bytes`);
		const okB = JSON.parse(verifyB.stdout) as { ok: boolean; code?: string };
		assert.equal(okB.ok, false, 'canonical exceeding 128 KiB read limit must not be accepted');
		assert.equal(okB.code, 'SPEC_CORRECTION_EXHAUSTED', `expected SPEC_CORRECTION_EXHAUSTED, got ${JSON.stringify(okB)}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('J: broker end-to-end over bridge pipe settles >64 KiB <128 KiB edit recovery and fails >128 KiB non-edit recovery closed', (t) => {
	const root = makeTempRoot(t, 'spec-matrix-j-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const policy = f.workflow.specRecoveryPolicy;

	// J1: edit-turn recovery whose rebuilt canonical is ~93 KB (above 64 KiB pipe buffer, below 128 KiB cap)
	// must succeed end-to-end through vm_broker.py -> spec-correction-claim.mjs pipe and return full canonical answer.
	const planA = makeSizedOrdinaryPlan(17, 5600, 'detail');
	const mA = measureOrdinaryForPlan(planA.overPlan, policy);
	const editText = 'Configure component u16 cleanly.';
	const expectedA = structuredClone(planA.okPlan) as { slices: unknown; design: { spans: unknown; recipes: Array<Record<string, unknown>> } };
	(expectedA.design.recipes[16]!.steps as Array<{ detail: string }>)[0]!.detail = editText;
	const canonicalA = canonical(expectedA);
	assert.ok(Buffer.byteLength(canonicalA, 'utf8') > 65536 && Buffer.byteLength(canonicalA, 'utf8') < 131072, `expected J1 canonical in (64KiB, 128KiB), got ${Buffer.byteLength(canonicalA, 'utf8')}`);

	const claimsA = join(root, 'claims-j1');
	const scopeA = runtimeDigest({ mode: 'branch', source: planA.source });
	const workflowA = {
		version: 1, graph: 'build', inputBudget: 600000, implementationSpecVersion: 1,
		specificationSource: planA.source, specRecoveryPolicy: policy,
		specificationCorrection: { directory: claimsA, runId: 'run-j1-ord', operationId: 'op-j1-ord', scope: scopeA },
	};
	const r1 = runDriver({
		root: join(root, 'run-j1'), workflow: workflowA,
		sequence: [submitPlan(planA.overPlan), submitPlan({ edits: [{ id: mA.draft!.allowedEdits![0]!.id, text: editText }] })],
		sourceText: planA.source, claimsDir: claimsA,
	});
	assert.equal(r1.error, null, `J1 large edit-splice recovery must succeed over pipe: error=${r1.error} settlement=${r1.settlementCode} sends=${r1.sends}`);
	assert.equal(r1.settlementCode, null);
	assert.ok(r1.result, 'J1 broker returned retained plan');
	assert.equal(r1.sends, 2, 'J1 exactly 2 model sends');
	const answerBytes1 = Buffer.byteLength(r1.result!.answer, 'utf8');
	assert.ok(answerBytes1 > 65536 && answerBytes1 < 131072, `J1 retained answer byte length ${answerBytes1} in (64 KiB, 128 KiB)`);
	assert.equal(r1.result!.answer, canonicalA, 'J1 retained answer equals full rebuilt canonical with zero pipe truncation');
	assert.equal(canonical(JSON.parse(r1.result!.answer)), canonicalA, 'J1 retained answer round-trips JSON and canonical form');

	// J2: non-edit compact repair whose retained content['answer'] exceeds 128 KiB read limit must fail closed permanently.
	const planC = makeSizedOrdinaryPlan(25, 5600, 'decision');
	const mC = measureOrdinaryForPlan(planC.overPlan, policy);
	assert.notEqual(mC.draft?.editMode, 'capacity-edits', 'decisions overflow must use non-edit compact recovery');
	const okCJson = JSON.stringify(planC.okPlan);
	assert.ok(Buffer.byteLength(okCJson, 'utf8') > 131072, `J2 okPlan JSON must exceed 131072 bytes, got ${Buffer.byteLength(okCJson, 'utf8')}`);

	const claimsC = join(root, 'claims-j2');
	const scopeC = runtimeDigest({ mode: 'branch', source: planC.source });
	const workflowC = {
		version: 1, graph: 'build', inputBudget: 600000, implementationSpecVersion: 1,
		specificationSource: planC.source, specRecoveryPolicy: policy,
		specificationCorrection: { directory: claimsC, runId: 'run-j2-ord', operationId: 'op-j2-ord', scope: scopeC },
	};
	const r2 = runDriver({
		root: join(root, 'run-j2'), workflow: workflowC,
		sequence: [submitPlan(planC.overPlan), submitPlan(planC.okPlan)],
		sourceText: planC.source, claimsDir: claimsC,
	});
	assert.equal(r2.error, 'SPEC_CORRECTION_EXHAUSTED', `J2 oversized non-edit answer must fail with SPEC_CORRECTION_EXHAUSTED, got error=${r2.error} sends=${r2.sends}`);
	assert.equal(r2.settlementCode, 'spec.correction-exhausted', 'J2 vm_diagnostic settlement code');
	assert.equal(r2.providerFailure, false, 'J2 must not be provider failure');
	assert.equal(r2.terminal, true, 'J2 must be terminal (no retry/failover)');
	assert.equal(r2.sends, 2, 'J2 exactly 2 model sends, no third send or FINAL');
	assert.equal(r2.result, null, 'J2 no oversized answer returned');

	// Direct bridge non-edit verify independently enforces the 128 KiB bound (not only the broker guard).
	const bridgePathJ = join(SCRIPTS_DIR, 'spec-correction-claim.mjs');
	const claimCId = runtimeDigest({ runId: 'run-j2-ord', operationId: 'op-j2-ord', scope: scopeC, implementationSpecVersion: 1 });
	const directJ2 = spawnSync(process.execPath, [bridgePathJ], {
		input: JSON.stringify({
			op: 'verify', directory: claimsC, claimId: claimCId, runId: 'run-j2-ord', operationId: 'op-j2-ord', scope: scopeC,
			policyDigest: scopeC, recoveryDigest: policy.digest, proposal: planC.okPlan,
			policy: { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: planC.source, specRecovery: policy },
			source: planC.source,
		}),
		encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
	});
	assert.equal(directJ2.status, 0, `directJ2 bridge stderr: ${directJ2.stderr}`);
	const directJ2Doc = JSON.parse(directJ2.stdout) as { ok: boolean; code?: string };
	assert.equal(directJ2Doc.ok, false, 'direct bridge non-edit verify must refuse >128 KiB proposal');
	assert.equal(directJ2Doc.code, 'SPEC_CORRECTION_EXHAUSTED');

	// J3: broker independently enforces the 128 KiB bound on the canonical string it would retain, even if the
	// bridge process misbehaves and returns ok:true with an oversized canonical (>128 KiB, valid JSON).
	const claimsD = join(root, 'claims-j3');
	const scopeD = runtimeDigest({ mode: 'branch', source: planA.source });
	const workflowD = {
		version: 1, graph: 'build', inputBudget: 600000, implementationSpecVersion: 1,
		specificationSource: planA.source, specRecoveryPolicy: policy,
		specificationCorrection: { directory: claimsD, runId: 'run-j3-ord', operationId: 'op-j3-ord', scope: scopeD },
	};
	const r3 = runDriver({
		root: join(root, 'run-j3'), workflow: workflowD,
		sequence: [submitPlan(planA.overPlan), submitPlan({ edits: [{ id: mA.draft!.allowedEdits![0]!.id, text: editText }] })],
		sourceText: planA.source, claimsDir: claimsD, injectOversizedVerifiedCanonical: true,
	});
	assert.equal(r3.error, 'SPEC_CORRECTION_EXHAUSTED', `J3 broker must refuse oversized bridge canonical: error=${r3.error} sends=${r3.sends}`);
	assert.equal(r3.settlementCode, 'spec.correction-exhausted', 'J3 vm_diagnostic settlement code');
	assert.equal(r3.providerFailure, false, 'J3 must not be provider failure');
	assert.equal(r3.terminal, true, 'J3 must be terminal (no retry/failover)');
	assert.equal(r3.sends, 2, 'J3 exactly 2 model sends, no third send or FINAL');
	assert.equal(r3.result, null, 'J3 no oversized canonical retained');
});
