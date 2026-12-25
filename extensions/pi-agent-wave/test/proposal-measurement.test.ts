import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphStore } from '../store.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { measure } from './support/acpx-matrix-gate.mjs';
import { captureAttempts, finishMeasurement, measurementReport, saveReport, saveSummary, publish, markdown, finished, type MeasurementAttempt } from './support/proposal-measurement.ts';

const model = 'openai-codex/gpt-5.6-sol';
const route = { adapter: 'codex', model } as const;
const digest = 'a'.repeat(64);
const marker = '\x1b[31m/Users/hidden/MARKER sk-synthetic-private';
const filename = 'run-runtime-v1-1.json';
function temp(t: TestContext) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), 'proposal-test-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}
function scan(root: string) {
	for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
		const path = join(root, name), stat = statSync(path);
		assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600);
		if (stat.isFile()) assert.doesNotMatch(readFileSync(path, 'utf8'), /MARKER|sk-synthetic|Users|\x1b|\\u001b/);
	}
}
function raw(runId: string) {
	return { runId, graph: 'research', transport: 'headless', runTimeoutMs: 1200000, repeat: 1, contract: 'runtime-v1', cancelledRunId: `run_${randomUUID()}`, terminal: false, finalStatus: 'active', parked: false,
		totalMs: 42, dispatches: 1, collects: 1, completions: 0, retries: 0, modelFallbacks: 0, operations: [], failures: [marker], postSettlementFailures: [marker], error: marker,
		ledgerPath: marker, runRoot: marker, privateRunDirs: [marker], watchSamples: [{ agents: [{ lastActivity: marker }, { lastActivity: null }], panes: [{ paneLastLine: marker }] }], progress: [marker], phases: [{ kind: 'init', ms: 1, node: null, operationId: null, detail: { error: marker } }], verdicts: [{ node: 'review', operationId: `op_${randomUUID()}`, verdict: 'PASS', answerExcerpt: marker }], workspace: { diff: marker } };
}

