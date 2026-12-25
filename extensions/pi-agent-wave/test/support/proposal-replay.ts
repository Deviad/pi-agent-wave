import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { matrixRoutes, releaseSlots, verifyMeasurement } from './acpx-matrix-gate.mjs';
import { completeSummary, measurementReport, read, type MeasurementReport } from './proposal-measurement.ts';

type Adapter = 'pi' | 'codex' | 'claude';
type Slot = Adapter | 'qwen';
type Variant = 'baseline' | 'candidate';
type Plan = {
	models: Record<Slot, string>; repeats: number; runTimeoutMs: number; fixtureSha256: string;
	baseline: string; candidate?: string; target: string[];
	consentVerified?: unknown; offlinePassed?: unknown; independentReviewPassed?: unknown; cleanupVerified?: unknown; sourceDiffVerified?: unknown;
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
function validate(plan: unknown): asserts plan is Plan {
	if (!object(plan) || !object(plan.models) || !positive(plan.repeats) || plan.repeats > 1000 || !positive(plan.runTimeoutMs) ||
		!digest(plan.baseline) || (plan.candidate !== undefined && !digest(plan.candidate)) || !digest(plan.fixtureSha256) ||
		!Array.isArray(plan.target) || plan.target.length > 3 || !plan.target.every(k => ['text', 'toolCall', 'other'].includes(k)))
		throw new Error('invalid replay plan');
	matrixRoutes({ PI_WAVE_MATRIX_PI: plan.models.pi, PI_WAVE_MATRIX_QWEN: plan.models.qwen,
		PI_WAVE_MATRIX_CODEX: plan.models.codex, PI_WAVE_MATRIX_CLAUDE: plan.models.claude }, true);
	if (Object.keys(plan.models).length !== releaseSlots.length) throw new Error('unexpected release routes');
}
function matches(root: string, path: string, expected: unknown) {
	try { return equal(read(root, path), expected); } catch { return false; }
}
function exactFiles(root: string, expected: string[]) {
	try { return equal(readdirSync(root).sort(), expected.sort()); } catch { return false; }
}
function load(dir: string, adapter: Adapter, model: string, source: string, timeout: number) {
	const raw = read(dir, 'run-runtime-v1-1.json');
	if (!object(raw) || !Array.isArray(raw.attempts)) return;
	const report = measurementReport(raw, { adapter, model }, source, raw.attempts, raw.coverage === 'write-failed');
	if (equal(raw, report) && report.graph === 'research' && report.repeat === 1 && report.runTimeoutMs === timeout) return report;
}
function cleanRun(report: MeasurementReport) {
	try { verifyMeasurement(report, report); return true; } catch { return false; }
}
function ratio(n: number, d: number) { return d ? `${n}/${d}` : 'N/A'; }
function add(a: number, b: number) {
	if (!Number.isSafeInteger(a + b)) throw new Error('counter overflow');
	return a + b;
}
function score(root: string, plan: Plan, variant: Variant, slot: Slot, seen: Set<string>) {
	const adapter = slot === 'qwen' ? 'pi' : slot;
	const model = plan.models[slot], source = plan[variant];
	if (!source) throw new Error('missing source');
	const trials = [];
	let calls = 0, validated = 0, rejected = 0, blocks = 0, targeted = 0, sent = 0, accepted = 0, interrupted = 0;
	let observed = 0, complete = 0, started = 0, clean = 0;
	for (let repeat = 1; repeat <= plan.repeats; repeat++) {
		const base = join(root, variant, String(repeat)), dir = join(base, slot);
		let report;
		try { report = load(dir, adapter, model, source, plan.runTimeoutMs); } catch { /* Untrusted input: never print parser errors. */ }
		if (!report) { trials.push({ repeat, gaps: ['missing or inconsistent report'] }); continue; }
		const { runId, cancelledRunId, completions, dispatches, attempts, finalStatus, error, retries, modelFallbacks, parked } = report;
		const gaps: string[] = [];
		if (!completeSummary(dir, report)) gaps.push('summary/export');
		if (!matches(base, `${slot}.json`, { adapter, model, runId, cancelledRunId, completions, productionSourceSha256: source })) gaps.push('certificate');
		if (!exactFiles(base, [...releaseSlots, ...releaseSlots.map(a => `${a}.json`)])) gaps.push('matrix inventory');
		if (!exactFiles(dir, ['run-runtime-v1-1.json', 'summary.json', 'summary.md', 'proposal-diagnostics'])) gaps.push('report inventory');
		const ids = [runId, cancelledRunId, ...attempts.map(a => a.attemptBinding)].filter(id => id !== null);
		if (ids.some(id => seen.has(id)) || new Set(ids).size !== ids.length) { trials.push({ repeat, gaps: ['duplicate identity'] }); continue; }
		for (const id of ids) seen.add(id);
		if (runId) started++;
		if (cleanRun(report)) clean++; else gaps.push('lifecycle');
		if (report.coverage !== 'complete') gaps.push('coverage');
		observed = add(observed, Math.max(dispatches, attempts.length));
		const facts = attempts.map(row => {
			const { operationId, attemptBinding, node, outcome, cause, coverage, diagnostic, reference } = row;
			const identity = { operationId, attemptBinding, node, outcome, cause, coverage };
			if (!matches(dir, reference, row) || coverage !== 'complete' || !diagnostic) {
				gaps.push('attempt evidence'); return { ...identity, scored: false };
			}
			complete++;
			calls = add(calls, diagnostic.calls); validated = add(validated, diagnostic.validatedReplies);
			rejected = add(rejected, diagnostic.rejectedReplies);
			for (const event of diagnostic.events) if (event.reason === 'blocks') {
				blocks++;
				if (event.count === plan.target.length && equal(event.kinds, plan.target)) targeted++;
			}
			const correction = diagnostic.correction;
			if (correction && correction.nextCall !== null) sent++;
			if (correction?.result === 'accepted') accepted++;
			if (correction?.result === 'interrupted') interrupted++;
			return { ...identity, scored: true, diagnostic };
		});
		trials.push({ repeat, runId, cancelledRunId, finalStatus, parked, error, retries, modelFallbacks, dispatches, completions,
			failures: report.failures.length, postSettlementFailures: report.postSettlementFailures.length, facts, gaps });
	}
	return { adapter, model, productionSourceSha256: source, trials, calls, validated, rejected, targeted,
		rejections: ratio(rejected, validated), blocks: ratio(blocks, validated), targetRate: ratio(targeted, validated),
		corrections: ratio(accepted, sent), interrupted, coverage: ratio(complete, observed), clean: ratio(clean, started),
		complete: trials.every(t => !t.gaps.length) && clean === plan.repeats && complete === observed && validated > 0 };
}

/** A review recommendation only. No provider, graph or authorization side effects. */
export function replay(root: string, input: unknown) {
	validate(input);
	const plan = input;
	const seen = new Set<string>();
	function variant(name: Variant) {
		const route = (slot: Slot) => score(root, plan, name, slot, seen);
		return { pi: route('pi'), qwen: route('qwen'), codex: route('codex'), claude: route('claude') };
	}
	const baseline = variant('baseline'), candidate = plan.candidate ? variant('candidate') : undefined;
	const blockers: string[] = [];
	for (const key of ['consentVerified', 'offlinePassed', 'independentReviewPassed', 'cleanupVerified', 'sourceDiffVerified'] as const)
		if (plan[key] !== true) blockers.push(key);
	const slots = Array.from({ length: plan.repeats }, (_, i) => String(i + 1));
	if (!candidate && readdirSync(root).includes('candidate')) blockers.push('unplanned candidate');
	if (!exactFiles(join(root, 'baseline'), slots) || (candidate && !exactFiles(join(root, 'candidate'), slots))) blockers.push('trial inventory');
	if (candidate && plan.candidate === plan.baseline) blockers.push('unchanged source');
	let reproduced = false, improved = false;
	for (const adapter of ['pi', 'qwen', 'codex', 'claude'] as const) {
		const before = baseline[adapter], after = candidate?.[adapter];
		if (!before.complete || (after && !after.complete)) blockers.push(`${adapter}: incomplete`);
		if (before.targeted) reproduced = true;
		if (!after) continue;
		if (before.validated !== after.validated) blockers.push(`${adapter}: unmatched denominator`);
		if (after.rejected > before.rejected || after.targeted > before.targeted) blockers.push(`${adapter}: regression`);
		if (after.targeted < before.targeted) improved = true;
	}
	if (candidate ? !improved : reproduced) blockers.push(candidate ? 'no demonstrated reduction' : 'target reproduced; comparison required');
	const decision = blockers.length ? 'blocked' : candidate ? 'operator-review' : 'diagnostics-only';
	return { decision, blockers, cost: 'unknown', fixtureSha256: plan.fixtureSha256, graph: 'research', transport: 'headless',
		runTimeoutMs: plan.runTimeoutMs, repeats: plan.repeats, target: plan.target, baseline, candidate };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		if (process.argv.length !== 3) throw new Error();
		const root = resolve(process.argv[2]);
		const result = replay(root, read(root, 'plan.json'));
		console.log(JSON.stringify(result, null, 2));
		if (result.decision === 'blocked') process.exitCode = 1;
	} catch { console.error('Offline replay blocked: invalid plan or unavailable evidence'); process.exitCode = 1; }
}
