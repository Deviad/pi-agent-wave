import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { packageRoot } from './support/repoRoot.ts';
import { matrixRoutes, verifyRun, runRoutes } from './support/acpx-matrix-gate.mjs';

const env = { PI_WAVE_MATRIX_PI: 'example/model', PI_WAVE_MATRIX_CODEX: 'openai-codex/model', PI_WAVE_MATRIX_CLAUDE: 'claude-code/model' };
const routes = matrixRoutes(env);
const gate = join(packageRoot, 'test/support/acpx-matrix-gate.mjs');

test('no inherited switch, token file or target override can authorize spending', () => {
	for (const args of [[], ['--execute', '--dry-run'], ['--unknown']]) {
		const result = spawnSync(process.execPath, ['--experimental-strip-types', gate, ...args], { encoding: 'utf8', env: { ...env, RUN_REAL_ACPX_MATRIX: '1', ACPX_MATRIX_FILE: '/invalid' } });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /usage/i);
	}
});
test('dry run needs no credentials, images or route defaults', () => {
	const result = spawnSync(process.execPath, ['--experimental-strip-types', gate, '--dry-run'], { encoding: 'utf8', env: {} });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /headless/);
	assert.match(result.stdout, /PI_WAVE_MATRIX_CLAUDE/);
});
test('requires exact routes on the specified adapters before probing', () => {
	assert.deepEqual(routes.map(({ adapter }) => adapter), ['pi', 'codex', 'claude']);
	for (const model of ['', 'bad', 'openai-codex/model', '--arg/model', 'a/b\nsecret']) {
		assert.throws(() => matrixRoutes({ ...env, PI_WAVE_MATRIX_PI: model }), /PI_WAVE_MATRIX_PI/);
	}
});
test('release requires the two pinned Pi models; smoke never adds a paid route', () => {
	const release = { ...env, PI_WAVE_MATRIX_PI: 'alibaba/deepseek-v4.1-flash-1214', PI_WAVE_MATRIX_QWEN: 'alibaba/qwen4-max' };
	assert.equal(matrixRoutes(release).length, 3);
	assert.deepEqual(matrixRoutes(release, true).map(r => r.adapter), ['pi', 'pi', 'codex', 'claude']);
	assert.throws(() => matrixRoutes({ ...release, PI_WAVE_MATRIX_QWEN: 'alibaba/qwen3.8-flash' }, true));
	assert.throws(() => matrixRoutes({ ...release, PI_WAVE_MATRIX_PI: release.PI_WAVE_MATRIX_QWEN }, true));
});
test('a blocked preflight starts no workers; a failed execution stops the matrix', () => {
	const calls: string[] = [];
	assert.throws(() => runRoutes(routes, true, (route, mode) => {
		calls.push(mode);
		if (route.adapter === 'claude') throw new Error('blocked');
	}), /blocked/);
	assert.deepEqual(calls, ['preflight', 'preflight', 'preflight']);
	assert.throws(() => runRoutes(routes, true, (_, mode) => { if (mode === 'execute') throw new Error('failed'); }), /failed/);
});
test('requires durable cancellation and a complete exact-model run with clean settlement', () => {
	const operations = ['thinker_split','search','search','thinker_synthesize'].map((node, id) => ({ node, id: `op_${id}`, selectedModel: env.PI_WAVE_MATRIX_PI, status: 'completed' }));
	const record = { contract: 'runtime-v1', runId: 'run_research', cancelledRunId: 'run_cancel', terminal: true, finalStatus: 'terminal', error: null, parked: false, failures: [], postSettlementFailures: [], retries: 0, modelFallbacks: 0, dispatches: 4, collects: 4, completions: 4, operations };
	verifyRun(record, routes[0]);
	for (const change of [{ cancelledRunId: null }, { cancelledRunId: record.runId }, { terminal: false }, { retries: 1 }, { postSettlementFailures: ['cleanup'] }, { failures: ['capture'] }, { collects: 3 }, { operations: operations.map(() => operations[0]) }]) {
		assert.throws(() => verifyRun({ ...record, ...change }, routes[0]));
	}
	assert.throws(() => verifyRun(record, routes[1]));
});
