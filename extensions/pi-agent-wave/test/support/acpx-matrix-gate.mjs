import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { markExportFailure, preflightEvidence, privateDirectory, promote, publish } from './proposal-measurement.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectAcpAgent } from '../../lib/acpx-select.ts';
import { productionSourceDigest } from '../../scripts/production-audit.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const driver = fileURLToPath(new URL('./runtime-measure.ts', import.meta.url));
const adapters = ['pi', 'codex', 'claude'];
const variable = adapter => `PI_WAVE_MATRIX_${adapter.toUpperCase()}`;

export const releaseSlots = ['pi', 'qwen', 'codex', 'claude'];
const piPins = new Map([['pi', 'alibaba/deepseek-v4.1-flash-1214'], ['qwen', 'alibaba/qwen4-max']]);

export function matrixRoutes(env, release = false) {
	return (release ? releaseSlots : adapters).map(slot => {
		const adapter = slot === 'qwen' ? 'pi' : slot;
		const key = variable(slot);
		const model = env[key];
		if (typeof model !== 'string' || model.length > 256 || model.includes('..') || !/^[\w][\w.-]*\/[\w][\w.:/-]*$/.test(model) || selectAcpAgent(model) !== adapter) {
			throw new Error(`${key} must name an exact provider/model for ${adapter}`);
		}
		if (release && piPins.has(slot) && model !== piPins.get(slot)) throw new Error(`${key} must name ${piPins.get(slot)}`);
		return { adapter, model, slot };
	});
}

export function runRoutes(routes, execute, run) {
	for (const route of routes) run(route, 'preflight');
	if (execute) for (const route of routes) run(route, 'execute');
}

export function verifyRun(record, { model }) {
	assert.equal(record.contract, 'runtime-v1');
	assert.match(record.runId, /^run_[\w-]+$/);
	assert.match(record.cancelledRunId, /^run_[\w-]+$/);
	assert.notEqual(record.runId, record.cancelledRunId);
	assert.equal(record.terminal, true);
	assert.equal(record.finalStatus, 'terminal');
	assert.equal(record.error, null);
	assert.equal(record.parked, false);
	assert.deepEqual(record.failures, []);
	assert.deepEqual(record.postSettlementFailures, []);
	assert.equal(record.retries, 0);
	assert.equal(record.modelFallbacks, 0);
	const nodes = ['thinker_split', 'search', 'search', 'thinker_synthesize'];
	for (const key of ['dispatches', 'collects', 'completions']) assert.equal(record[key], nodes.length);
	assert.deepEqual(record.operations.map(op => op.node).sort(), nodes.sort());
	assert.equal(new Set(record.operations.map(op => op.id)).size, nodes.length);
	for (const op of record.operations) {
		assert.equal(op.status, 'completed');
		assert.equal(op.selectedModel, model);
	}
}

/** @param {import('../../lib/proposal-diagnostic.ts').ProposalDiagnostic} facts */
function successfulHistory({ events, correction, rejectedReplies }) {
	if (!correction) return events.length === 0 && rejectedReplies === 0;
	// Parsing binds the correction to the first event. Snapshot failures aren't rejected replies.
	return correction.result === 'accepted' && events.length === 1 &&
		rejectedReplies === (events[0].reason.startsWith('snapshot.') ? 0 : 1);
}

/** @param {import('./proposal-measurement.ts').MeasurementReport} report */
export function verifyMeasurement(report, route) {
	verifyRun(report, route);
	assert.equal(report.coverage, 'complete');
	for (const op of report.operations) {
		const row = report.attempts.find(a => a.operationId === op.id && a.node === op.node);
		assert.ok(row && row.outcome === 'exited' && row.cause === null && row.coverage === 'complete');
		const facts = row.diagnostic;
		assert.ok(facts && facts.validatedReplies > 0 && facts.calls === facts.validatedReplies);
		assert.ok(successfulHistory(facts));
	}
}

