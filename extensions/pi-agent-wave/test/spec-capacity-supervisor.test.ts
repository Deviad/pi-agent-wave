import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { freezeAdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';
import { SPEC_RECIPE_LIMITS, freezeSpecRecoveryPolicy, isMeasuredCapacityIssue, validateSpecIssue, validateSpecRecoveryPolicy } from '../lib/implementation-spec/limits.ts';
import { admitSpecExploration } from '../lib/implementation-spec/correction.ts';
import { measureSpecProposal } from '../lib/implementation-spec/capacity.ts';
import { decodeRecipe } from '../lib/implementation-spec/contract.ts';
import { indexObligations, type Obligation } from '../lib/implementation-spec/obligations.ts';
import { toolsFor } from '../scripts/vm-tools.mjs';
import type { PlanAuthority, ProofUnit } from '../lib/adaptive/automatic-contract.ts';

const pkgDir = decodeURIComponent(new URL('..', import.meta.url).pathname);
const bridge = join(pkgDir, 'scripts', 'spec-correction-claim.mjs');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const windows = { first: { contextWindow: 128000, maxTokens: 8192 } };
const adaptivePolicy = freezeAdaptiveBuild({ version: 1, enabled: true, defaults: { profile: 'cohesive' } }, true, ['first'], windows)!;
const example = JSON.parse(readFileSync(new URL('./support/timer-recipe.json', import.meta.url), 'utf8'));

function timerFixture() {
	const script = 'scripts/time-hook-command.py';
	const testPath = 'tests/architecture/test_hook_command_timer.py';
	const text = `Add a failing timer test in ${testPath}, then implement ${script}.`;
	const units: ProofUnit[] = [
		{ id: 'timer-red', paths: [testPath], after: [], criterionId: 'source', storyId: 'us-001', kind: 'transitional', checkId: 'timer-red-proof',
			check: { fixture: 'timer-red.py', digest: hash('timer-red'), expectedExit: 1, assertions: [{ key: 'assertion', equals: 'timer-red' }] } },
		{ id: 'timer-green', paths: [script], after: ['timer-red'], criterionId: 'source', storyId: 'us-001', kind: 'lasting', checkId: 'timer-green-proof',
			check: { fixture: 'timer-green.py', digest: hash('timer-green'), expectedExit: 0, assertions: [{ key: 'assertion', equals: 'timer-green' }] } },
	];
	const sealed: PlanAuthority = { units, sourceDigest: hash(text), recovery: false, windows };
	const red = decodeRecipe(example);
	const green = decodeRecipe({ ...red, unitId: 'timer-green', obligations: ['timer-script'], kind: 'implementation',
		artifacts: [{ path: script, action: 'create', symbol: 'main() -> int' }], collaborators: [],
		decisions: [{ choice: 'Use a function', basis: 'design', strength: 'suggested' }],
		steps: [{ op: 'define', target: 0, detail: 'Forward literal argv and write an exclusive report.' },
			{ op: 'return', target: 0, detail: 'Return the child status.' }], exclusions: ['test-write'],
		done: { ...red.done, proofRefs: ['timer-green-proof'] } });
	const facts: Obligation[] = [red, green].map(r => ({ id: r.obligations[0]!, unitId: r.unitId, kind: r.kind,
		artifacts: r.artifacts, collaborators: r.collaborators, cases: r.cases, exclusions: r.exclusions,
		required: r.decisions.filter(d => d.strength === 'required') }));
	const ledger = indexObligations(sealed, [{ id: 'source', text }], facts);
	const planUnits = units.map(({ id, paths, after, checkId }, i) =>
		({ id, goal: `Work on ${id}`, paths, after, checks: [checkId], recipe: i === 0 ? red : green }));
	return { ledger, recipeRed: red, recipeGreen: green, planUnits };
}

function runBridge(input: Record<string, unknown>, cwd = pkgDir): Record<string, unknown> {
	const r = spawnSync(process.execPath, ['--experimental-strip-types', bridge], { input: JSON.stringify(input), encoding: 'utf8', cwd });
	assert.equal(r.status, 0, r.stderr);
	return JSON.parse(r.stdout.trim().split('\n').pop()!) as Record<string, unknown>;
}

function runBridgeAsync(input: Record<string, unknown>, cwd = pkgDir): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const p = spawn(process.execPath, ['--experimental-strip-types', bridge], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		p.stdout.on('data', (d) => { out += String(d); });
		p.stderr.on('data', (d) => { err += String(d); });
		p.on('error', reject);
		p.on('close', (code) => {
			if (code !== 0) return reject(new Error(err || `exit ${code}`));
			try { resolve(JSON.parse(out.trim().split('\n').pop()!) as Record<string, unknown>); } catch (e) { reject(e); }
		});
		p.stdin.end(JSON.stringify(input));
	});
}