test('T4: failed synthesis survives supersession, corrected success and graph removal', t => {
	const root = temp(t), directory = temp(t), dbPath = join(root, 'graph.db');
	const store = new GraphStore({ dbPath });
	const policy = { input: { kind: 'model' as const, model, reason: 'test' }, routes: ['thinker', 'searcher'].map(role => ({ role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })) };
	const { runId } = store.initRun('test', 'research', marker, policy);
	const dir = join(root, 'evidence', runId); mkdirSync(dir, { recursive: true });
	const answer = new RuntimeContentStore(dbPath).retain(Buffer.from(marker));
	const attempts = new Map<string, MeasurementAttempt>();
	const worker = join(root, 'worker'); mkdirSync(worker); writeFileSync(join(worker, 'raw'), marker);
	try {
		for (const stage of ['thinker_split', 'search', 'fail', 'success']) {
			const op = store.next(runId).operations[0];
			assert.equal(op.node, ['fail', 'success'].includes(stage) ? 'thinker_synthesize' : stage);
			const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: op.node === 'search' ? 'searcher' : 'thinker', modelAttempt: 0, transientAttempt: op.transient_attempts, selectedModel: model, agent: 'codex' });
			store.beginRuntimeAttempt({ identity, sessionId: stage, requestId: null, policyDigest: store.policy(runId).digest });
			const { attemptKey } = identity;
			const binding = createHash('sha256').update(attemptKey).digest('hex');
			const failed = stage === 'fail';
			const event = { call: 1, reason: 'blocks', kinds: ['text', 'toolCall'], count: 2 };
			const diagnostic = { version: 1, binding, calls: 2, validatedReplies: 2, rejectedReplies: failed ? 2 : 1, events: failed ? [event, { ...event, call: 2 }] : [event], correction: { afterCall: 1, hint: 'blocks', nextCall: 2, result: failed ? 'rejected' : 'accepted' } };
			writeFileSync(join(dir, `proposal-${binding}.json`), JSON.stringify({ version: 1, binding, runId, operationId: op.id, diagnostic, coverage: 'complete' }), { mode: 0o600 });
			if (failed) {
				writeFileSync(join(dir, `failure-${op.id}.json`), JSON.stringify({ runId, operationId: op.id, attemptKey, vmFailure: 'proposal.invalid', proposalDiagnostic: diagnostic, error: marker }), { mode: 0o600 });
				store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'failed', error: `ACPX worker failed ${marker}`, exitCode: 1 } });
				captureAttempts(dbPath, runId, route, attempts);
				store.retryRuntimeAttempt({ runId, operationId: op.id });
			} else {
				store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, candidate: { kind: 'research', answer, sources: [] }, observation: { sessionId: stage, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: null } });
				store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'test', verdict: stage === 'thinker_split' ? 'READY' : 'DONE', payload: stage === 'thinker_split' ? { slices: [{ id: 'one', name: 'one', task: 'search', ownedPaths: [] }] } : {} });
			}
		}
	} finally { store.close(); }
	const report = finishMeasurement(root, false, directory, () => {
		assert.ok(captureAttempts(dbPath, runId, route, attempts));
		return measurementReport(raw(runId), route, digest, [...attempts.values()]);
	});
	assert.ok(report && !existsSync(root) && !existsSync(worker));
	assert.doesNotMatch(JSON.stringify(finished(report)), /MARKER|sk-synthetic|Users|\\u001b/);
	assert.match(JSON.stringify(finished(report)), /Invalid proposal: text \+ toolCall; correction rejected/);
	assert.deepEqual(report.watch, { samples: 1, agentRows: 2, rowsWithActivity: 1 });
	assert.equal(report.attempts.length, 4);
	const rows = report.attempts.filter(a => a.node === 'thinker_synthesize');
	assert.equal(rows.length, 2);
	assert.deepEqual(rows.map(a => a.diagnostic?.correction?.result).sort(), ['accepted', 'rejected']);
	for (const row of rows) assert.equal(JSON.parse(readFileSync(join(directory, row.reference!), 'utf8')).attemptBinding, row.attemptBinding);
	assert.match(markdown(report), /Invalid provider proposal/);
	assert.match(markdown(report), /one block requested · accepted/);
	const matrix = temp(t);
	const stderr = t.mock.method(console, 'error', () => {});
	let scratch = '';
	assert.throws(() => measure(route, 'execute', { directory: matrix, digest }, (exe, args) => {
		scratch = args[args.indexOf('--evidence-dir') + 1];
		return spawnSync(exe, ['--experimental-strip-types', '--input-type=module', '-e', `import fs from 'node:fs';
			const {saveReport} = await import(process.argv[4]);
			saveReport(process.argv[2], JSON.parse(fs.readFileSync(process.argv[1], 'utf8')));
			fs.writeFileSync(process.argv[2] + '/foreign.log', process.argv[3]);
			console.error(process.argv[3]); process.exitCode = 17;`, join(directory, filename), scratch, marker, new URL('./support/proposal-measurement.ts', import.meta.url).href]);
	}), /exit 17.*partial/);
	assert.ok(scratch && !existsSync(scratch));
	assert.equal(stderr.mock.calls.length, 0);
	const promoted = join(matrix, 'codex');
	assert.deepEqual(JSON.parse(readFileSync(join(promoted, filename), 'utf8')), report);
	for (const row of report.attempts) assert.ok(existsSync(join(promoted, row.reference)));
	assert.match(readFileSync(join(promoted, 'summary.md'), 'utf8'), /Invalid provider proposal/);
	assert.ok(existsSync(join(promoted, 'export-failed.json')));
	assert.equal(JSON.parse(readFileSync(join(promoted, 'summary.json'), 'utf8')).exportFailures, 1);
	scan(matrix); scan(directory);
});

for (const kind of ['valid', 'absent', 'partial', 'hostile', 'digest', 'route', 'link']) test(`T5: nonzero child, ${kind}`, t => {
	const directory = temp(t); let scratch = '';
	const stderr = t.mock.method(console, 'error', () => {});
	assert.throws(() => measure(route, 'execute', { directory, digest }, (_exe, args) => {
		scratch = args[args.indexOf('--evidence-dir') + 1];
		const report = measurementReport(raw(`run_${randomUUID()}`), route, digest, []);
		const path = join(scratch, filename);
		if (kind === 'link') symlinkSync(join(directory, 'missing'), path);
		else if (kind !== 'absent') writeFileSync(path, kind === 'partial' ? '{' : JSON.stringify({ ...report, ...(kind === 'hostile' ? { error: marker } : kind === 'digest' ? { productionSourceSha256: 'b'.repeat(64) } : kind === 'route' ? { model: 'wrong/model' } : {}) }), { mode: 0o600 });
		return { status: 17, stderr: marker };
	}), /codex execute failed.*17/);
	assert.ok(scratch && !existsSync(scratch));
	assert.equal(existsSync(join(directory, 'codex', filename)), kind === 'valid');
	assert.deepEqual(stderr.mock.calls.map(c => c.arguments), kind === 'valid' ? [] : [['codex measurement export unavailable']]);
	scan(directory);
});

