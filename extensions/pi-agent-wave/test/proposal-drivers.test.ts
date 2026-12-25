import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function rehearsal(t: TestContext) {
	const home = mkdtempSync(join(realpathSync(tmpdir()), 'wave-offline-'));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const source = fileURLToPath(new URL('../', import.meta.url));
	const pkg = join(home, 'extensions/pi-agent-wave'), support = join(pkg, 'test/support');
	mkdirSync(support, { recursive: true }); mkdirSync(join(pkg, 'scripts'));
	for (const name of ['runtime-measure.ts', 'acpx-matrix-gate.mjs', 'measurement-files.py', 'proposal-measurement.ts'])
		copyFileSync(join(source, 'test/support', name), join(support, name));
	for (const name of ['store.ts', 'lib']) symlinkSync(join(source, name), join(pkg, name));
	copyFileSync(join(source, 'scripts/production-audit.ts'), join(pkg, 'scripts/production-audit.ts'));
	copyFileSync(join(source, 'test/support/measurement-offline.mjs'), join(pkg, 'index.ts'));
	writeFileSync(join(pkg, 'package.json'), '{"type":"module"}');
	writeFileSync(join(pkg, 'scripts/doctor.mjs'), 'export const inspectRouteCredential = () => ({usable:true});');
	for (const file of ['Image', 'noble-server-cloudimg-arm64-root.tar.xz']) writeFileSync(join(home, file), '');
	for (const command of ['pi', 'swiftc', 'codesign']) writeFileSync(join(home, command), `#!/bin/sh\necho '{"status":"ready"}'\n`, { mode: 0o700 });
	const trace = join(home, 'trace'); writeFileSync(trace, '');
	const output = join(home, 'agent-output');
	function run(matrix: boolean, scenario = '', ...args: string[]) {
		const cli = matrix ? 'acpx-matrix-gate.mjs' : 'runtime-measure.ts';
		const result = spawnSync(process.execPath, [join(support, cli), '--execute', ...args], { cwd: home, encoding: 'utf8', timeout: 60000,
			env: { HOME: home, TMPDIR: home, PATH: `${home}:${dirname(process.execPath)}:${process.env.PATH}`, PI_CODING_AGENT_DIR: home, PI_WAVE_VM_IMAGES: home,
				GIT_CONFIG_NOSYSTEM: '1', SCENARIO: scenario, PI_WAVE_MATRIX_PI: 'alibaba/deepseek-v4.1-flash-1214', PI_WAVE_MATRIX_QWEN: 'alibaba/qwen4-max', PI_WAVE_MATRIX_CODEX: 'openai-codex/model', PI_WAVE_MATRIX_CLAUDE: 'claude-code/model' } });
		assert.ifError(result.error);
		assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_MARKER/);
		const events = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
		for (const event of events) assert.ok(!existsSync(event.root));
		assert.ok(!readdirSync(home).some(n => n.startsWith('wave-matrix-')));
		return { ...result, events };
	}
	return { run, home, output };
}

test('measurement CLI isolates defaults and refuses an occupied destination before dispatch', t => {
	const { run, output, home } = rehearsal(t);
	for (let i = 0; i < 2; i++) {
		const child = run(false);
		assert.equal(child.status, 0, child.stderr + child.stdout);
	}
	const dirs = readdirSync(output); assert.equal(dirs.length, 2);
	for (const dir of dirs) {
		assert.equal(statSync(join(output, dir)).mode & 0o777, 0o700);
		assert.ok(existsSync(join(output, dir, 'summary.json')));
	}
	const trace = join(home, 'trace'), before = readFileSync(trace);
	const occupied = run(false, '', '--evidence-dir', join(output, dirs[0]));
	assert.equal(occupied.status, 1);
	assert.equal(occupied.stderr.trim(), 'measurement evidence preflight failed');
	assert.deepEqual(readFileSync(trace), before);
});

test('summary publication failure is durable but leaves successful execution exit alone', t => {
	const { run, home } = rehearsal(t);
	const dir = join(home, 'explicit'); mkdirSync(dir, { mode: 0o700 });
	const child = run(false, 'summary', '--evidence-dir', dir);
	assert.equal(child.status, 0, child.stderr + child.stdout);
	assert.match(child.stderr, /summary: write-failed/);
	assert.ok(existsSync(join(dir, 'export-failed.json')));
});

test('release CLI retains two distinct Pi certificates and reports', t => {
	const { run, output } = rehearsal(t);
	const child = run(true, 'clean', '--release');
	assert.equal(child.status, 0, child.stderr);
	const parent = join(output, 'production-acpx-worker-backend');
	const dir = join(parent, readdirSync(parent)[0]);
	for (const [slot, model] of Object.entries({ pi: 'alibaba/deepseek-v4.1-flash-1214', qwen: 'alibaba/qwen4-max' })) {
		for (const file of [`${slot}.json`, `${slot}/run-runtime-v1-1.json`]) {
			const row = JSON.parse(readFileSync(join(dir, file), 'utf8'));
			assert.equal(row.adapter, 'pi'); assert.equal(row.model, model);
		}
	}
});

for (const scenario of ['clean', 'summary', 'failure']) test(`offline matrix CLI through measurement CLI: ${scenario}`, t => {
	const { run, output } = rehearsal(t);
	const child = run(true, scenario);
	const parent = join(output, 'production-acpx-worker-backend');
	const dir = join(parent, readdirSync(parent)[0]);
	assert.equal(child.status, scenario === 'clean' ? 0 : 1, child.stderr);
	assert.equal(child.events.filter(e => e.op === 'cancel').length, scenario === 'clean' ? 3 : 1);
	assert.equal(child.events.filter(e => e.op === 'collect').length, scenario === 'clean' ? 12 : 4);
	for (const adapter of ['pi', 'codex', 'claude']) assert.equal(existsSync(join(dir, `${adapter}.json`)), scenario === 'clean');
	const report = JSON.parse(readFileSync(join(dir, 'pi/run-runtime-v1-1.json'), 'utf8'));
	assert.equal(report.attempts.length, 4); assert.equal(report.terminal, scenario !== 'failure');
	for (const row of report.attempts) assert.deepEqual(JSON.parse(readFileSync(join(dir, 'pi', row.reference), 'utf8')), row);
	if (scenario === 'failure') {
		assert.match(child.stderr, /exit 1/);
		assert.equal(report.attempts.at(-1).outcome, 'failed');
	}
	if (scenario === 'summary') {
		assert.match(child.stderr, /measurement export failed/);
		assert.ok(existsSync(join(dir, 'pi/export-failed.json')));
		assert.equal(JSON.parse(readFileSync(join(dir, 'pi/summary.json'), 'utf8')).exportFailures, 1);
	}
	if (scenario !== 'clean') assert.deepEqual(JSON.parse(readFileSync(join(dir, 'matrix-failure.json'), 'utf8')).blocked, ['codex', 'claude']);
	for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
		const path = join(dir, name);
		if (statSync(path).isFile()) assert.doesNotMatch(readFileSync(path, 'utf8'), /PRIVATE_MARKER/);
	}
});
