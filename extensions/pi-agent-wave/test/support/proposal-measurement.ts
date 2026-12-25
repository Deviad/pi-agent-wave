import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { GraphStore } from '../../store.ts';
import { selectAcpAgent } from '../../lib/acpx-select.ts';
import { integerTokens, knownFailure, proposalReasons } from '../../lib/failure-diagnostic.ts';
import { parseProposalDiagnostic, projectProposal, readProposalEvidence, type ProposalEvidence } from '../../lib/proposal-diagnostic.ts';

const helper = fileURLToPath(new URL('./measurement-files.py', import.meta.url));
function files(op: string, root: string, path = '', data = '') {
	const result = spawnSync('python3', ['-I', '-B', helper], { input: JSON.stringify([op, root, path, data]), maxBuffer: 2 * 1024 * 1024 });
	if (result.status !== 0) throw new Error('measurement evidence unavailable');
	return result.stdout;
}
export function publish(root: string, path: string, data: string) { files('publish', root, path, data); }
export function preflightEvidence(root: string) { files('preflight', root); }
export function privateDirectory(root: string) { files('directory', root); }
export function read(root: string, path: string): unknown {
	return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files('read', root, path)), integerTokens);
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function check(ok: unknown): asserts ok { if (!ok) throw new Error('invalid measurement evidence'); }
function count(v: unknown) { check(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0); return v; }
function choice(v: unknown, values: string[]) { check(typeof v === 'string' && values.includes(v)); return v; }
function id(v: unknown, prefix: string) {
	check(typeof v === 'string' && v.startsWith(prefix) && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v.slice(prefix.length)));
	return v;
}
function hash(v: unknown) { check(typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)); return v; }
const nodes = ['thinker_split', 'search', 'thinker_synthesize', 'thinker_plan', 'implement', 'review', 'test', 'audit', 'source_search'];
type Route = { model: string; adapter: string };
function validateRoute({ model, adapter }: Route) {
	check(typeof model === 'string' && model.length <= 256 && /^[\w][\w.-]*\/[\w][\w.:/-]*$/.test(model) && !model.includes('..') && selectAcpAgent(model) === adapter);
	return { model, adapter };
}
function legacyLine(v: unknown) {
	check(typeof v === 'string' && v.length <= 180);
	const match = /^call (?:unknown|[1-9]\d{0,15}): ([\w.-]+)(?:: (?:no non-thinking blocks|(?:text|toolCall|other)(?: \+ (?:text|toolCall|other)){0,2}(?: \(at least four blocks\))?))?$/.exec(v);
	check(match && (proposalReasons.has(match[1]) || ['missing-field', 'tool-unavailable'].includes(match[1])));
	return v;
}
function attemptRecord(input: unknown, route: Route, runId: string) {
	check(object(input) && input.runId === runId && input.model === route.model && input.adapter === route.adapter);
	const attemptBinding = hash(input.attemptBinding);
	const operationId = id(input.operationId, 'op_');
	const node = choice(input.node, nodes);
	const outcome = choice(input.outcome, ['running', 'exited', 'failed', 'cancelled', 'interrupted']);
	const { coverage, cause, legacy } = input;
	check(coverage === 'complete' || coverage === 'missing' || coverage === 'invalid' || coverage === 'partial' || coverage === 'conflict');
	check(cause == null || knownFailure(cause));
	check(legacy == null || (Array.isArray(legacy) && legacy.length <= 2));
	const diagnostic = parseProposalDiagnostic(input.diagnostic, attemptBinding);
	check((input.diagnostic == null || diagnostic) && (coverage !== 'complete' || diagnostic));
	check(!['missing', 'conflict'].includes(coverage) || (!diagnostic && !legacy));
	const evidence: ProposalEvidence = { coverage, cause: cause ?? undefined, diagnostic, legacy: legacy?.map(legacyLine) };
	const display = projectProposal(evidence);
	const primary = cause && cause !== 'proposal.invalid' ? cause : '';
	return { version: 1, runId, operationId, attemptBinding, node, ...validateRoute(route), outcome, cause: cause ?? null, coverage,
		diagnostic: diagnostic ?? null, legacy: evidence.legacy ?? null, compact: [primary, display.compact].filter(Boolean).join(' · '),
		expanded: [primary, display.expanded].filter(Boolean).join('\n'), reference: `proposal-diagnostics/${runId}/${attemptBinding}.json` };
}
export type MeasurementAttempt = ReturnType<typeof attemptRecord>;

