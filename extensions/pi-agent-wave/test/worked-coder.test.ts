import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const images = process.env.WAVE_TEST_IMAGE_DIR;
const runtime = process.env.WAVE_TEST_RUNTIME_DIR;

test('M30 packaged Coder: inspect, fail, read retained tail, repair and verify offline', {
	skip: !images || !runtime ? 'requires WAVE_TEST_IMAGE_DIR and WAVE_TEST_RUNTIME_DIR' : false,
}, t => {
	const home = mkdtempSync(join(tmpdir(), 'worked-coder-'));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const env = {
		PATH: process.env.PATH, HOME: home, TMPDIR: home, PI_CODING_AGENT_DIR: join(home, 'agent'),
		npm_config_offline: 'true', npm_config_cache: join(home, 'cache'),
		WAVE_TEST_IMAGE_DIR: images, WAVE_TEST_RUNTIME_DIR: runtime,
	};
	const archive = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', home],
		{ cwd: resolve(import.meta.dirname, '..'), env, encoding: 'utf8' }).trim();
	const options = { cwd: home, env, encoding: 'utf8' } as const;
	execFileSync('tar', ['-xzf', archive], options);
	// Supply only the tool catalog's installed peer, without resolving anything online.
	cpSync(resolve(import.meta.dirname, '../node_modules/typebox'), join(home, 'node_modules/typebox'),
		{ recursive: true, dereference: true });
	writeFileSync(join(home, 'previous.py'), 'def previous():\n    return 42\n');
	writeFileSync(join(home, 'performance.md'), '# Performance\nExpected result: 42 ✓\n');
	const fixture = execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
		import { createHash } from 'node:crypto';
		import { resolve } from 'node:path';
		import { captureRunInputs, validateReadableScope, vmInputManifest } from './package/lib/run-inputs.ts';
		const inputs = ['previous.py', 'performance.md'].map(name => ({ name, path: resolve(name), modelReadable: true }));
		validateReadableScope(inputs, 'build', {});
		const records = captureRunInputs(inputs).map(({ content, ...record }) => ({ ...record,
			bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') }));
		console.log(JSON.stringify(vmInputManifest(records, inputs)));
	`], options);
	const trace = execFileSync('python3', ['-IB', join(import.meta.dirname, 'support/vm/worked_coder.py')],
		{ ...options, input: fixture });
	t.diagnostic(trace.trim());
	const result = JSON.parse(trace);
	assert.deepEqual(result.inputChecks, [0, 0]);
	assert.deepEqual(result.tailChecks, [1, 1]);
	assert.deepEqual(result.statuses, [1, 0, 0]);
	assert.equal(result.tail, 'AssertionError: expected 42');
	assert.deepEqual(result.verifiedDelta, result.sealedDelta);
});
