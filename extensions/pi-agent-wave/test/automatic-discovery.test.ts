import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const vmTests = join(import.meta.dirname, 'support/vm');

test('VM gate selects automatic and adaptive suites including the Python bridges', () => {
	const script = readFileSync(join(import.meta.dirname, '../scripts/test-vm.sh'), 'utf8').replace(/\\\n/g, ' ');
	const invocation = script.split('\n').find(line => line.startsWith('scripts/test-isolated.sh '));
	assert.ok(invocation);
	const selected = invocation.split(/\s+/).slice(1);
	const relevant = (path: string) => /^test\/(automatic|adaptive)-.*\.test\.ts$/.test(path);
	const expected = readdirSync(import.meta.dirname).map(file => `test/${file}`).filter(relevant);
	assert.deepEqual(selected.filter(relevant).sort(), expected.sort());
	assert.ok(selected.includes('test/vm-snapshot.test.ts'));
	assert.match(script, /^python3 -I -B test\/support\/vm\/test_automatic_controls\.py AutomaticBoot -v$/m);
	assert.match(script, /^python3 -I -B test\/support\/vm\/test_automatic_journey\.py Journey\.test_replay_and_repair -v$/m);
});

// AutomaticResults runs in automatic-checks; guest-only cases run directly in test-vm.sh.
for (const [file, ...checks] of [
	['test_adaptive_replay.py'],
	['test_automatic_journey.py', 'Journey.test_prepared_proofs'],
]) {
	test(`automatic offline: ${file}`, () => {
		const args = checks.length ? [join(vmTests, file), ...checks] : ['-m', 'unittest', 'discover', '-s', vmTests, '-p', file];
		const result = spawnSync('python3', ['-I', '-B', ...args, '-v'], { encoding: 'utf8', timeout: 120_000 });
		if (result.error) throw result.error;
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stderr, /Ran [1-9]\d* tests? in [^\n]+\s+OK\s*$/);
	});
}