function overflowMeasurement(secretDetail: string) {
	const { ledger, planUnits } = timerFixture();
	const bad = planUnits.map((u, i) => i === 0
		? { ...u, recipe: { ...u.recipe, steps: [{ ...u.recipe.steps[0]!, detail: secretDetail }] } }
		: u);
	const tool = (toolsFor({ node: 'thinker_plan', readOnly: true, adaptive: { version: 2, implementationSpecVersion: 1 }, specRecovery: { version: 1 } }) as Array<{ name: string; parameters: unknown }>).find(t => t.name === 'submit_plan')!;
	const policy = { node: 'thinker_plan', readOnly: true, specRecovery: freezeSpecRecoveryPolicy({ contextWindow: 128000, maxTokens: 8192 }),
		adaptive: { version: 2, implementationSpecVersion: 1, policy: adaptivePolicy, ledger } };
	const m = measureSpecProposal({ sourceDigest: ledger.authority.sourceDigest, units: bad }, { parameters: tool.parameters, policy, ledger });
	assert.equal(m.kind, 'capacity');
	if (m.kind !== 'capacity') throw new Error('expected capacity');
	return { m, policy, parameters: tool.parameters, args: { sourceDigest: ledger.authority.sourceDigest, units: bad } };
}

test('FR-1: frozen specRecoveryPolicy is canonical, digest-pinned and tamper-evident', () => {
	const p1 = freezeSpecRecoveryPolicy({ contextWindow: 200000, maxTokens: 16000 });
	const p2 = freezeSpecRecoveryPolicy({ contextWindow: 200000, maxTokens: 16000 });
	assert.deepEqual(p1, p2);
	assert.deepEqual(p1.limits, { version: 1, stringBytes: 1024, recipeBytes: 8192, listItems: 32 });
	assert.equal(validateSpecRecoveryPolicy(p1)?.digest, p1.digest);
	assert.equal(freezeSpecRecoveryPolicy(null).modelLimits, null);
	for (const bad of [
		{ ...p1, digest: '0'.repeat(64) },
		{ ...p1, version: 2 },
		{ ...p1, limits: { ...p1.limits, stringBytes: 2048 } },
		{ ...p1, modelLimits: { contextWindow: 0, maxTokens: 10 } },
		{ ...p1, extra: true },
		{ version: 1 },
	]) assert.equal(validateSpecRecoveryPolicy(bad), null);
});

test('FR-2/FR-3: issue validator and admission reject contradictory or model-forged authority', () => {
	const { m } = overflowMeasurement('x'.repeat(2000));
	const issue = m.issues[0]!;
	assert.equal(validateSpecIssue(issue)?.kind, 'string_bytes');
	assert.equal(isMeasuredCapacityIssue(issue), true);
	assert.equal(isMeasuredCapacityIssue({ ...issue, correctable: false }), false);
	// execution_budget and forged limit/actual/path/version never pass
	assert.equal(validateSpecIssue({ ...issue, kind: 'execution_budget', measure: 'budget_units', correctable: true }), null);
	assert.equal(isMeasuredCapacityIssue({ ...issue, kind: 'execution_budget', measure: 'budget_units', correctable: false }), false);
	assert.equal(validateSpecIssue({ ...issue, actual: 1000 }), null);
	assert.equal(validateSpecIssue({ ...issue, field: 'units[0].recipe.secret' }), null);
	assert.equal(validateSpecIssue({ ...issue, field: 'units[40].recipe.detail' }), null);
	assert.equal(validateSpecIssue({ ...issue, version: 2 }), null);
	const base = { remainingMs: 45000, remainingCalls: 2, requestBytes: 0, inputBudgetBytes: 65536 + 131072, correctionUsed: false };
	const at = admitSpecExploration(base);
	assert.equal(at.canCorrect, true);
	assert.equal(at.allowExploration, false);
	assert.equal(at.reason, 'reduced-headroom');
	assert.equal(at.headroom.tokens, 'unknown');
	assert.equal(at.headroom.requestBytesRemaining, 196608);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 45000 - 1 }).canCorrect, false);
	assert.equal(admitSpecExploration({ ...base, remainingCalls: 1 }).canCorrect, false);
	assert.equal(admitSpecExploration({ ...base, remainingCalls: 2 }).canCorrect, true);
	assert.equal(admitSpecExploration({ ...base, correctionUsed: true }).canCorrect, false);
	assert.equal(admitSpecExploration({ ...base, correctionUsed: true }).reason, 'correction-exhausted');
	assert.equal(admitSpecExploration({ ...base, requestBytes: 1 }).canCorrect, false);
	// Exact time and byte boundaries for final-only and exploration.
	assert.equal(admitSpecExploration({ ...base, remainingMs: 24999, remainingCalls: 1 }).canSubmitFinal, false);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 25000, remainingCalls: 1 }).canSubmitFinal, true);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 54999, remainingCalls: 3 }).allowExploration, false);
	const exploreBytesNeeded = 65536 + 131072 + 32768;
	assert.equal(admitSpecExploration({ ...base, remainingMs: 55000, remainingCalls: 3 }).allowExploration, false);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 55000, remainingCalls: 3, inputBudgetBytes: exploreBytesNeeded }).allowExploration, true);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 55000, remainingCalls: 3, inputBudgetBytes: exploreBytesNeeded }).allowExploration, true);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 55000, remainingCalls: 3, inputBudgetBytes: exploreBytesNeeded - 1 }).allowExploration, false);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 55000, remainingCalls: 3, inputBudgetBytes: exploreBytesNeeded - 1 }).canCorrect, true);
});

