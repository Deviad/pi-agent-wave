import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { measurementReport, publish, saveReport, saveSummary } from './support/proposal-measurement.ts';
import { replay } from './support/proposal-replay.ts';
import { verifyMeasurement } from './support/acpx-matrix-gate.mjs';
import type { ProposalDiagnostic } from '../lib/proposal-diagnostic.ts';

const models = { pi: 'alibaba/deepseek-v4.1-flash-1214', qwen: 'alibaba/qwen4-max', codex: 'openai-codex/model', claude: 'claude-code/model' };
const target = ['text', 'toolCall'];
function fixture(t: TestContext) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), 'replay-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const plan = { models, repeats: 1, runTimeoutMs: 1200000, fixtureSha256: 'f'.repeat(64), target,
		baseline: 'a'.repeat(64), candidate: 'b'.repeat(64), consentVerified: true, offlinePassed: true, independentReviewPassed: true, cleanupVerified: true, sourceDiffVerified: true };
	return { root, plan };
}
function trial(root: string, variant: 'baseline' | 'candidate', slot: keyof typeof models, kinds: string[] = [], mixed = false, calls = 2,
	history?: Pick<ProposalDiagnostic, 'events' | 'correction' | 'rejectedReplies'>) {
	const adapter = slot === 'qwen' ? 'pi' : slot;
	const model = models[slot], digest = (variant === 'baseline' ? 'a' : 'b').repeat(64);
	const base = join(root, variant, '1'), dir = join(base, slot);
	const idFor = (key: string) => {
		const hex = createHash('sha256').update(`${variant}:${slot}:${key}`).digest('hex');
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
	};
	const runId = `run_${idFor('research')}`, cancelledRunId = `run_${idFor('cancel')}`;
	const operations = ['thinker_split', 'search', 'search', 'thinker_synthesize'].map((node, i) => ({ node, id: `op_${idFor(String(i))}`, status: 'completed', selectedModel: model }));
	const rows = operations.map(({ node, id }, i) => {
		const binding = createHash('sha256').update(id).digest('hex');
		const event = { call: 1, reason: 'blocks', kinds, count: kinds.length };
		const result = mixed && i === 1 ? 'interrupted' : 'accepted';
		const rejected = i === 0 && kinds.length || mixed && i === 1;
		const diagnostic = { version: 1, binding, calls, validatedReplies: result === 'interrupted' ? 1 : calls, rejectedReplies: rejected ? 1 : 0,
			events: rejected ? [event] : [], correction: rejected ? { afterCall: 1, hint: 'blocks', nextCall: 2, result } : null,
			...(i === 0 ? history : {}) };
		return { runId, operationId: id, attemptBinding: binding, node, adapter, model, outcome: mixed && i === 1 ? 'interrupted' : mixed && i === 0 ? 'failed' : 'exited',
			coverage: mixed && i === 2 ? 'missing' : 'complete', diagnostic: mixed && i === 2 ? null : diagnostic };
	});
	const report = measurementReport({ runId, cancelledRunId, operations, graph: 'research', transport: 'headless', runTimeoutMs: 1200000, repeat: 1, contract: 'runtime-v1', terminal: !mixed, finalStatus: mixed ? 'active' : 'terminal', parked: false,
		totalMs: 10, dispatches: 4, collects: 4, completions: mixed ? 1 : 4, retries: 0, modelFallbacks: 0, failures: mixed ? ['failure'] : [], postSettlementFailures: [], error: null }, { model, adapter }, digest, rows);
	saveReport(dir, report); saveSummary(dir, [report], 0);
	if (!mixed) publish(base, `${slot}.json`, JSON.stringify({ adapter, model, runId, cancelledRunId, completions: 4, productionSourceSha256: digest }));
	return { report, dir };
}
const snapshot = { call: 1, reason: 'snapshot.unknown-key' };
const accepted = { afterCall: 1, hint: snapshot.reason, nextCall: 2, result: 'accepted' } as const;
for (const { name, calls, events, correction, rejectedReplies, clean } of [
	{ name: 'unresolved snapshot', calls: 2, events: [{ ...snapshot, call: 2 }], correction: null, rejectedReplies: 0, clean: false },
	{ name: 'stop after corrected snapshot', calls: 3, events: [snapshot, { call: 3, reason: 'stop' }], correction: accepted, rejectedReplies: 1, clean: false },
	{ name: 'corrected snapshot', calls: 2, events: [snapshot], correction: accepted, rejectedReplies: 0, clean: true },
	{ name: 'corrected provider reply then further work', calls: 3, events: [{ call: 1, reason: 'blocks', kinds: target, count: target.length }],
		correction: { ...accepted, hint: 'blocks' }, rejectedReplies: 1, clean: true },
]) {
	test(`matrix and replay success history: ${name}`, t => {
		const { root, plan } = fixture(t);
		const { report } = trial(root, 'baseline', 'pi', [], false, calls, { events, correction, rejectedReplies });
		trial(root, 'baseline', 'qwen'); trial(root, 'baseline', 'codex'); trial(root, 'baseline', 'claude');
		const pi = replay(root, plan).baseline.pi;
		assert.deepEqual(pi.trials[0].gaps, clean ? [] : ['lifecycle']);
		assert.equal(pi.clean, clean ? '1/1' : '0/1');
		if (clean) verifyMeasurement(report, report);
		else assert.throws(() => verifyMeasurement(report, report));
	});
}

