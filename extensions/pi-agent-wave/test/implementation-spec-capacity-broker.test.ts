import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Type } from 'typebox';
import { BUILD_GRAPH } from '../graph-core.ts';
import { GraphStore } from '../store.ts';
import { classifyFailure, selectModelFallback } from '../retry.ts';
import { canonical, runtimeDigest } from '../lib/runtime-results.ts';
import { measureSpecProposal } from '../lib/implementation-spec/capacity.ts';
import { admitSpecExploration } from '../lib/implementation-spec/correction.ts';
import { validateSpecRecoveryPolicy } from '../lib/implementation-spec/limits.ts';
import { designFields } from '../lib/implementation-spec/contract.ts';
import { ordinaryFields } from '../lib/implementation-spec/ordinary.ts';
import { makeAdaptiveSpec, overflowAdaptiveProposal, toolPolicyFor } from './support/spec-recovery-fixture.ts';

const REPO_ROOT = realpathSync(join(import.meta.dirname, '..', '..', '..'));
const EXT_DIR = join(REPO_ROOT, 'extensions', 'pi-agent-wave');
const DRIVER_PATH = join(EXT_DIR, 'test', 'support', 'spec-capacity-broker-driver.py');
const SCRIPTS_DIR = join(EXT_DIR, 'scripts');
const PARAMS_ADAPTIVE = Type.Object(designFields, { additionalProperties: false });
const PARAMS_ORDINARY = Type.Object(ordinaryFields, { additionalProperties: false });
const DISPOSITIONS = new Set(['not-eligible', 'no-budget', 'claimed', 'corrected', 'exhausted', 'uncertain']);

type Fixture = ReturnType<typeof makeAdaptiveSpec>;
type Workflow = ReturnType<typeof makeAdaptiveSpec>['workflow'];

type AdmissionDecision = {
	canSubmitFinal: boolean;
	canCorrect: boolean;
	allowExploration: boolean;
	reason: string;
};

type SpecDiagRecord = {
	stage?: string;
	reason?: string;
	disposition?: string;
	limit?: number | null;
	actual?: number | null;
	remaining?: Record<string, unknown> | null;
	outcome?: string | null;
	partitions?: number;
};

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
	systemHasUnchangedPreserve: boolean[];
	systemContainsForbiddenMarker: boolean[];
	systemBudgetReserve: boolean[];
	claimFiles: string[];
	claimModes: string[];
	recoveryFiles: string[];
	recoveryModes: string[];
	admissions: Array<{ input: { requestBytes: number; inputBudgetBytes: number; correctionUsed: boolean }; result: AdmissionDecision }>;
	capacityClaims: Array<{ action: string; code: string | null; disposition: string }>;
	specDiag: SpecDiagRecord[];
};

