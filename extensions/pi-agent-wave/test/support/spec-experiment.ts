// Diagnostic data only. No provider, credential, graph or execution adapter.
import { canonical, runtimeDigest } from '../../lib/runtime-results.ts';
import { decodeRecipe } from '../../lib/implementation-spec/contract.ts';

const path = 'tests/architecture/test_hook_command_timer.py';
const task = `Add a failing timer test in ${path}`;
const fixed = { system: 'Only the current step is authorized. Leave future work untouched.',
	owned: [path], tool: 'submit_changes', model: 'alibaba/deepseek-v4.1-flash-1214', cutoffMs: 180000 };
function arm(id: string, effort: 'Max' | 'Low', request: typeof fixed & { task: string }) {
	return { id, effort, request, digest: runtimeDigest(request), bytes: Buffer.byteLength(canonical(request)) };
}
export function variants(value: unknown) {
	const recipe = decodeRecipe(value);
	if (recipe.kind !== 'test' || recipe.artifacts.some(a => a.path !== path) ||
		canonical(recipe.cases.map(c => c.id)) !== canonical(['ok', 'failure', 'exists', 'local'])) throw new Error('invalid timer control');
	const clear = { ...fixed, task: `${task}.` };
	const detailed = { ...clear, recipe };
	return [arm('A', 'Max', { ...fixed, task: `${task}, then implement scripts/time-hook-command.py.` }),
		arm('B', 'Max', clear), arm('C', 'Max', detailed), arm('D', 'Low', structuredClone(detailed))] as const;
}

type Trial = { firstDeltaMs?: number; firstToolMs?: number; inputTokens?: number; outputTokens?: number; cachedTokens?: number; arm: string; schema?: boolean; owned?: boolean; proof?: boolean; submissionMs?: number; proofMs?: number; failure?: string };
function duration(ms: unknown): ms is number { return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0; }
function aggregate(rows: readonly Trial[]) {
	let verified = 0, schemaValid = 0, missing = 0, providerErrors = 0, timeouts = 0;
	for (const row of rows) {
		if (row.schema === true) schemaValid++;
		if (row.failure === 'provider') providerErrors++;
		else if (row.failure === 'timeout' || (duration(row.submissionMs) && row.submissionMs > fixed.cutoffMs)) timeouts++;
		else if (row.schema === false || row.owned === false || row.proof === false) continue;
		else if (!row.failure && row.schema === true && row.owned === true && row.proof === true &&
			duration(row.submissionMs) && duration(row.proofMs)) verified++;
		else missing++;
	}
	return { started: rows.length, verified, schemaValid, missing, providerErrors, timeouts, rate: rows.length ? verified / rows.length : null };
}
// Wilson score interval for the verified fraction; empty arms are not evidence of failure.
function interval(successes: number, n: number) {
	if (!n) return null;
	const z = 1.959963984540054;
	const p = successes / n;
	const centre = p + z*z/(2*n);
	const radius = z*Math.sqrt((p*(1-p) + z*z/(4*n))/n);
	const scale = 1 + z*z/n;
	return [Math.max(0,(centre-radius)/scale), Math.min(1,(centre+radius)/scale)] as const;
}

export function report(rows: readonly Trial[]) {
	const counts = summarize(rows);
	function armReport(id: keyof typeof counts) {
		const trials = rows.filter(t => t.arm === id);
		function metric(key: keyof Trial) {
			const values = trials.map(t => t[key]).filter(duration);
			return {observed:values.length,missing:trials.length-values.length,total:values.reduce((sum,n) => sum+n,0)};
		}
		const {verified,started} = counts[id];
		return {...counts[id],interval95:interval(verified,started),
			timing:{firstDeltaMs:metric('firstDeltaMs'),firstToolMs:metric('firstToolMs'),submissionMs:metric('submissionMs'),proofMs:metric('proofMs')},
			usage:{inputTokens:metric('inputTokens'),outputTokens:metric('outputTokens'),cachedTokens:metric('cachedTokens')}};
	}
	return {A:armReport('A'),B:armReport('B'),C:armReport('C'),D:armReport('D')};
}

export function summarize(rows: readonly Trial[]) {
	if (rows.some(row => !['A', 'B', 'C', 'D'].includes(row.arm))) throw new Error('invalid arm');
	const group = (id: string) => aggregate(rows.filter(row => row.arm === id));
	return { A: group('A'), B: group('B'), C: group('C'), D: group('D') };
}