function pair(root: string, change: string[] = []) {
	for (const adapter of ['pi', 'qwen', 'codex', 'claude'] as const) {
		trial(root, 'baseline', adapter, adapter === 'pi' ? target : []);
		trial(root, 'candidate', adapter, adapter === 'codex' ? change : []);
	}
}

test('Qwen 4 Max is a separate required Pi trial, not interchangeable with DeepSeek', t => {
	const { root, plan } = fixture(t);
	pair(root);
	assert.equal(replay(root, plan).candidate?.qwen.adapter, 'pi');
	rmSync(join(root, 'candidate', '1', 'qwen'), { recursive: true });
	assert.ok(replay(root, plan).blockers.includes('qwen: incomplete'));
});

test('only the planned four routes and bounded exact shapes are eligible', t => {
	const { root, plan } = fixture(t);
	for (const patch of [{ models: { ...models, pi: models.qwen } }, { models: { ...models, qwen: 'alibaba/qwen3.8-flash' } }, { models: { ...models, extra: 'extra/model' } },
		{ target: ['text', 'text', 'text', 'text'] }, { repeats: 0 }, { fixtureSha256: '' }])
		assert.throws(() => replay(root, { ...plan, ...patch }));
});

test('T9 mixed attempts retain observed ratios, not a clean run or complete evidence', t => {
	const { root, plan } = fixture(t);
	trial(root, 'baseline', 'pi', target, true);
	const result = replay(root, plan), pi = result.baseline.pi;
	assert.equal(result.decision, 'blocked');
	assert.equal(pi.rejections, '2/5'); assert.equal(pi.blocks, '2/5'); assert.equal(pi.corrections, '1/2');
	assert.equal(pi.interrupted, 1); assert.equal(pi.coverage, '3/4'); assert.equal(pi.clean, '0/1');
	assert.equal(result.baseline.codex.rejections, 'N/A'); assert.equal(result.baseline.codex.clean, 'N/A');
	assert.match(JSON.stringify(pi.trials), /interrupted/);
});

test('T9 matched improvement, missing certificate and dropped route', t => {
	const { root, plan } = fixture(t); pair(root);
	const result = replay(root, plan);
	assert.equal(result.decision, 'operator-review');
	assert.equal(result.baseline.pi.targetRate, '1/8'); assert.equal(result.candidate?.pi.targetRate, '0/8');
	publish(root, 'plan.json', JSON.stringify(plan));
	const run = spawnSync(process.execPath, [fileURLToPath(new URL('./support/proposal-replay.ts', import.meta.url)), root], { encoding: 'utf8' });
	assert.equal(run.status, 0); assert.deepEqual(JSON.parse(run.stdout), result);
	const dir = join(root, 'candidate', '1');
	rmSync(join(dir, 'claude'), { recursive: true });
	const dropped = replay(root, plan);
	assert.equal(dropped.decision, 'blocked'); assert.equal(dropped.candidate?.claude.clean, 'N/A');
	rmSync(join(dir, 'pi.json')); assert.ok(replay(root, plan).candidate?.pi.trials[0].gaps.includes('certificate'));
});