/** Snapshot terminal attempts before retry can replace the operation's failure bundle. */
export function captureAttempts(dbPath: string, runId: string, route: Route, rows: Map<string, MeasurementAttempt>, operationId?: string) {
	const store = new GraphStore({ dbPath });
	try {
		const ledger = store.runtimeLedger(id(runId, 'run_'));
		let valid = true;
		for (const op of ledger.operations) {
			if (operationId && op.operationId !== operationId) continue;
			for (const attempt of op.attempts) {
				try {
					const { attemptKey, processState: outcome, selectedModel: model, agent: adapter } = attempt;
					const binding = createHash('sha256').update(attemptKey).digest('hex');
					const previous = rows.get(binding);
					if (previous && previous.outcome !== 'running') continue;
					const identity = { runId, operationId: op.operationId, attemptKey };
					const evidence = readProposalEvidence(dbPath, identity);
					if (outcome === 'running' && evidence.coverage === 'complete') evidence.coverage = 'partial';
					rows.set(binding, attemptRecord({ runId, operationId: op.operationId, attemptBinding: binding, node: op.node, model, adapter, outcome, ...evidence }, route, runId));
				} catch { valid = false; }
			}
		}
		return valid;
	} finally { store.close(); }
}

function operation(v: unknown, route: Route) {
	check(object(v) && v.selectedModel === route.model);
	return { id: id(v.id, 'op_'), node: choice(v.node, nodes), status: choice(v.status, ['pending', 'running', 'completed', 'failed', 'cancelled', 'blocked']), selectedModel: route.model };
}
function phase(v: unknown) {
	check(object(v));
	return { kind: choice(v.kind, ['init', 'dispatch', 'collect', 'decide', 'retry', 'integrate', 'backoff']), ms: count(v.ms),
		operationId: v.operationId === null ? null : id(v.operationId, 'op_'), node: v.node === null ? null : choice(v.node, nodes) };
}
function verdict(v: unknown) {
	check(object(v));
	return { operationId: id(v.operationId, 'op_'), node: choice(v.node, nodes), verdict: v.verdict === null ? null : choice(v.verdict, ['PASS', 'FAIL', 'GREEN', 'NOT_OK', 'DONE', 'BLOCKED']) };
}
function integration(v: unknown) {
	check(object(v));
	return { operationId: id(v.operationId, 'op_'), state: v.state === 'applied' || v.state === 'not-needed' ? v.state : 'unknown', changes: count(v.changes) };
}
function watchCounts(input: Record<string, unknown>) {
	if (Array.isArray(input.watchSamples)) {
		let agentRows = 0, rowsWithActivity = 0;
		for (const sample of input.watchSamples) {
			if (!object(sample) || !Array.isArray(sample.agents)) return null;
			agentRows += sample.agents.length;
			for (const agent of sample.agents) if (object(agent) && typeof agent.lastActivity === 'string' && agent.lastActivity.trim()) rowsWithActivity++;
		}
		return { samples: input.watchSamples.length, agentRows, rowsWithActivity };
	}
	if (input.watch == null) return null;
	check(object(input.watch));
	const samples = count(input.watch.samples), agentRows = count(input.watch.agentRows), rowsWithActivity = count(input.watch.rowsWithActivity);
	check(rowsWithActivity <= agentRows && (samples > 0 || !agentRows));
	return { samples, agentRows, rowsWithActivity };
}
export function measurementReport(input: unknown, route: Route, digest: string, attempts: readonly unknown[], sweepFailed = false) {
	check(object(input) && input.contract === 'runtime-v1' && typeof input.terminal === 'boolean' && typeof input.parked === 'boolean');
	check(Array.isArray(input.operations) && Array.isArray(input.failures) && Array.isArray(input.postSettlementFailures));
	const runId = input.runId === null ? null : id(input.runId, 'run_');
	const cancelledRunId = input.cancelledRunId == null ? null : id(input.cancelledRunId, 'run_');
	check(runId || !attempts.length);
	const rows = attempts.map(a => attemptRecord(a, route, runId ?? ''));
	check(new Set(rows.map(a => a.attemptBinding)).size === rows.length);
	const dispatches = count(input.dispatches);
	const phases = Array.isArray(input.phases) ? input.phases.map(phase) : [];
	const sum = (kind: string) => phases.reduce((total, p) => total + (p.kind === kind ? p.ms : 0), 0);
	const verdicts = Array.isArray(input.verdicts) ? input.verdicts.map(verdict) : [];
	const integrations = Array.isArray(input.integrations) ? input.integrations.map(integration) : [];
	const workspaceChanged = object(input.workspace) && typeof input.workspace.status === 'string' ? !!input.workspace.status.trim() : typeof input.workspaceChanged === 'boolean' ? input.workspaceChanged : null;
	const coverage = sweepFailed ? 'write-failed' : !rows.length ? 'missing' : rows.length === dispatches && rows.every(a => a.coverage === 'complete') ? 'complete' : 'partial';
	return { version: 1, productionSourceSha256: hash(digest), ...validateRoute(route), contract: 'runtime-v1', repeat: count(input.repeat), runId, cancelledRunId,
		graph: choice(input.graph, ['research', 'operations', 'build']), transport: choice(input.transport, ['headless']), runTimeoutMs: count(input.runTimeoutMs),
		terminal: input.terminal, parked: input.parked, finalStatus: input.finalStatus === null ? null : choice(input.finalStatus, ['active', 'terminal', 'blocked', 'deferred', 'awaiting_user', 'cancelled']),
		totalMs: count(input.totalMs), dispatches, collects: count(input.collects), completions: count(input.completions), retries: count(input.retries), modelFallbacks: count(input.modelFallbacks),
		phases, dispatchMs: sum('dispatch'), collectMs: sum('collect'), completionMs: sum('decide'), integrateMs: sum('integrate'), backoffMs: sum('backoff'), verdicts, integrations, workspaceChanged, watch: watchCounts(input),
		operations: input.operations.map(op => operation(op, route)), failures: input.failures.map(() => 'measurement failure; detail unavailable'),
		postSettlementFailures: input.postSettlementFailures.map(() => 'post-settlement failure; detail unavailable'), error: input.error === null ? null : 'measurement error; detail unavailable', coverage, attempts: rows };
}
export type MeasurementReport = ReturnType<typeof measurementReport>;
export function finished(report: MeasurementReport) {
	const { contract, repeat, runId, finalStatus: status, terminal, totalMs, dispatches, retries, modelFallbacks, error, coverage } = report;
	return { contract, repeat, runId, status, terminal, totalMs, dispatches, retries, modelFallbacks, error, coverage,
		failures: report.failures.length, postSettlementFailures: report.postSettlementFailures.length, proposals: report.attempts.map(a => a.compact).filter(Boolean) };
}
export function markdown(report: MeasurementReport) {
	const lines = [`## ${report.contract} · repeat ${report.repeat} · ${report.model}`, '',
		`${report.runId ?? 'not started'} · ${report.finalStatus ?? 'unknown'} · ${report.totalMs} ms · ${report.dispatches} dispatches · ${report.completions} completions · ${report.retries} retries · ${report.modelFallbacks} fallbacks`,
		`Failures: ${report.failures.length} · post-settle: ${report.postSettlementFailures.length} · coverage: ${report.coverage}`,
		report.watch ? `Watch samples: ${report.watch.samples} · agent rows: ${report.watch.agentRows} · with activity: ${report.watch.rowsWithActivity}` : 'Watch: unavailable',
		`Verdicts: ${report.verdicts.map(v => `${v.node}=${v.verdict ?? 'none'}`).join(' ') || '-'} · workspace changed: ${report.workspaceChanged ?? 'unknown'}`, report.error ?? ''];
	for (const a of report.attempts) lines.push('', `### ${a.node} · ${a.outcome} · ${a.coverage}`, '', a.expanded.replaceAll('\n', '  \n'), '', `[Private measurement evidence](${a.reference})`);
	return lines.join('\n') + '\n';
}
export function saveReport(root: string, report: MeasurementReport) {
	for (const row of report.attempts) publish(root, row.reference, json(row));
	publish(root, `run-runtime-v1-${report.repeat}.json`, json(report));
}
export function finishMeasurement(root: string, keep: boolean, directory: string, build: () => MeasurementReport) {
	try {
		const report = build();
		saveReport(directory, report);
		return report;
	} catch { console.error('measurement export: write-failed'); }
	finally {
		if (keep) console.log(JSON.stringify({ keptRunRoot: root }));
		else rmSync(root, { recursive: true, force: true });
	}
}
function summary(runs: MeasurementReport[], failed: number) {
	return { schemaVersion: 1, runs, exportFailures: failed, cost: 'unknown' };
}
function summaryMarkdown(runs: MeasurementReport[], failed: number) {
	return `# Matched live measurement\n\nCost unknown. Automatic acceptance, not independent review. Export failures: ${failed}.\n\n` + runs.map(markdown).join('\n');
}
export function markExportFailure(root: string) {
	try { publish(root, 'export-failed.json', json({ coverage: 'write-failed' })); }
	catch { console.error('measurement failure marker unavailable'); }
}
export function saveSummary(root: string, runs: MeasurementReport[], failed: number) {
	try {
		if (failed) markExportFailure(root);
		publish(root, 'summary.md', summaryMarkdown(runs, failed));
		publish(root, 'summary.json', json(summary(runs, failed)));
	} catch (error) { markExportFailure(root); throw error; }
}
export function completeSummary(root: string, report: MeasurementReport) {
	try {
		files('summary', root, '', summaryMarkdown([report], 0));
		return isDeepStrictEqual(read(root, 'summary.json'), summary([report], 0));
	} catch { return false; }
}

/** Reconstruct every field, including presentation and links, before crossing the scratch boundary. */
export function promote(root: string, destination: string, route: Route, digest: string) {
	const source = read(root, 'run-runtime-v1-1.json');
	check(object(source) && source.repeat === 1 && source.graph === 'research' && Array.isArray(source.attempts));
	const report = measurementReport(source, route, digest, source.attempts, source.coverage === 'write-failed');
	check(isDeepStrictEqual(source, report));
	for (const row of report.attempts) check(isDeepStrictEqual(read(root, row.reference), row));
	const exported = completeSummary(root, report);
	saveReport(destination, report);
	saveSummary(destination, [report], exported ? 0 : 1);
	return { report, exported };
}