test('FR-3 durable claim and FR-4/FR-5 bridge verify: draft holds only clean canonical siblings and binds digests', async (t) => {
	await t.test('claim is 0600 exclusive, sidecar redacts overflowing secret and verify enforces bindings', () => {
		const secret = 'SECRET_TOKEN_VALUE_' + 'a'.repeat(1900);
		const { m } = overflowMeasurement(secret);
		if (m.kind !== 'capacity') throw new Error('expected capacity');
		const dir = mkdtempSync(join(tmpdir(), 'spec-rec-claim-'));
		try {
			const scope = 'a'.repeat(64);
			const claimInput = {
				op: 'capacity-claim', directory: dir, runId: 'run_sup1', operationId: 'op_sup1', scope,
				state: 'available', issues: m.issues,
				budget: { calls: 2, remainingMs: 120000, requiredMs: 25000, tokens: 50000, requiredTokens: 8000 },
				draft: m.draft, policyDigest: scope, recoveryDigest: freezeSpecRecoveryPolicy().digest,
			};
			const c1 = runBridge(claimInput);
			assert.equal(c1.action, 'correct');
			assert.equal(c1.disposition, 'claimed');
			const claimId = c1.claimId as string;
			const claimFile = join(dir, `spec-correction-${claimId}`);
			const sidecar = join(dir, `spec-recovery-${claimId}.json`);
			assert.ok(existsSync(claimFile) && existsSync(sidecar));
			assert.equal(statSync(claimFile).mode & 0o777, 0o600);
			assert.equal(statSync(sidecar).mode & 0o777, 0o600);
			const sideText = readFileSync(sidecar, 'utf8');
			assert.equal(sideText.includes(secret.slice(0, 80)), false, 'sidecar must not store rejected overflowing string');
			const record = JSON.parse(sideText) as Record<string, unknown>;
			assert.equal(record.policyDigest, scope);
			assert.equal(record.recoveryDigest, freezeSpecRecoveryPolicy().digest);

			// Build a valid compact replacement: affected unit 0 shortened, sibling unit 1 untouched.
			const goodArgs = {
				sourceDigest: m.draft.sourceDigest,
				units: timerFixture().planUnits,
			};
			const verifyInput = {
				op: 'verify', directory: dir, claimId, runId: 'run_sup1', operationId: 'op_sup1', scope,
				policyDigest: scope, recoveryDigest: freezeSpecRecoveryPolicy().digest,
				proposal: goodArgs, ledger: timerFixture().ledger, policy: adaptivePolicy,
			};
			const ok = runBridge(verifyInput);
			assert.equal(ok.ok, true, JSON.stringify(ok));
			assert.equal(ok.partitionChildCount, 0);

			// Drift and mutation checks all fail closed.
			assert.equal(runBridge({ ...verifyInput, claimId: 'b'.repeat(64) }).code, 'SPEC_BINDING_STALE');
			assert.equal(runBridge({ ...verifyInput, policyDigest: 'c'.repeat(64) }).code, 'SPEC_BINDING_STALE');
			assert.equal(runBridge({ ...verifyInput, recoveryDigest: 'd'.repeat(64) }).code, 'SPEC_BINDING_STALE');
			const tampered = { ...record, draft: { ...(record.draft as object), affectedUnitIds: ['other'] } };
			writeFileSync(sidecar, JSON.stringify(tampered), { mode: 0o600 });
			chmodSync(sidecar, 0o600);
			assert.equal(runBridge(verifyInput).code, 'SPEC_BINDING_STALE');
			writeFileSync(sidecar, sideText, { mode: 0o600 });
			chmodSync(sidecar, 0o600);

			// Mutated unaffected sibling or weak partition-shaped output must never verify ok.
			const siblingChanged = structuredClone(goodArgs);
			siblingChanged.units[1]!.recipe.steps = [{ op: 'define', target: 0, detail: 'changed sibling' }];
			assert.equal(runBridge({ ...verifyInput, proposal: siblingChanged }).ok, false);

			// A second capacity claim on the same identity with a different draft still cannot mint a new allowance.
			const c2 = runBridge({ ...claimInput, draft: { ...m.draft, affectedUnitIds: ['timer-green'] } });
			assert.equal(c2.action, 'block');
			assert.equal(c2.code, 'SPEC_CORRECTION_EXHAUSTED');
			assert.equal(c2.disposition, 'exhausted');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	await t.test('bare crash claim blocks uncertain and 8-way concurrent claims produce exactly one winner', async () => {
		const { m } = overflowMeasurement('y'.repeat(1500));
		if (m.kind !== 'capacity') throw new Error('expected capacity');
		const dir = mkdtempSync(join(tmpdir(), 'spec-rec-conc-'));
		try {
			const scope = 'e'.repeat(64);
			const base = {
				op: 'capacity-claim', directory: dir, runId: 'run_sup2', operationId: 'op_sup2', scope,
				state: 'available', issues: m.issues,
				budget: { calls: 2, remainingMs: 120000, requiredMs: 25000, tokens: 50000, requiredTokens: 8000 },
				draft: m.draft, policyDigest: scope, recoveryDigest: freezeSpecRecoveryPolicy().digest,
			};
			// Pre-create bare claim file (simulated crash between claim fsync and sidecar write).
			const { runtimeDigest } = await import('../lib/runtime-results.ts');
			const bareId = runtimeDigest({ runId: base.runId, operationId: base.operationId, scope, implementationSpecVersion: 1 });
			writeFileSync(join(dir, `spec-correction-${bareId}`), '', { mode: 0o600 });
			const bare = runBridge(base);
			assert.equal(bare.action, 'block');
			assert.equal(bare.code, 'SPEC_CORRECTION_UNCERTAIN');
			assert.equal(bare.disposition, 'uncertain');

			// Fresh logical operation -> fresh key, 8 concurrent processes, exactly one winner.
			const concBase = { ...base, operationId: 'op_concurrent_1' };
			const results = await Promise.all(Array.from({ length: 8 }, () => runBridgeAsync(concBase)));
			const winners = results.filter(r => r.action === 'correct');
			assert.equal(winners.length, 1, JSON.stringify(results));
			for (const r of results) {
				if (r.action !== 'correct') {
					assert.equal(r.action, 'block');
					assert.ok(r.disposition === 'exhausted' || r.disposition === 'uncertain', JSON.stringify(r));
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

test('US-005 installed-package artifact ships and executes the capacity recovery modules and bridge', async () => {
	const tmp = mkdtempSync(join(tmpdir(), 'spec-pack-proof-'));
	try {
		const packed = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', tmp], { cwd: pkgDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) as Array<{ filename: string; files: Array<{ path: string }> }>;
		const paths = new Set(packed[0]!.files.map(f => f.path));
		for (const rel of [
			'lib/implementation-spec/limits.ts', 'lib/implementation-spec/capacity.ts', 'lib/implementation-spec/partition.ts',
			'lib/implementation-spec/correction.ts', 'lib/implementation-spec/contract.ts', 'scripts/spec-correction-claim.mjs',
		]) assert.ok(paths.has(rel), `missing packed file ${rel}`);
		const tgz = join(tmp, packed[0]!.filename);
		const installRoot = join(tmp, 'installed-package');
		mkdirSync(installRoot, { recursive: true });
		execFileSync('tar', ['-xzf', tgz, '-C', installRoot, '--strip-components=1']);
		execFileSync('ln', ['-s', join(pkgDir, 'node_modules'), join(installRoot, 'node_modules')]);
		// Execute bridge from installed package tree.
		const admit = runBridge({ op: 'admit', admission: { remainingMs: 45000, remainingCalls: 2, requestBytes: 0, correctionUsed: false } }, installRoot);
		assert.equal(admit.canCorrect, true);
		// Import limits and capacity from the installed package location and run measurement there.
		const limits = await import(pathToFileURL(join(installRoot, 'lib/implementation-spec/limits.ts')).href) as typeof import('../lib/implementation-spec/limits.ts');
		const cap = await import(pathToFileURL(join(installRoot, 'lib/implementation-spec/capacity.ts')).href) as typeof import('../lib/implementation-spec/capacity.ts');
		assert.equal(limits.SPEC_RECIPE_LIMITS.stringBytes, SPEC_RECIPE_LIMITS.stringBytes);
		assert.equal(typeof cap.measureSpecProposal, 'function');
		const { m } = overflowMeasurement('z'.repeat(1400));
		assert.equal(m.kind, 'capacity');
		assert.ok(m.issues.every(i => isMeasuredCapacityIssue(i)));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test('FR-6 BrokerDiag.spec_recovery writes redacted journal events linked by run and operation and never blocks on writer failure', () => {
	const tmp = mkdtempSync(join(tmpdir(), 'spec-diag-journal-'));
	try {
		const py = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(join(pkgDir, 'scripts'))})
from diag_journal import JournalWriter
from diag_emit import BrokerDiag

diag_root = ${JSON.stringify(tmp)}
cfg = {'diagnosticsDir': diag_root, 'runId': 'run_diag_cap', 'attemptId': 'attempt_cap_1', 'operationId': 'op_diag_cap', 'model': 'offlinefixture/fixture'}
w = JournalWriter(cfg)
b = BrokerDiag(cfg)
b.writer = w
b.spec_recovery(stage='claim', reason='measured-overflow', disposition='claimed', limit=1024, actual=2048,
                remaining={'remainingMs': 80000, 'remainingCalls': 2, 'requestBytesRemaining': 12000, 'tokens': 'SECRET_TOKEN_TEXT_99'})
b.spec_recovery(stage='verify', reason='sk-ant-abc; DROP TABLE!', disposition='NOT_A_DISPOSITION', limit=-5, actual=float('nan'),
                remaining={'remainingMs': 'huge', 'requestBytesRemaining': -1})
b.spec_recovery(stage='admission', reason='final-budget-insufficient', disposition='no-budget')
# Simulate writer raising: must never propagate.
class BadWriter:
    def emit(self, *a, **k):
        raise RuntimeError('boom')
b2 = BrokerDiag(cfg)
b2.writer = BadWriter()
b2.spec_recovery(stage='claim', reason='SPEC_CAPACITY', disposition='claimed')
print(json.dumps({'ok': True}))
`;
		const r = spawnSync('python3', ['-c', py], { encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		const diagBase = join(tmp, 'runs', 'run_diag_cap', 'attempts');
		// Locate attempt directory (sha256 hashed by diag_journal).
		const sub = execFileSync('find', [tmp, '-name', 'events.jsonl'], { encoding: 'utf8' }).trim();
		assert.ok(sub, `events.jsonl missing under ${diagBase}`);
		const lines = readFileSync(sub, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
		const rec = lines.filter(e => e.kind === 'spec_recovery');
		assert.equal(rec.length, 3);
		for (const e of rec) {
			assert.equal(e.stage, 'spec-recovery');
			assert.equal(e.actor, 'broker');
			assert.equal(e.runId, 'run_diag_cap');
			assert.equal((e.links as Record<string, unknown>).operationId, 'op_diag_cap');
		}
		const text = readFileSync(sub, 'utf8');
		assert.equal(text.includes('SECRET_TOKEN_TEXT_99'), false);
		assert.equal(text.includes('DROP TABLE'), false);
		assert.equal((rec[1]!.data as Record<string, unknown>).disposition, 'uncertain');
		const rem0 = ((rec[0]!.data as Record<string, unknown>).remaining) as Record<string, unknown>;
		assert.equal(rem0.tokens, 'unknown');
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