test('shared lifecycle gate allows corrected snapshot requests, not pending corrections or damaged summaries', t => {
	const { root, plan } = fixture(t);
	const { report, dir } = trial(root, 'baseline', 'pi');
	const row = report.attempts[0]; assert.ok(row.diagnostic);
	const hint = 'snapshot.unknown-key';
	row.diagnostic.events = [{ call: 1, reason: hint }];
	row.diagnostic.correction = { afterCall: 1, hint, nextCall: 2, result: 'accepted' };
	function replaceTrial() {
		const update = measurementReport(report, report, plan.baseline, report.attempts);
		rmSync(dir, { recursive: true });
		saveReport(dir, update); saveSummary(dir, [update], 0);
		return replay(root, plan).baseline.pi;
	}
	assert.equal(replaceTrial().clean, '1/1');
	writeFileSync(join(dir, 'summary.md'), 'damaged');
	assert.ok(replay(root, plan).baseline.pi.trials[0].gaps.includes('summary/export'));
	row.diagnostic.correction.result = 'sent';
	assert.equal(replaceTrial().clean, '0/1');
});

test('T9 rejection count cannot override events, including via CLI', t => {
	const { root, plan } = fixture(t); const { dir, report } = trial(root, 'baseline', 'pi', target);
	const row = report.attempts[0]; assert.ok(row.diagnostic); row.diagnostic.rejectedReplies = 0;
	writeFileSync(join(dir, row.reference), JSON.stringify(row)); writeFileSync(join(dir, 'run-runtime-v1-1.json'), JSON.stringify(report));
	writeFileSync(join(dir, 'summary.json'), JSON.stringify({ schemaVersion: 1, runs: [report], exportFailures: 0, cost: 'unknown' }));
	publish(root, 'plan.json', JSON.stringify(plan));
	const run = spawnSync(process.execPath, [fileURLToPath(new URL('./support/proposal-replay.ts', import.meta.url)), root], { encoding: 'utf8' });
	assert.equal(run.status, 1); assert.equal(JSON.parse(run.stdout).baseline.pi.rejections, 'N/A');
});

test('baseline without reproduction is diagnostics only; never tolerate missing checks or sidecars', t => {
	const { root, plan } = fixture(t);
	const baseline = { ...plan, candidate: undefined };
	const { dir, report } = trial(root, 'baseline', 'pi');
	trial(root, 'baseline', 'qwen'); trial(root, 'baseline', 'claude'); trial(root, 'baseline', 'codex');
	const result = replay(root, baseline);
	assert.equal(result.decision, 'diagnostics-only'); assert.equal(result.baseline.pi.corrections, 'N/A');
	assert.equal(replay(root, { ...baseline, consentVerified: undefined }).decision, 'blocked');
	rmSync(join(dir, report.attempts[0].reference));
	const gap = replay(root, baseline); assert.equal(gap.decision, 'blocked'); assert.equal(gap.baseline.pi.coverage, '3/4');
});

test('no reduction or different validated denominators cannot qualify', t => {
	const { root, plan } = fixture(t);
	for (const adapter of ['pi', 'qwen', 'codex', 'claude'] as const) {
		trial(root, 'baseline', adapter, target);
		trial(root, 'candidate', adapter, target, false, adapter === 'pi' ? 3 : 2);
	}
	const result = replay(root, plan);
	assert.equal(result.decision, 'blocked'); assert.ok(result.blockers.includes('pi: unmatched denominator'));
	assert.ok(result.blockers.includes('no demonstrated reduction'));
});

test('no other route regression, mixed digest, missing consent or mismatched limits allowed', t => {
	const { root, plan } = fixture(t); pair(root, ['toolCall', 'toolCall']);
	assert.ok(replay(root, plan).blockers.includes('codex: regression'));
	for (const patch of [{ baseline: 'c'.repeat(64) }, { runTimeoutMs: 1 }, { repeats: 2 }])
		assert.equal(replay(root, { ...plan, ...patch }).baseline.pi.complete, false);
	assert.throws(() => replay(root, { ...plan, models: { ...models, pi: 'openai-codex/model' } }));
});
