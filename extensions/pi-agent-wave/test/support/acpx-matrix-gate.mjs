import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectAcpAgent } from '../../lib/acpx-select.ts';
import { productionSourceDigest } from '../../scripts/production-audit.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const driver = fileURLToPath(new URL('./runtime-measure.ts', import.meta.url));
const adapters = ['pi', 'codex', 'claude'];
const variable = adapter => `PI_WAVE_MATRIX_${adapter.toUpperCase()}`;

export function matrixRoutes(env) {
	return adapters.map(adapter => {
		const key = variable(adapter);
		const model = env[key];
		if (!model || !/^[\w][\w.-]*\/[\w][\w.:/-]*$/.test(model) || selectAcpAgent(model) !== adapter) {
			throw new Error(`${key} must name an exact provider/model for ${adapter}`);
		}
		return { adapter, model };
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

function measure(route, mode, evidence) {
	const { adapter, model } = route;
	const scratch = mkdtempSync(join(tmpdir(), 'wave-matrix-'));
	try {
		const result = spawnSync(process.execPath, ['--experimental-strip-types', driver, `--${mode}`, '--model', model,
			'--graph', 'research', '--transport', 'headless', '--repeats', '1', '--evidence-dir', scratch,
			'--stop-on-failure', '--matrix-lifecycle'], { cwd: root, shell: false, stdio: 'ignore' });
		if (result.status !== 0) throw new Error(`${adapter} ${mode} failed; check the VM images, credentials and route`);
		if (mode !== 'execute') return;
		const record = JSON.parse(readFileSync(join(scratch, 'run-runtime-v1-1.json'), 'utf8'));
		try { verifyRun(record, route); } catch { throw new Error(`${adapter} lifecycle or settlement evidence failed validation`); }
		const { runId, cancelledRunId, completions } = record;
		writeFileSync(join(evidence.directory, `${adapter}.json`), JSON.stringify({ ...route, runId, cancelledRunId, completions,
			productionSourceSha256: evidence.digest }), { flag: 'wx', mode: 0o600 });
	} finally { rmSync(scratch, { recursive: true, force: true }); }
}

function main(args) {
	if (args.length !== 1 || !['--dry-run', '--preflight', '--execute'].includes(args[0])) {
		throw new Error('Usage: npm run test:acpx -- --dry-run | --preflight | --execute');
	}
	if (args[0] === '--dry-run') {
		console.log(JSON.stringify({ transport: 'headless', graph: 'research', models: adapters.map(variable), workersStarted: 0 }));
		return;
	}
	const routes = matrixRoutes(process.env);
	const execute = args[0] === '--execute';
	const digest = productionSourceDigest(root);
	const parent = join(root, 'agent-output', 'production-acpx-worker-backend');
	let directory;
	runRoutes(routes, execute, (route, mode) => {
		if (mode === 'execute' && !directory) {
			mkdirSync(parent, { recursive: true, mode: 0o700 });
			directory = mkdtempSync(join(parent, 'vm-matrix-'));
		}
		measure(route, mode, { directory, digest });
	});
	if (digest !== productionSourceDigest(root)) throw new Error('production sources changed during matrix');
	console.log(JSON.stringify(execute ? { tests: routes.length, pass: routes.length, fail: 0, skipped: 0, directory }
		: { preflight: routes.length, workersStarted: 0 }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