function makeTempRoot(t: TestContext, prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function submitPlan(argumentsValue: unknown) {
	return { tool: 'submit_plan', arguments: argumentsValue };
}

function freshClaimsDir(root: string, label: string): string {
	return join(root, `claims-${label}`);
}

/** Fresh specificationCorrection.directory per independent scope; callers sharing scope pass the same directory explicitly. */
function adaptiveWorkflow(f: Fixture, dir: string, mutate?: (wf: Workflow) => void): Workflow {
	const wf = structuredClone(f.workflow);
	wf.specificationCorrection.directory = dir;
	mutate?.(wf);
	return wf;
}

function runDriver(cfg: Record<string, unknown>, envExtra?: Record<string, string>): DriverOutput {
	const proc = spawnSync('python3', [DRIVER_PATH], {
		input: JSON.stringify(cfg),
		encoding: 'utf8',
		cwd: REPO_ROOT,
		timeout: 120_000,
		maxBuffer: 16 * 1024 * 1024,
		env: envExtra ? { ...process.env, ...envExtra } : process.env,
	});
	assert.equal(proc.status, 0, `driver exited ${proc.status}: ${proc.stderr.slice(-1500)}`);
	const out = JSON.parse(proc.stdout) as DriverOutput;
	assert.equal(out.driverException, null, `driver uncaught ${out.driverException}: ${out.driverTraceback ?? ''}`);
	return out;
}

function runBroker(f: Fixture, root: string, label: string, sequence: unknown[], extra: Record<string, unknown> = {}, wf?: Workflow): DriverOutput {
	const claimsDir = freshClaimsDir(root, label);
	const workflow = wf ?? adaptiveWorkflow(f, claimsDir);
	return runDriver({ root: join(root, `run-${label}`), workflow, sequence, claimsDir, ...extra });
}

function expectedClaimHex(workflow: Workflow): string {
	const c = workflow.specificationCorrection;
	return runtimeDigest({ runId: c.runId, operationId: c.operationId, scope: c.scope, implementationSpecVersion: 1 });
}

function assertSpecDiagWellFormed(r: DriverOutput, forbiddenTokens: string[]): void {
	for (const rec of r.specDiag) {
		assert.ok(rec.disposition && DISPOSITIONS.has(rec.disposition), `unexpected specDiag disposition: ${JSON.stringify(rec)}`);
		assert.ok(typeof rec.stage === 'string' && rec.stage.length > 0);
		assert.ok(rec.limit === null || rec.limit === undefined || (Number.isInteger(rec.limit) && rec.limit >= 0));
		assert.ok(rec.actual === null || rec.actual === undefined || (Number.isInteger(rec.actual) && rec.actual >= 0));
		assert.ok(typeof rec.partitions === 'number' && Number.isInteger(rec.partitions) && rec.partitions >= 0);
		assert.ok(rec.remaining === null || rec.remaining === undefined || typeof rec.remaining === 'object');
	}
	const serialized = JSON.stringify(r.specDiag);
	for (const token of forbiddenTokens) assert.equal(serialized.includes(token), false, `specDiag leaked ${token}`);
}

function assertSuccessfulAdaptiveRecovery(r: DriverOutput, f: Fixture, markerToken: string): void {
	assert.equal(r.error, null, `recovery failed: ${r.error} ${r.settlementCode}`);
	assert.equal(r.settlementCode, null);
	assert.equal(r.terminal, false);
	assert.equal(r.sends, 2);
	assert.equal(r.claimFiles.length, 1);
	assert.deepEqual(r.claimModes, ['0o600']);
	assert.equal(r.recoveryFiles.length, 1);
	assert.deepEqual(r.recoveryModes, ['0o600']);
	assert.equal(r.claimFiles[0], `spec-correction-${expectedClaimHex(f.workflow)}`);
	assert.deepEqual(r.systemHasMeasuredOverflow, [false, true]);
	assert.deepEqual(r.systemHasUnchangedPreserve, [false, true]);
	assert.deepEqual(r.systemContainsForbiddenMarker, [false, false]);
	assert.deepEqual(r.systemBudgetReserve, [false, true]);
	assert.deepEqual(r.capacityClaims, [{ action: 'correct', code: null, disposition: 'claimed' }]);
	assert.equal(r.admissions.length, 2);
	assert.deepEqual(
		{ canSubmitFinal: r.admissions[0]!.result.canSubmitFinal, canCorrect: r.admissions[0]!.result.canCorrect, allowExploration: r.admissions[0]!.result.allowExploration },
		{ canSubmitFinal: true, canCorrect: true, allowExploration: true },
	);
	assert.equal(r.admissions[1]!.result.canCorrect, false);
	assert.equal(r.admissions[1]!.result.reason, 'correction-exhausted');

	assert.ok(r.result && typeof r.result.answer === 'string');
	const answer = JSON.parse(r.result.answer) as { sourceDigest: string; units: Array<{ id: string; recipe: unknown }> };
	assert.equal(answer.sourceDigest, f.proposal.sourceDigest);
	assert.equal(answer.units.length, 2);
	assert.deepEqual(answer.units.map(u => u.id), f.proposal.units.map(u => u.id));
	// FR-4: unaffected sibling recipe is byte-identical after canonical round-trip.
	assert.equal(canonical(answer.units[0]!.recipe), canonical(f.proposal.units[0].recipe));

	assert.ok(r.specDiag.length >= 2, 'expected FR-6 diagnostics on recovery');
	assertSpecDiagWellFormed(r, [markerToken]);
	const claimed = r.specDiag.find(d => d.stage === 'claim' && d.disposition === 'claimed');
	assert.ok(claimed, `missing claimed record: ${JSON.stringify(r.specDiag)}`);
	assert.equal(claimed.reason, 'measured-overflow');
	assert.equal(claimed.limit, 1024);
	assert.ok(typeof claimed.actual === 'number' && claimed.actual > 1024);
	const corrected = r.specDiag.find(d => d.disposition === 'corrected');
	assert.ok(corrected, `missing corrected record: ${JSON.stringify(r.specDiag)}`);
	assert.equal(corrected.stage, 'verify');
	assert.equal(corrected.reason, 'plan-revalidated');
	assert.equal(corrected.partitions, 0, 'compact corrected plan must never partition');
}

function runConcurrentDriver(cfg: Record<string, unknown>): Promise<DriverOutput> {
	return new Promise((resolve, reject) => {
		const child = spawn('python3', [DRIVER_PATH], { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', chunk => { stdout += String(chunk); });
		child.stderr.on('data', chunk => { stderr += String(chunk); });
		child.on('error', reject);
		child.on('close', code => {
			if (code !== 0) {
				reject(new Error(`concurrent driver exited ${code}: ${stderr.slice(-1500)}`));
				return;
			}
			try {
				const parsed = JSON.parse(stdout) as DriverOutput;
				if (parsed.driverException) reject(new Error(`concurrent driver exception ${parsed.driverException}: ${parsed.driverTraceback ?? ''}`));
				else resolve(parsed);
			} catch (error) {
				reject(error);
			}
		});
		child.stdin.end(JSON.stringify(cfg));
	});
}

test('adaptive v2 valid first response settles in one send with zero claims and no extra approval call', (t) => {
	const root = makeTempRoot(t, 'spec-broker-valid-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const r = runBroker(f, root, 'valid', [submitPlan(f.proposal)]);
	assert.equal(r.error, null, `unexpected error: ${r.error} (${r.settlementCode}) ${r.driverTraceback ?? ''}`);
	assert.equal(r.settlementCode, null);
	assert.equal(r.terminal, false);
	assert.equal(r.sends, 1, 'valid final plan must never trigger a second provider/approval call');
	assert.equal(r.claimFiles.length, 0);
	assert.equal(r.recoveryFiles.length, 0);
	assert.deepEqual(r.capacityClaims, []);
	assert.deepEqual(r.systemHasLimitNote, [true]);
	assert.deepEqual(r.systemHasMeasuredOverflow, [false]);
	assert.deepEqual(r.systemBudgetReserve, [false]);
	assert.equal(r.admissions.length, 1);
	assert.equal(r.admissions[0]!.result.canCorrect, true);
	assert.ok(r.result);
	const answer = JSON.parse(r.result.answer) as { sourceDigest: string; units: Array<{ id: string; recipe: unknown }> };
	assert.equal(answer.sourceDigest, f.proposal.sourceDigest);
	assert.equal(answer.units.length, 2);
	assert.equal(canonical(answer.units[1]!.recipe), canonical(f.proposal.units[1].recipe));
});

test('native transport: secret overflow then compact recovers in 2 sends, keeps sibling byte-identical, emits FR-6 diagnostics without marker leak', (t) => {
	const root = makeTempRoot(t, 'spec-broker-native-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const token = 'MARKER_SECRET_7f3a9b';
	const over = overflowAdaptiveProposal(f, token + '-' + 'é'.repeat(700));
	const r = runBroker(f, root, 'native-rec', [submitPlan(over), submitPlan(f.proposal)], {
		transport: 'native', forbiddenMarker: token, captureSpecDiag: true,
	});
	assertSuccessfulAdaptiveRecovery(r, f, token);
});

test('json transport: secret overflow then compact recovers in 2 sends with identical claim, sibling and redaction guarantees', (t) => {
	const root = makeTempRoot(t, 'spec-broker-json-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const token = 'MARKER_SECRET_7f3a9b';
	const over = overflowAdaptiveProposal(f, token + '-' + 'é'.repeat(700));
	const r = runBroker(f, root, 'json-rec', [submitPlan(over), submitPlan(f.proposal)], {
		transport: 'json', forbiddenMarker: token, captureSpecDiag: true,
	});
	assertSuccessfulAdaptiveRecovery(r, f, token);
});

test('ordinary projection marked build: valid-first 1 send and overflow-to-edit-splice 2 sends through real broker verify', (t) => {
	const root = makeTempRoot(t, 'spec-broker-ordinary-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const oSource = 'Use français.';
	const oSlice = { id: 'fr', name: 'Locale', task: oSource, ownedPaths: ['config.json'] };
	const oRecipe = {
		version: 1, unitId: 'fr', kind: 'configuration', obligations: ['locale'],
		artifacts: [{ path: 'config.json', action: 'modify', symbol: 'locale' }], collaborators: [],
		decisions: [{ choice: 'Retain formatting', basis: 'convention', strength: 'suggested' }],
		steps: [{ op: 'configure', target: 0, detail: 'Set locale to fr.' }],
		cases: [{ id: 'fr', input: 'read locale', expect: 'fr' }], exclusions: ['dependency-change'],
		done: { proofRefs: [], predicate: 'existing-review-and-test-gates' },
	};
	const oPlan = { slices: [oSlice], design: { spans: [{ id: 'locale', start: 0, end: Buffer.byteLength(oSource), shared: false }], recipes: [oRecipe] } };
	const oOver = structuredClone(oPlan);
	oOver.design.recipes[0].steps[0].detail = 'é'.repeat(700);
	const oWf = (dir: string): Workflow => ({
		version: 1, graph: 'build', inputBudget: 600000, implementationSpecVersion: 1, specificationSource: oSource,
		specRecoveryPolicy: f.workflow.specRecoveryPolicy,
		specificationCorrection: { directory: dir, runId: 'run-ordinary-broker', operationId: 'op-plan-ord', scope: runtimeDigest('ordinary-broker-scope') },
	});

	const ordinaryPolicy = { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: oSource, specRecovery: f.workflow.specRecoveryPolicy };
	const m = measureSpecProposal(oOver, { parameters: PARAMS_ORDINARY, policy: ordinaryPolicy, ledger: f.ledger });
	assert.equal(m.kind, 'capacity', `ordinary overflow must measure as capacity: ${JSON.stringify(m)}`);

	const validDir = freshClaimsDir(root, 'ord-valid');
	const valid = runDriver({ root: join(root, 'ord-valid-run'), workflow: oWf(validDir), sequence: [submitPlan(oPlan)], sourceText: oSource, claimsDir: validDir });
	assert.equal(valid.error, null, `ordinary valid failed: ${valid.error} ${valid.settlementCode}`);
	assert.equal(valid.sends, 1);
	assert.equal(valid.claimFiles.length, 0);
	assert.ok(valid.result);
	const validAnswer = JSON.parse(valid.result.answer) as { slices: unknown[]; design: { recipes: unknown[] } };
	assert.equal(validAnswer.slices.length, 1);
	assert.equal(canonical(validAnswer.design.recipes[0]), canonical(oRecipe));

	const recDir = freshClaimsDir(root, 'ord-rec');
	const rec = runDriver({
		root: join(root, 'ord-rec-run'), workflow: oWf(recDir), sequence: [submitPlan(oOver), submitPlan({ edits: [{ id: 0, text: 'Set locale to fr.' }] })],
		sourceText: oSource, claimsDir: recDir, captureSpecDiag: true,
	});
	assert.equal(rec.error, null, `ordinary recovery failed: ${rec.error} ${rec.settlementCode}`);
	assert.equal(rec.settlementCode, null);
	assert.equal(rec.sends, 2);
	assert.equal(rec.claimFiles.length, 1);
	assert.deepEqual(rec.claimModes, ['0o600']);
	assert.equal(rec.recoveryFiles.length, 1);
	assert.deepEqual(rec.systemHasMeasuredOverflow, [false, true]);
	assert.ok(rec.result);
	const recAnswer = JSON.parse(rec.result.answer) as { slices: unknown[]; design: { recipes: unknown[] } };
	assert.equal(recAnswer.slices.length, 1);
	assert.equal(canonical(recAnswer.design.recipes[0]), canonical(oRecipe));
	assert.equal(canonical(recAnswer), canonical(oPlan), 'host rebuilt full plan byte-identical from disk draft plus spliced edits');
	assertSpecDiagWellFormed(rec, []);
	assert.ok(rec.specDiag.some(d => d.disposition === 'corrected'));
});

test('ordinary compactable non-edit overflow (suggested decision choice) falls back to compact full-plan replacement in 2 sends', (t) => {
	const root = makeTempRoot(t, 'spec-broker-ord-compact-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const oSource = 'Use français.';
	const oSlice = { id: 'fr', name: 'Locale', task: oSource, ownedPaths: ['config.json'] };
	const oRecipe = {
		version: 1, unitId: 'fr', kind: 'configuration', obligations: ['locale'],
		artifacts: [{ path: 'config.json', action: 'modify', symbol: 'locale' }], collaborators: [],
		decisions: [{ choice: 'Retain formatting', basis: 'convention', strength: 'suggested' }],
		steps: [{ op: 'configure', target: 0, detail: 'Set locale to fr.' }],
		cases: [{ id: 'fr', input: 'read locale', expect: 'fr' }], exclusions: ['dependency-change'],
		done: { proofRefs: [], predicate: 'existing-review-and-test-gates' },
	};
	const oPlan = { slices: [oSlice], design: { spans: [{ id: 'locale', start: 0, end: Buffer.byteLength(oSource), shared: false }], recipes: [oRecipe] } };
	const oOver = structuredClone(oPlan);
	oOver.design.recipes[0].decisions[0].choice = 'x'.repeat(1400);
	const ordinaryPolicy = { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: oSource, specRecovery: f.workflow.specRecoveryPolicy };
	const m = measureSpecProposal(oOver, { parameters: PARAMS_ORDINARY, policy: ordinaryPolicy, ledger: f.ledger });
	assert.equal(m.kind, 'capacity', `expected compact capacity measurement: ${JSON.stringify(m)}`);
	if (m.kind === 'capacity') {
		assert.equal(m.draft.mode, 'ordinary');
		assert.equal(m.draft.editMode, undefined, 'non-edit overflow uses compact draft fallback');
		assert.deepEqual(m.draft.affectedUnitIds, ['r:0']);
	}
	const oWf = (dir: string): Workflow => ({
		version: 1, graph: 'build', inputBudget: 600000, implementationSpecVersion: 1, specificationSource: oSource,
		specRecoveryPolicy: f.workflow.specRecoveryPolicy,
		specificationCorrection: { directory: dir, runId: 'run-ord-compact', operationId: 'op-plan-ord-c', scope: runtimeDigest('ord-compact-scope') },
	});
	const claimsDir = freshClaimsDir(root, 'ord-compact');
	const r = runDriver({
		root: join(root, 'ord-compact-run'), workflow: oWf(claimsDir),
		sequence: [submitPlan(oOver), submitPlan(oPlan)],
		sourceText: oSource, claimsDir, captureSpecDiag: true,
	});
	assert.equal(r.error, null, `ordinary compact fallback failed: ${r.error} ${r.settlementCode}`);
	assert.equal(r.sends, 2);
	assert.equal(r.claimFiles.length, 1);
	assert.equal(r.recoveryFiles.length, 1);
	assert.ok(r.result);
	assert.equal(canonical(JSON.parse(r.result.answer)), canonical(oPlan));
	assertSpecDiagWellFormed(r, []);
});

test('ordinary authority-pinned field overflow blocks pre-claim at 1 send with permanent spec.* failure', (t) => {
	const root = makeTempRoot(t, 'spec-broker-ord-pinned-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const oSource = 'Use français.';
	const oSlice = { id: 'fr', name: 'Locale', task: oSource, ownedPaths: ['config.json'] };
	const oRecipe = {
		version: 1, unitId: 'fr', kind: 'configuration', obligations: ['locale'],
		artifacts: [{ path: 'config.json', action: 'modify', symbol: 'locale' }], collaborators: [],
		decisions: [{ choice: 'Retain formatting', basis: 'convention', strength: 'suggested' }],
		steps: [{ op: 'configure', target: 0, detail: 'Set locale.' }],
		cases: [{ id: 'fr', input: 'read locale', expect: 'fr' }], exclusions: ['é'.repeat(700)],
		done: { proofRefs: [], predicate: 'existing-review-and-test-gates' },
	};
	const over = { slices: [oSlice], design: { spans: [{ id: 'locale', start: 0, end: Buffer.byteLength(oSource), shared: false }], recipes: [oRecipe] } };
	const ordinaryPolicy = { node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: oSource, specRecovery: f.workflow.specRecoveryPolicy };
	const m = measureSpecProposal(over, { parameters: PARAMS_ORDINARY, policy: ordinaryPolicy, ledger: f.ledger });
	assert.equal(m.kind, 'capacity-blocked', `authority-pinned overflow must block pre-claim: ${JSON.stringify(m)}`);
	if (m.kind === 'capacity-blocked') {
		assert.equal(m.specCode, 'SPEC_CAPACITY');
		assert.ok(m.issues.every(i => i.correctable === false));
	}
	const oWf = (dir: string): Workflow => ({
		version: 1, graph: 'build', inputBudget: 600000, implementationSpecVersion: 1, specificationSource: oSource,
		specRecoveryPolicy: f.workflow.specRecoveryPolicy,
		specificationCorrection: { directory: dir, runId: 'run-ord-pinned', operationId: 'op-plan-ord-p', scope: runtimeDigest('ord-pinned-scope') },
	});
	const claimsDir = freshClaimsDir(root, 'ord-pinned');
	const r = runDriver({
		root: join(root, 'ord-pinned-run'), workflow: oWf(claimsDir),
		sequence: [submitPlan(over), submitPlan(over)],
		sourceText: oSource, claimsDir,
	});
	assert.equal(r.sends, 1, `expected 1 send pre-claim, got ${r.sends}`);
	assert.equal(r.claimFiles.length, 0);
	assert.equal(r.error, 'SPEC_CAPACITY');
	assert.equal(r.settlementCode, 'spec.capacity');
	assert.deepEqual(classifyFailure(`VM execution failed: ${r.settlementCode}`), { kind: 'permanent', reason: 'specification-block' });
});

test('multi-dimension string_bytes + recipe_bytes overflow recovers in exactly 2 sends with one claim', (t) => {
	const root = makeTempRoot(t, 'spec-broker-multi-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const multi = structuredClone(f.proposal);
	multi.units[1].recipe.steps[0].detail = 'M1' + 'é'.repeat(700);
	multi.units[1].recipe.steps[1].detail = 'M2' + 'é'.repeat(700);
	multi.units[1].recipe.decisions = Array.from({ length: 6 }, (_, i) => ({ choice: `d${i}-` + 'c'.repeat(980), basis: 'design', strength: 'suggested' }));
	const m = measureSpecProposal(multi, { parameters: PARAMS_ADAPTIVE, policy: toolPolicyFor(f.workflow), ledger: f.ledger });
	assert.equal(m.kind, 'capacity');
	if (m.kind !== 'capacity') return;
	const kinds = new Set(m.issues.map(i => i.kind));
	assert.ok(kinds.has('string_bytes') && kinds.has('recipe_bytes'), `expected both string_bytes and recipe_bytes: ${JSON.stringify([...kinds])}`);
	const r = runBroker(f, root, 'multi', [submitPlan(multi), submitPlan(f.proposal)], { captureSpecDiag: true });
	assert.equal(r.error, null, `multi recovery failed: ${r.error}`);
	assert.equal(r.sends, 2);
	assert.equal(r.claimFiles.length, 1);
	assert.equal(r.recoveryFiles.length, 1);
	assert.deepEqual(r.systemHasMeasuredOverflow, [false, true]);
	assert.ok(r.result);
	assertSpecDiagWellFormed(r, []);
	assert.ok(r.specDiag.some(d => d.disposition === 'corrected' && d.partitions === 0));
});

test('list_count overflow recovers when measured as capacity; non-scope list_count blocks pre-claim at 1 send', (t) => {
	const root = makeTempRoot(t, 'spec-broker-list-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const listP = structuredClone(f.proposal);
	listP.units[1].recipe.exclusions = Array.from({ length: 40 }, (_, i) => `exclusion-${i}-note`);
	const ml = measureSpecProposal(listP, { parameters: PARAMS_ADAPTIVE, policy: toolPolicyFor(f.workflow), ledger: f.ledger });
	assert.equal(ml.kind, 'capacity');
	if (ml.kind === 'capacity') {
		assert.ok(ml.issues.some(i => i.kind === 'list_count' && i.limit === 32 && i.actual === 40));
	}
	const ok = runBroker(f, root, 'list-ok', [submitPlan(listP), submitPlan(f.proposal)], { captureSpecDiag: true });
	assert.equal(ok.error, null, `list_count recovery failed: ${ok.error}`);
	assert.equal(ok.sends, 2);
	assert.equal(ok.claimFiles.length, 1);
	assert.ok(ok.result);
	const listClaim = ok.specDiag.find(d => d.stage === 'claim' && d.disposition === 'claimed');
	assert.ok(listClaim);
	assert.equal(listClaim.limit, 32);
	assert.equal(listClaim.actual, 40);

	// Same list_count field on obligations, but IDs outside ledger scope: capacity-blocked, never size-corrected.
	const badList = structuredClone(f.proposal);
	badList.units[1].recipe.obligations = Array.from({ length: 40 }, (_, i) => `unknown-ob-${i}`);
	const mb = measureSpecProposal(badList, { parameters: PARAMS_ADAPTIVE, policy: toolPolicyFor(f.workflow), ledger: f.ledger });
	assert.equal(mb.kind, 'capacity-blocked');
	if (mb.kind !== 'capacity-blocked') return;
	assert.equal(mb.specCode, 'SPEC_AUTHORITY_CONFLICT');
	const blocked = runBroker(f, root, 'list-blocked', [submitPlan(badList), submitPlan(f.proposal)], { captureSpecDiag: true });
	assert.equal(blocked.sends, 1);
	assert.equal(blocked.error, 'SPEC_AUTHORITY_CONFLICT');
	assert.equal(blocked.settlementCode, 'spec.authority-conflict');
	assert.equal(blocked.terminal, true);
	assert.equal(blocked.result, null);
	assert.equal(blocked.claimFiles.length, 0);
	assert.equal(blocked.recoveryFiles.length, 0);
	assert.ok(blocked.specDiag.some(d => d.disposition === 'not-eligible' && d.reason === 'SPEC_AUTHORITY_CONFLICT'));
	assertSpecDiagWellFormed(blocked, []);
});

test('overflow then still-overflowing attempt stops at exactly 2 sends with terminal SPEC_CORRECTION_EXHAUSTED and no partial plan', (t) => {
	const root = makeTempRoot(t, 'spec-broker-over2-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const token1 = 'FIRST_OVERFLOW_SECRET';
	const token2 = 'SECOND_OVERFLOW_9z';
	const over1 = overflowAdaptiveProposal(f, token1 + '-' + 'é'.repeat(700));
	const over2 = overflowAdaptiveProposal(f, token2 + '-' + 'α'.repeat(800));
	const r = runBroker(f, root, 'over2', [submitPlan(over1), submitPlan(over2)], { forbiddenMarker: token1, captureSpecDiag: true });
	assert.equal(r.sends, 2, 'broker must never send a third provider turn after failed capacity repair');
	assert.equal(r.result, null, 'no partial plan may be accepted');
	assert.equal(r.error, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(r.settlementCode, 'spec.correction-exhausted');
	assert.equal(r.terminal, true);
	assert.equal(r.claimFiles.length, 1, 'allowance is claimed once only');
	assert.deepEqual(r.systemHasMeasuredOverflow, [false, true]);
	assert.deepEqual(r.systemContainsForbiddenMarker, [false, false]);
	assert.ok(r.specDiag.some(d => d.disposition === 'exhausted'));
	assert.equal(r.specDiag.some(d => d.disposition === 'corrected'), false);
	assertSpecDiagWellFormed(r, [token1, token2]);
});

test('overflow then schema-invalid replacement stops at 2 sends without spending a format retry', (t) => {
	const root = makeTempRoot(t, 'spec-broker-badschema-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const token = 'SCHEMA_FAIL_SECRET';
	const over = overflowAdaptiveProposal(f, token + '-' + 'é'.repeat(700));
	const r = runBroker(f, root, 'badschema', [submitPlan(over), submitPlan({ sourceDigest: f.proposal.sourceDigest })], {
		forbiddenMarker: token, captureSpecDiag: true,
	});
	assert.equal(r.sends, 2);
	assert.equal(r.result, null);
	assert.equal(r.error, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(r.settlementCode, 'spec.correction-exhausted');
	assert.equal(r.terminal, true);
	assert.equal(r.claimFiles.length, 1);
	assert.deepEqual(r.systemContainsForbiddenMarker, [false, false]);
	assert.ok(r.specDiag.some(d => d.stage === 'verify' && d.disposition === 'exhausted'));
	assertSpecDiagWellFormed(r, [token]);
});

test('overflow then unauthorized sibling recipe edit is rejected terminally with 2 sends and no plan', (t) => {
	const root = makeTempRoot(t, 'spec-broker-sibedit-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));
	const sibEdit = structuredClone(f.proposal);
	sibEdit.units[0].recipe.steps[0].detail = 'Rewrite sibling timer-red recipe without permission.';
	const r = runBroker(f, root, 'sibedit', [submitPlan(over), submitPlan(sibEdit)], { captureSpecDiag: true });
	assert.equal(r.sends, 2);
	assert.equal(r.result, null);
	assert.match(r.error ?? '', /^SPEC_[A-Z_]+$/);
	assert.equal(r.error, 'SPEC_AUTHORITY_CONFLICT');
	assert.match(r.settlementCode ?? '', /^spec\.[a-z-]+$/);
	assert.equal(r.settlementCode, 'spec.authority-conflict');
	assert.equal(r.terminal, true);
	assert.equal(r.claimFiles.length, 1);
	assert.ok(r.specDiag.some(d => d.disposition === 'exhausted'));
	assert.equal(r.specDiag.some(d => d.disposition === 'corrected'), false);
	assertSpecDiagWellFormed(r, []);
});

test('classifyFailure and selectModelFallback treat all terminal spec.* settlement codes as permanent specification-block', () => {
	const codes = ['spec.capacity', 'spec.correction-exhausted', 'spec.correction-uncertain', 'spec.unsupported-mode', 'spec.binding-stale', 'spec.authority-conflict'];
	const py = [
		'import sys, json',
		`sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
		'import vm_diagnostic as vd',
		`codes = json.loads(${JSON.stringify(JSON.stringify(codes))})`,
		"print(json.dumps([c in vd._SETTLEMENT_CODES.values() and bool(vd.TERMINAL_FAILURE.search('VM execution failed: ' + c)) for c in codes]))",
	].join('\n');
	const checked = JSON.parse(execFileSync('python3', ['-c', py], { encoding: 'utf8' })) as boolean[];
	assert.deepEqual(checked, codes.map(() => true));
	for (const code of codes) {
		const msg = `VM execution failed: ${code}`;
		assert.deepEqual(classifyFailure(msg), { kind: 'permanent', reason: 'specification-block' }, code);
		const fb = selectModelFallback(['openai-codex/gpt-5.6-sol', 'alibaba/qwen4-max'], 0, msg);
		assert.equal(fb.advance, false, `${code} must never advance model chain`);
		assert.equal(fb.model, 'openai-codex/gpt-5.6-sol');
		assert.equal(fb.attempt, 0);
	}
});

test('FR-3 pure admitSpecExploration exact byte/time boundaries and simulated-clock transitions (pure TS arithmetic, no broker)', () => {
	const reqBytes = 5000; // injected exact byte count for pure arithmetic
	const finalBytes = 65536;
	const correctionBytes = 131072;
	const exploreBytes = 32768;
	const base = {
		remainingCalls: 5, requestBytes: reqBytes, correctionUsed: false,
		finalProposalBytes: finalBytes, correctionOverheadBytes: correctionBytes, explorationOverheadBytes: exploreBytes,
	};

	// Exact repair byte boundary.
	const fullRepair = reqBytes + finalBytes + correctionBytes;
	assert.equal(admitSpecExploration({ ...base, remainingMs: 60_000, inputBudgetBytes: fullRepair }).canCorrect, true);
	const oneShortRepair = admitSpecExploration({ ...base, remainingMs: 60_000, inputBudgetBytes: fullRepair - 1 });
	assert.equal(oneShortRepair.canCorrect, false);
	assert.equal(oneShortRepair.canSubmitFinal, true);
	assert.equal(oneShortRepair.reason, 'reduced-headroom');

	// Exact exploration byte and time boundaries.
	const fullExplore = fullRepair + exploreBytes;
	const exactExplore = admitSpecExploration({ ...base, remainingMs: 55_000, inputBudgetBytes: fullExplore });
	assert.deepEqual({ allow: exactExplore.allowExploration, reason: exactExplore.reason }, { allow: true, reason: 'reserved' });
	assert.equal(admitSpecExploration({ ...base, remainingMs: 55_000, inputBudgetBytes: fullExplore - 1 }).allowExploration, false);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 54_999, inputBudgetBytes: fullExplore }).allowExploration, false);

	// Exact final-only byte and time boundaries.
	const fullFinal = reqBytes + finalBytes;
	const exactFinal = admitSpecExploration({ ...base, remainingMs: 25_000, inputBudgetBytes: fullFinal });
	assert.deepEqual({ canSubmitFinal: exactFinal.canSubmitFinal, canCorrect: exactFinal.canCorrect, reason: exactFinal.reason },
		{ canSubmitFinal: true, canCorrect: false, reason: 'reduced-headroom' });
	const underFinal = admitSpecExploration({ ...base, remainingMs: 25_000, inputBudgetBytes: fullFinal - 1 });
	assert.deepEqual({ canSubmitFinal: underFinal.canSubmitFinal, reason: underFinal.reason },
		{ canSubmitFinal: false, reason: 'final-budget-insufficient' });
	assert.equal(admitSpecExploration({ ...base, remainingMs: 24_999, inputBudgetBytes: fullFinal }).canSubmitFinal, false);

	// Simulated monotonic clock advancing 7s per simulated optional read (pure arithmetic, never host clock or sleeps).
	let simulatedNow = 1_000_000;
	const deadline = simulatedNow + 60_000;
	const remainingAtClock = () => deadline - simulatedNow;
	assert.equal(admitSpecExploration({ ...base, remainingMs: remainingAtClock(), inputBudgetBytes: fullExplore }).reason, 'reserved');
	simulatedNow += 7_000; // one simulated optional read
	const afterOne = admitSpecExploration({ ...base, remainingMs: remainingAtClock(), inputBudgetBytes: fullExplore });
	assert.deepEqual({ allow: afterOne.allowExploration, canCorrect: afterOne.canCorrect, reason: afterOne.reason },
		{ allow: false, canCorrect: true, reason: 'reduced-headroom' });
	for (let i = 0; i < 4; i++) simulatedNow += 7_000; // 5 simulated reads total: 35s elapsed, 25s remaining
	const atFinalOnly = admitSpecExploration({ ...base, remainingMs: remainingAtClock(), inputBudgetBytes: fullExplore });
	assert.deepEqual({ canSubmitFinal: atFinalOnly.canSubmitFinal, canCorrect: atFinalOnly.canCorrect, reason: atFinalOnly.reason },
		{ canSubmitFinal: true, canCorrect: false, reason: 'reduced-headroom' });
	simulatedNow += 7_000; // 6th simulated read: 42s elapsed, 18s remaining
	const exhaustedTime = admitSpecExploration({ ...base, remainingMs: remainingAtClock(), inputBudgetBytes: fullExplore });
	assert.deepEqual({ canSubmitFinal: exhaustedTime.canSubmitFinal, reason: exhaustedTime.reason },
		{ canSubmitFinal: false, reason: 'final-budget-insufficient' });
});

test('FR-3 broker admission: inputBudget one byte short of final fit refuses with SPEC_CAPACITY at 0 sends and 0 claims', (t) => {
	const root = makeTempRoot(t, 'spec-broker-nobudget-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const probeDir = freshClaimsDir(root, 'budget-probe');
	const probe = runDriver({
		root: join(root, 'budget-probe-run'), workflow: adaptiveWorkflow(f, probeDir, wf => { wf.inputBudget = 600_000; }),
		sequence: [submitPlan(f.proposal)], claimsDir: probeDir,
	});
	assert.equal(probe.error, null);
	const reqBytes = probe.admissions[0]!.input.requestBytes;
	assert.ok(Number.isSafeInteger(reqBytes) && reqBytes > 0);

	// Broker computes req_bytes before appending the budget-reserve note, so reqBytes is exact here too.
	const claimsDir = freshClaimsDir(root, 'insufficient');
	const workflow = adaptiveWorkflow(f, claimsDir, wf => { wf.inputBudget = reqBytes + 65_535; });
	const r = runDriver({
		root: join(root, 'insufficient-run'), workflow, sequence: [submitPlan(overflowAdaptiveProposal(f, 'é'.repeat(700))), submitPlan(f.proposal)],
		claimsDir, captureSpecDiag: true,
	});
	assert.equal(r.sends, 0, 'broker must never dispatch a call that cannot fit the final reserve');
	assert.equal(r.error, 'SPEC_CAPACITY');
	assert.equal(r.settlementCode, 'spec.capacity');
	assert.equal(r.terminal, true);
	assert.equal(r.result, null);
	assert.equal(r.claimFiles.length, 0);
	assert.equal(r.recoveryFiles.length, 0);
	assert.equal(r.admissions.length, 1);
	assert.equal(r.admissions[0]!.input.requestBytes, reqBytes);
	assert.equal(r.admissions[0]!.result.canSubmitFinal, false);
	assert.equal(r.admissions[0]!.result.reason, 'final-budget-insufficient');
	assertSpecDiagWellFormed(r, []);
	assert.ok(r.specDiag.some(d => d.stage === 'admission' && d.disposition === 'no-budget' && d.reason === 'final-budget-insufficient'));
});

test('FR-3 broker reduced-headroom: canSubmitFinal true but canCorrect false still accepts valid final and blocks overflow without correction send', (t) => {
	const root = makeTempRoot(t, 'spec-broker-reduced-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const probeDir = freshClaimsDir(root, 'rh-probe');
	const probe = runDriver({
		root: join(root, 'rh-probe-run'), workflow: adaptiveWorkflow(f, probeDir, wf => { wf.inputBudget = 600_000; }),
		sequence: [submitPlan(f.proposal)], claimsDir: probeDir,
	});
	assert.equal(probe.error, null);
	const reqBytes = probe.admissions[0]!.input.requestBytes;
	const reducedBudget = reqBytes + 65_536; // fits final exactly, no correction bytes

	const validDir = freshClaimsDir(root, 'rh-valid');
	const valid = runDriver({
		root: join(root, 'rh-valid-run'), workflow: adaptiveWorkflow(f, validDir, wf => { wf.inputBudget = reducedBudget; }),
		sequence: [submitPlan(f.proposal)], claimsDir: validDir, captureSpecDiag: true,
	});
	assert.equal(valid.error, null);
	assert.equal(valid.sends, 1);
	assert.equal(valid.claimFiles.length, 0);
	assert.deepEqual(valid.systemBudgetReserve, [true]);
	assert.equal(valid.admissions[0]!.result.canSubmitFinal, true);
	assert.equal(valid.admissions[0]!.result.canCorrect, false);
	assert.equal(valid.admissions[0]!.result.reason, 'reduced-headroom');

	const overDir = freshClaimsDir(root, 'rh-over');
	const over = runDriver({
		root: join(root, 'rh-over-run'), workflow: adaptiveWorkflow(f, overDir, wf => { wf.inputBudget = reducedBudget; }),
		sequence: [submitPlan(overflowAdaptiveProposal(f, 'é'.repeat(700))), submitPlan(f.proposal)], claimsDir: overDir, captureSpecDiag: true,
	});
	assert.equal(over.sends, 1, 'reduced-headroom must not spend a correction turn');
	assert.equal(over.error, 'SPEC_CAPACITY');
	assert.equal(over.settlementCode, 'spec.capacity');
	assert.equal(over.terminal, true);
	assert.equal(over.result, null);
	assert.equal(over.claimFiles.length, 0);
	assert.equal(over.recoveryFiles.length, 0);
	assert.deepEqual(over.systemBudgetReserve, [true]);
	assert.equal(over.admissions[0]!.result.canSubmitFinal, true);
	assert.equal(over.admissions[0]!.result.canCorrect, false);
	assert.ok(over.specDiag.some(d => d.stage === 'admission' && d.disposition === 'no-budget' && d.reason === 'reduced-headroom'));
	assert.ok(over.specDiag.some(d => d.stage === 'claim' && d.disposition === 'not-eligible'));
	assert.equal(over.specDiag.some(d => d.disposition === 'claimed'), false);
	assertSpecDiagWellFormed(over, []);
});

test('prior format/schema correction shares durable allowance: later capacity overflow never gets a second recovery send', (t) => {
	const root = makeTempRoot(t, 'spec-broker-formatfirst-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));
	const formatBad = { sourceDigest: f.proposal.sourceDigest }; // missing units -> non-capacity spec rejection
	const r = runBroker(f, root, 'format-first', [submitPlan(formatBad), submitPlan(over), submitPlan(f.proposal)], { captureSpecDiag: true });
	assert.equal(r.sends, 2, 'format allowance spent on turn 1; capacity must not open a second correction turn');
	assert.equal(r.result, null);
	assert.equal(r.error, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(r.settlementCode, 'spec.correction-exhausted');
	assert.equal(r.terminal, true);
	assert.equal(r.claimFiles.length, 1);
	assert.equal(r.claimFiles[0], `spec-correction-${expectedClaimHex(f.workflow)}`, 'format and capacity share exact durable filename');
	assert.equal(r.recoveryFiles.length, 0, 'no capacity binding sidecar written after format claim consumed allowance');
	assert.deepEqual(r.capacityClaims, []);
	assertSpecDiagWellFormed(r, []);
	assert.ok(r.specDiag.some(d => d.disposition === 'exhausted'));
	assert.equal(r.specDiag.some(d => d.disposition === 'claimed'), false);
});

test('pre-existing bare crash claim without binding sidecar blocks as SPEC_CORRECTION_UNCERTAIN at 1 send (zero correction sends)', (t) => {
	const root = makeTempRoot(t, 'spec-broker-bare-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const claimsDir = freshClaimsDir(root, 'bare');
	const workflow = adaptiveWorkflow(f, claimsDir);
	const identity = expectedClaimHex(workflow);
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));
	const r = runDriver({
		root: join(root, 'bare-run'), workflow, sequence: [submitPlan(over), submitPlan(f.proposal)],
		claimsDir, bareClaimHex: identity, captureSpecDiag: true,
	});
	assert.equal(r.sends, 1);
	assert.equal(r.error, 'SPEC_CORRECTION_UNCERTAIN');
	assert.equal(r.settlementCode, 'spec.correction-uncertain');
	assert.equal(r.terminal, true);
	assert.equal(r.result, null);
	assert.deepEqual(r.claimFiles, [`spec-correction-${identity}`]);
	assert.equal(r.recoveryFiles.length, 0);
	assert.deepEqual(r.capacityClaims, [{ action: 'block', code: 'SPEC_CORRECTION_UNCERTAIN', disposition: 'uncertain' }]);
	assertSpecDiagWellFormed(r, []);
	assert.ok(r.specDiag.some(d => d.disposition === 'uncertain'));
});

test('broker restart in a fresh process with same claimsDir cannot replenish durable allowance', (t) => {
	const root = makeTempRoot(t, 'spec-broker-restart-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const claimsDir = freshClaimsDir(root, 'restart');
	const sharedCorrection = { ...f.workflow.specificationCorrection, directory: claimsDir, runId: 'run-restart-test', operationId: 'op-restart-1' };
	const wf1 = adaptiveWorkflow(f, claimsDir, wf => { wf.specificationCorrection = sharedCorrection; });
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));
	const p1 = runDriver({
		root: join(root, 'restart-p1'), workflow: wf1, sequence: [submitPlan(over), submitPlan(f.proposal)], claimsDir,
	});
	assert.equal(p1.error, null, `p1 recovery failed: ${p1.error}`);
	assert.equal(p1.sends, 2);
	assert.ok(p1.result);

	// Fresh Python process and fresh root/provider-state (so sends counts only p2's provider calls), same durable claimsDir & scope.
	const wf2 = adaptiveWorkflow(f, claimsDir, wf => { wf.specificationCorrection = { ...sharedCorrection }; });
	const p2 = runDriver({
		root: join(root, 'restart-p2'), workflow: wf2, sequence: [submitPlan(over), submitPlan(f.proposal)], claimsDir,
		resetState: false, captureSpecDiag: true,
	});
	assert.equal(p2.sends, 1, 'restarted broker must not dispatch a second correction');
	assert.equal(p2.result, null);
	assert.equal(p2.error, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(p2.settlementCode, 'spec.correction-exhausted');
	assert.equal(p2.terminal, true);
	assert.equal(p2.recoveryFiles.length, 1);
	assert.deepEqual(p2.capacityClaims, [{ action: 'block', code: 'SPEC_CORRECTION_EXHAUSTED', disposition: 'exhausted' }]);
	assertSpecDiagWellFormed(p2, []);
});

test('model fallback to a different provider model cannot claim a second allowance on the same frozen scope', (t) => {
	const root = makeTempRoot(t, 'spec-broker-mf-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const claimsDir = freshClaimsDir(root, 'mf');
	const sharedCorrection = { ...f.workflow.specificationCorrection, directory: claimsDir, runId: 'run-mf-test', operationId: 'op-mf-1' };
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));

	const wf1 = adaptiveWorkflow(f, claimsDir, wf => { wf.specificationCorrection = sharedCorrection; });
	const p1 = runDriver({
		root: join(root, 'mf-p1'), workflow: wf1, sequence: [submitPlan(over), submitPlan(f.proposal)], claimsDir, model: 'alibaba/qwen4-max',
	});
	assert.equal(p1.error, null, `primary model recovery failed: ${p1.error}`);
	assert.equal(p1.sends, 2);

	const wf2 = adaptiveWorkflow(f, claimsDir, wf => { wf.specificationCorrection = { ...sharedCorrection }; });
	const p2 = runDriver({
		root: join(root, 'mf-p2'), workflow: wf2, sequence: [submitPlan(over), submitPlan(f.proposal)], claimsDir, model: 'openai-codex/gpt-5.6-sol',
	}, { CODEX_HOME: join(root, 'codex-home') });
	assert.equal(p2.sends, 1, 'fallback model must not receive a fresh correction turn');
	assert.equal(p2.result, null);
	assert.equal(p2.error, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(p2.settlementCode, 'spec.correction-exhausted');
	assert.equal(p2.terminal, true);
	assert.deepEqual(p2.claimFiles, [`spec-correction-${runtimeDigest({ runId: sharedCorrection.runId, operationId: sharedCorrection.operationId, scope: sharedCorrection.scope, implementationSpecVersion: 1 })}`]);
	assert.equal(p2.recoveryFiles.length, 1, 'fallback model adds no second binding sidecar');
});

test('concurrency race: two broker processes sharing claimsDir and scope yield exactly one winner and 3 combined sends', async (t) => {
	const root = makeTempRoot(t, 'spec-broker-conc-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const claimsDir = freshClaimsDir(root, 'conc');
	const barrierFile = join(root, 'start.barrier');
	const workflow = adaptiveWorkflow(f, claimsDir, wf => {
		wf.specificationCorrection = { ...wf.specificationCorrection, directory: claimsDir, runId: 'run-conc', operationId: 'op-conc' };
	});
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));
	const pa = runConcurrentDriver({
		root: join(root, 'conc-a'), workflow, sequence: [submitPlan(over), submitPlan(f.proposal)],
		claimsDir, barrierFile, resetState: true,
	});
	const pb = runConcurrentDriver({
		root: join(root, 'conc-b'), workflow, sequence: [submitPlan(over), submitPlan(f.proposal)],
		claimsDir, barrierFile, resetState: true,
	});
	await new Promise(resolve => setTimeout(resolve, 250));
	writeFileSync(barrierFile, 'go');
	const [ra, rb] = await Promise.all([pa, pb]);

	assert.equal(ra.sends + rb.sends, 3, `expected 3 combined sends, got A=${ra.sends}, B=${rb.sends}: A.err=${ra.error}, B.err=${rb.error}`);
	assert.deepEqual([ra.sends, rb.sends].sort((a, b) => a - b), [1, 2]);
	const outcomes = [ra, rb];
	const winners = outcomes.filter(r => r.error === null && r.result !== null);
	const losers = outcomes.filter(r => r.error !== null);
	assert.equal(winners.length, 1, 'exactly one concurrent process must recover');
	assert.equal(losers.length, 1);
	const loser = losers[0]!;
	assert.equal(loser.result, null);
	assert.ok(loser.error === 'SPEC_CORRECTION_EXHAUSTED' || loser.error === 'SPEC_CORRECTION_UNCERTAIN', `unexpected loser error: ${loser.error}`);
	assert.equal(loser.terminal, true);

	const all = readdirSync(claimsDir);
	const bare = all.filter(n => n.startsWith('spec-correction-'));
	const side = all.filter(n => n.startsWith('spec-recovery-'));
	assert.equal(bare.length, 1);
	assert.equal(side.length, 1);
	assert.equal(statSync(join(claimsDir, bare[0]!)).mode & 0o777, 0o600);
	assert.equal(statSync(join(claimsDir, side[0]!)).mode & 0o777, 0o600);
});

test('negative controls: unmarked historical spec workflow blocks SPEC_CAPACITY without claims; plain legacy planner unaffected', (t) => {
	const root = makeTempRoot(t, 'spec-broker-unmarked-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));
	const uWf = adaptiveWorkflow(f, freshClaimsDir(root, 'unmarked'), wf => { delete (wf as Record<string, unknown>).specRecoveryPolicy; });
	const unmarked = runDriver({
		root: join(root, 'unmarked-run'), workflow: uWf, sequence: [submitPlan(over), submitPlan(f.proposal)],
		claimsDir: uWf.specificationCorrection.directory,
	});
	assert.equal(unmarked.sends, 1);
	assert.equal(unmarked.error, 'SPEC_CAPACITY');
	assert.equal(unmarked.settlementCode, 'spec.capacity');
	assert.equal(unmarked.terminal, true);
	assert.equal(unmarked.result, null);
	assert.equal(unmarked.claimFiles.length, 0);
	assert.equal(unmarked.recoveryFiles.length, 0);
	assert.deepEqual(unmarked.admissions, []);

	const legacyWf = { version: 1, graph: 'build', inputBudget: 600_000, adaptive: { version: 2 } };
	const legacyPlan = {
		sourceDigest: f.proposal.sourceDigest,
		units: f.proposal.units.map(u => ({ id: u.id, goal: u.goal, paths: u.paths, after: u.after, checks: u.checks })),
	};
	const legacy = runDriver({
		root: join(root, 'legacy-run'), workflow: legacyWf, sequence: [submitPlan(legacyPlan)],
	});
	assert.equal(legacy.error, null, `legacy planner failed: ${legacy.error}`);
	assert.equal(legacy.sends, 1);
	assert.equal(legacy.claimFiles.length, 0);
	assert.ok(legacy.result);
	assert.equal(legacy.admissions.length, 0);
});

test('broker fails closed before any provider send on tampered specRecoveryPolicy digest or limits', (t) => {
	const root = makeTempRoot(t, 'spec-broker-badpol-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const over = overflowAdaptiveProposal(f, 'é'.repeat(700));

	const tamperLimitsWf = adaptiveWorkflow(f, freshClaimsDir(root, 'pol-lim'), wf => {
		const pol = structuredClone(wf.specRecoveryPolicy!) as { limits: { stringBytes: number } };
		pol.limits.stringBytes = 2048;
		(wf as Record<string, unknown>).specRecoveryPolicy = pol;
	});
	const lim = runDriver({
		root: join(root, 'pol-lim-run'), workflow: tamperLimitsWf, sequence: [submitPlan(over)], claimsDir: tamperLimitsWf.specificationCorrection.directory,
	});
	assert.equal(lim.sends, 0);
	assert.equal(lim.error, 'SPEC_BINDING_STALE');
	assert.equal(lim.settlementCode, 'spec.binding-stale');
	assert.equal(lim.terminal, true);
	assert.equal(lim.claimFiles.length, 0);

	const badDigestWf = adaptiveWorkflow(f, freshClaimsDir(root, 'pol-dig'), wf => {
		(wf.specRecoveryPolicy as { digest: string }).digest = '0'.repeat(64);
	});
	const dig = runDriver({
		root: join(root, 'pol-dig-run'), workflow: badDigestWf, sequence: [submitPlan(over)], claimsDir: badDigestWf.specificationCorrection.directory,
	});
	assert.equal(dig.sends, 0);
	assert.equal(dig.error, 'SPEC_BINDING_STALE');
	assert.equal(dig.settlementCode, 'spec.binding-stale');
	assert.equal(dig.terminal, true);
	assert.equal(dig.claimFiles.length, 0);
});

test('specRecoveryPolicy present on non-spec unmarked planner fails with SPEC_UNSUPPORTED_MODE at 0 sends', (t) => {
	const root = makeTempRoot(t, 'spec-broker-unsupported-');
	const f = makeAdaptiveSpec(join(root, 'fixture'));
	const wf = {
		version: 1, graph: 'build', inputBudget: 600_000, adaptive: { version: 2 },
		specRecoveryPolicy: f.workflow.specRecoveryPolicy,
	};
	const legacyPlan = {
		sourceDigest: f.proposal.sourceDigest,
		units: f.proposal.units.map(u => ({ id: u.id, goal: u.goal, paths: u.paths, after: u.after, checks: u.checks })),
	};
	const r = runDriver({ root: join(root, 'uns-run'), workflow: wf, sequence: [submitPlan(legacyPlan)] });
	assert.equal(r.sends, 0);
	assert.equal(r.error, 'SPEC_UNSUPPORTED_MODE');
	assert.equal(r.settlementCode, 'spec.unsupported-mode');
	assert.equal(r.terminal, true);
	assert.equal(r.claimFiles.length, 0);
});

test('GraphStore freezes specRecoveryPolicy, honors PI_WAVE_SPEC_RECOVERY=0, survives reopen, and rejects DB hash tampering', (t) => {
	const dir = makeTempRoot(t, 'spec-broker-store-');
	const repo = join(dir, 'repo');
	execFileSync('git', ['init', '-q', repo]);
	writeFileSync(join(repo, 'tasks.md'), '- [ ] Set locale\n');
	execFileSync('git', ['-C', repo, 'add', 'tasks.md']);
	execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init']);
	const dbPath = join(dir, 'graph.db');
	const model = 'openai-codex/gpt-5.6-sol';
	const policy = {
		input: { kind: 'model' as const, model, reason: 'offline' },
		routes: BUILD_GRAPH.nodes.map(({ role }) => ({
			role, tier: 'exact' as const, chain: [model], thinking: 'high' as const, session: true,
			capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null,
		})),
	};
	const options = { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2 as const, mode: 'off' as const } };
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevRecovery = process.env.PI_WAVE_SPEC_RECOVERY;
	t.after(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevRecovery === undefined) delete process.env.PI_WAVE_SPEC_RECOVERY; else process.env.PI_WAVE_SPEC_RECOVERY = prevRecovery;
	});

	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent-off');
	process.env.PI_WAVE_SPEC_RECOVERY = '0';
	const sOff = new GraphStore({ dbPath });
	const pOff = sOff.previewBuild('story-off', 'Set locale', policy, options);
	assert.equal(pOff.specRecoveryPolicy, undefined);
	const initOff = sOff.initRun('story-off', 'build', 'Set locale', policy, undefined, options);
	assert.equal(sOff.specRecoveryPolicy(initOff.runId), undefined);
	sOff.close();

	delete process.env.PI_WAVE_SPEC_RECOVERY;
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent-on');
	const sOn = new GraphStore({ dbPath });
	const pOn = sOn.previewBuild('story-on', 'Set locale', policy, options);
	assert.ok(pOn.specRecoveryPolicy);
	const initOn = sOn.initRun('story-on', 'build', 'Set locale', policy, undefined, options);
	const frozen = sOn.specRecoveryPolicy(initOn.runId);
	assert.deepEqual(frozen, pOn.specRecoveryPolicy);
	sOn.close();

	const sRe = new GraphStore({ dbPath });
	assert.deepEqual(sRe.specRecoveryPolicy(initOn.runId), frozen, 'reopening store must reuse frozen policy');
	sRe.close();

	// 1. Outer definition_json tamper without matching graph sha256 -> specificationGraph sha256 mismatch.
	const db1 = new DatabaseSync(dbPath);
	const row = db1.prepare('SELECT definition_json FROM graphs WHERE run_id = ?').get(initOn.runId) as { definition_json: string } | undefined;
	assert.ok(row && typeof row.definition_json === 'string');
	const def = JSON.parse(row.definition_json) as { specRecoveryPolicy: { limits: { stringBytes: number }; digest: string } };
	def.specRecoveryPolicy.limits.stringBytes = 2048;
	db1.prepare('UPDATE graphs SET definition_json = ? WHERE run_id = ?').run(JSON.stringify(def), initOn.runId);
	db1.close();
	const sT1 = new GraphStore({ dbPath });
	assert.throws(() => sT1.specRecoveryPolicy(initOn.runId), /SPEC_BINDING_STALE/);
	sT1.close();

	// 2. Inner digest tamper with outer sha256 recomputed -> inner validateSpecRecoveryPolicy digest check catches it.
	const def2 = JSON.parse(row.definition_json) as { specRecoveryPolicy: { limits: { stringBytes: number }; digest: string } };
	def2.specRecoveryPolicy.digest = '0'.repeat(64);
	const def2Json = JSON.stringify(def2);
	const db2 = new DatabaseSync(dbPath);
	db2.prepare('UPDATE graphs SET definition_json = ?, sha256 = ? WHERE run_id = ?')
		.run(def2Json, createHash('sha256').update(def2Json).digest('hex'), initOn.runId);
	db2.close();
	const sT2 = new GraphStore({ dbPath });
	assert.throws(() => sT2.specRecoveryPolicy(initOn.runId), /SPEC_BINDING_STALE/);
	sT2.close();
	assert.equal(validateSpecRecoveryPolicy(def2.specRecoveryPolicy), null);
});

test('real BrokerDiag.spec_recovery bounds, redacts structure and coerces fields without throwing or logging raw payload text', () => {
	const py = [
		'import sys, json',
		`sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
		'from diag_emit import BrokerDiag',
		'emitted = []',
		'class W:',
		'    def emit(self, *a, **k): emitted.append({"args": list(a), "kwargs": k})',
		'obj = object.__new__(BrokerDiag)',
		'obj.cfg = {"model": "offlinefixture/fixture", "operationId": "op-diag"}',
		'obj.writer = W()',
		'BrokerDiag.spec_recovery(obj, stage="cl aim!<b>", reason="weird reason\\nwith spaces and \\u00e9" + "z"*120, disposition="HACKED", limit=-5, actual=10**30, remaining={"remainingMs": -1, "requestBytesRemaining": "bad", "evil": "x"}, outcome="ok\\nraw " + "q"*90, partitions=999)',
		'BrokerDiag.spec_recovery(obj, stage="verify", reason="plan-revalidated", disposition="corrected", limit=1024, actual=1400, remaining={"remainingMs": 5000}, outcome="ok", partitions=2)',
		'print(json.dumps(emitted))',
	].join('\n');
	const events = JSON.parse(execFileSync('python3', ['-c', py], { encoding: 'utf8' })) as Array<{
		args: string[];
		kwargs: { stage: string; actor: string; severity: string; summary: string; data: Record<string, unknown>; links: Record<string, unknown> };
	}>;
	assert.equal(events.length, 2);
	const [e1, e2] = events;
	assert.deepEqual(e1!.args, ['spec_recovery']);
	assert.equal(e1!.kwargs.stage, 'spec-recovery');
	assert.equal(e1!.kwargs.actor, 'broker');
	assert.equal(e1!.kwargs.severity, 'warn');
	const d1 = e1!.kwargs.data as {
		phase: string; reason: string; disposition: string; limit: number | null; actual: number | null;
		remaining: Record<string, unknown>; outcome: string; partitions: number; category: string; specRecoveryVersion: number;
	};
	assert.equal(d1.category, 'spec_recovery');
	assert.equal(d1.specRecoveryVersion, 1);
	assert.equal(d1.disposition, 'uncertain');
	assert.match(d1.phase, /^[a-zA-Z0-9_.:-]{1,32}$/);
	assert.ok(d1.reason.length <= 48);
	assert.match(d1.reason, /^[a-zA-Z0-9_.:-]+$/);
	assert.equal(d1.limit, null);
	assert.equal(d1.actual, null);
	assert.equal(d1.partitions, 128);
	assert.ok(d1.outcome.length <= 32);
	assert.deepEqual(Object.keys(d1.remaining).sort(), ['remainingCalls', 'remainingMs', 'requestBytesRemaining', 'tokens']);
	assert.equal(d1.remaining.remainingMs, null);
	assert.equal(d1.remaining.requestBytesRemaining, 'unknown');
	assert.equal(d1.remaining.tokens, 'unknown');
	assert.equal(e1!.kwargs.links.operationId, 'op-diag');

	assert.equal(e2!.kwargs.severity, 'info');
	const d2 = e2!.kwargs.data as { limit: number; actual: number; remaining: { remainingMs: number }; outcome: string; partitions: number; disposition: string };
	assert.equal(d2.disposition, 'corrected');
	assert.equal(d2.limit, 1024);
	assert.equal(d2.actual, 1400);
	assert.equal(d2.remaining.remainingMs, 5000);
	assert.equal(d2.outcome, 'ok');
	assert.equal(d2.partitions, 2);
});