/** @param {(command: string, args: string[], options: import('node:child_process').SpawnSyncOptions) => { status: number | null }} spawn */
export function measure(route, mode, evidence, spawn = spawnSync) {
	const { adapter, model, slot = adapter } = route;
	if (slot !== adapter && !(slot === 'qwen' && adapter === 'pi' && model === piPins.get(slot))) throw new Error('invalid matrix slot');
	if (!adapters.includes(adapter)) throw new Error('invalid matrix adapter');
	const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'wave-matrix-'));
	let failed = false;
	try {
		const destination = mode === 'execute' ? join(evidence.directory, slot) : undefined;
		if (destination) preflightEvidence(destination);
		const result = spawn(process.execPath, ['--experimental-strip-types', driver, `--${mode}`, '--model', model,
			'--graph', 'research', '--transport', 'headless', '--repeats', '1', '--evidence-dir', scratch,
			'--stop-on-failure', '--matrix-lifecycle'], { cwd: root, shell: false, stdio: 'ignore' });
		let promoted;
		if (destination) {
			try { promoted = promote(scratch, destination, { adapter, model }, evidence.digest); }
			catch { markExportFailure(destination); console.error(`${adapter} measurement export unavailable`); }
		}
		const record = promoted?.report;
		if (result.status !== 0) throw new Error(`${adapter} ${mode} failed (exit ${result.status ?? 'unknown'}); coverage: ${record?.coverage ?? 'unavailable'}${mode === 'execute' && !promoted?.exported ? '; export failed' : ''}`);
		if (mode !== 'execute') return;
		if (!promoted?.exported) throw new Error(`${adapter} measurement export failed`);
		try { verifyMeasurement(record, route); } catch { throw new Error(`${adapter} lifecycle or settlement evidence failed validation`); }
		const { runId, cancelledRunId, completions } = record;
		publish(evidence.directory, `${slot}.json`, JSON.stringify({ adapter, model, runId, cancelledRunId, completions,
			productionSourceSha256: evidence.digest }));
	} catch (error) { failed = true; throw error; }
	finally {
		try { rmSync(scratch, { recursive: true, force: true }); }
		catch { if (!failed) throw new Error('matrix cleanup failed'); console.error('matrix cleanup failed'); }
	}
}

function main(args) {
	const release = args.length === 2 && args[1] === '--release';
	const slots = release ? releaseSlots : adapters;
	if ((!release && args.length !== 1) || !['--dry-run', '--preflight', '--execute'].includes(args[0])) {
		throw new Error('Usage: npm run test:acpx -- (--dry-run | --preflight | --execute) [--release]');
	}
	if (args[0] === '--dry-run') {
		console.log(JSON.stringify({ transport: 'headless', graph: 'research', models: slots.map(variable), workersStarted: 0 }));
		return;
	}
	const routes = matrixRoutes(process.env, release);
	const execute = args[0] === '--execute';
	const digest = productionSourceDigest(root);
	const parent = join(root, 'agent-output', 'production-acpx-worker-backend');
	let directory;
	runRoutes(routes, execute, (route, mode) => {
		try {
			if (mode === 'execute' && !directory) {
				privateDirectory(parent);
				directory = mkdtempSync(join(parent, 'vm-matrix-'));
			}
			measure(route, mode, { directory, digest });
		} catch (error) {
			const blocked = mode === 'execute' ? slots.slice(slots.indexOf(route.slot) + 1) : slots;
			const status = JSON.stringify({ failed: route.slot, blocked, productionSourceSha256: digest });
			console.error(status);
			if (directory) {
				try { publish(directory, 'matrix-failure.json', status); }
				catch { console.error('matrix failure export unavailable'); }
			}
			try { if (digest !== productionSourceDigest(root)) console.error('production sources changed during matrix'); }
			catch { console.error('matrix source digest unavailable'); }
			throw error;
		}
	});
	if (digest !== productionSourceDigest(root)) throw new Error('production sources changed during matrix');
	console.log(JSON.stringify(execute ? { tests: routes.length, pass: routes.length, fail: 0, skipped: 0, directory }
		: { preflight: routes.length, workersStarted: 0 }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { main(process.argv.slice(2)); }
	catch (error) {
		console.error(error.code ? 'matrix unavailable; detail unavailable' : error.message);
		process.exitCode = 1;
	}
}