for (const variant of ['clean', 'corrupt', 'incomplete', 'settlement', 'cause', 'zero', 'unresolved', 'missing-summary', 'failed-summary', 'bad-markdown', 'marked']) test(`T5/T6: zero exit still requires complete artifacts and lifecycle: ${variant}`, t => {
	const directory = temp(t);
	const runId = `run_${randomUUID()}`;
	const operations = ['thinker_split', 'search', 'search', 'thinker_synthesize'].map(node => ({ node, id: `op_${randomUUID()}`, selectedModel: model, status: 'completed' }));
	const rows = operations.map(({ node, id }): MeasurementAttempt => {
		const binding = createHash('sha256').update(id).digest('hex');
		return { ...route, runId, node, operationId: id, attemptBinding: binding, version: 1, outcome: 'exited', coverage: variant === 'incomplete' ? 'partial' : 'complete',
			diagnostic: { version: 1, binding, calls: variant === 'zero' ? 0 : 1, validatedReplies: variant === 'zero' ? 0 : 1,
				rejectedReplies: variant === 'unresolved' ? 1 : 0, events: variant === 'unresolved' ? [{ call: 1, reason: 'blocks', kinds: ['text'], count: 1 }] : [], correction: null }, cause: variant === 'cause' ? 'proposal.invalid' : null, legacy: null, compact: '', expanded: '', reference: '' };
	});
	const report = measurementReport({ ...raw(runId), operations, collects: 4, completions: 4, dispatches: 4, terminal: true, finalStatus: 'terminal', error: null,
		failures: [], postSettlementFailures: variant === 'settlement' ? [marker] : [] }, route, digest, rows);
	let scratch = '';
	const execute = () => measure(route, 'execute', { directory, digest }, (_exe, args) => {
		scratch = args[args.indexOf('--evidence-dir') + 1];
		saveReport(scratch, report);
		if (variant !== 'missing-summary') saveSummary(scratch, [report], variant === 'failed-summary' ? 1 : 0);
		if (variant === 'bad-markdown') writeFileSync(join(scratch, 'summary.md'), marker);
		if (variant === 'marked') publish(scratch, 'export-failed.json', '{}');
		if (variant === 'corrupt') writeFileSync(join(scratch, report.attempts[0].reference), JSON.stringify({ ...report.attempts[0], expanded: marker }));
		return { status: 0 };
	});
	if (variant === 'clean') execute(); else assert.throws(execute, /validation|coverage incomplete|export failed/);
	assert.equal(existsSync(join(directory, 'codex.json')), variant === 'clean');
	assert.ok(scratch && !existsSync(scratch));
	scan(directory);
});

test('T6: cleanup on export exception or denied publication, fixed stderr and no changed outcome', t => {
	const directory = temp(t);
	const stderr = t.mock.method(console, 'error', () => {});
	const stdout = t.mock.method(console, 'log', () => {});
	const record = raw(`run_${randomUUID()}`);
	const before = structuredClone(record);
	chmodSync(directory, 0o500);
	try {
		for (const fail of [true, false]) {
			const root = temp(t);
			assert.equal(finishMeasurement(root, false, directory, () => {
				if (fail) throw new Error(marker);
				return measurementReport(record, route, digest, []);
			}), undefined);
			assert.ok(!existsSync(root));
		}
	} finally { chmodSync(directory, 0o700); }
	assert.deepEqual(record, before);
	assert.deepEqual(stderr.mock.calls.map(c => c.arguments), [['measurement export: write-failed'], ['measurement export: write-failed']]);
	assert.equal(stdout.mock.calls.length, 0);
});

test('T6: exclusive private publication rejects swaps, traversal, partial duplicates and unsafe directories', t => {
	const dir = temp(t), outside = temp(t);
	publish(dir, 'safe/one.json', 'one'); publish(dir, 'safe/one.json', 'one');
	assert.throws(() => publish(dir, 'safe/one.json', 'two'));
	assert.equal(readFileSync(join(dir, 'safe/one.json'), 'utf8'), 'one');
	symlinkSync(outside, join(dir, 'swapped')); symlinkSync(join(outside, 'file'), join(dir, 'safe', 'bad'));
	for (const path of ['swapped/file', '../escape', 'safe/bad', 'safe', '/absolute']) assert.throws(() => publish(dir, path, marker));
	chmodSync(join(dir, 'safe'), 0o500);
	assert.throws(() => publish(dir, 'safe/new', marker));
	chmodSync(join(dir, 'safe'), 0o700);
	assert.deepEqual(readdirSync(outside), []);
});
