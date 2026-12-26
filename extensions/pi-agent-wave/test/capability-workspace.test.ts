import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

for (const suite of ['test_workspace_files', 'test_workspace_command', 'test_guest_workspace', 'test_workspace_broker', 'test_checkpoint_verifier', 'test_workspace_recovery', 'test_workspace_link']) {
	test(`private VM workspace: ${suite}`, () => {
		const dir = fileURLToPath(new URL('./support/vm/', import.meta.url));
		const report = spawnSync('python3', ['-I', '-B', '-m', 'unittest', 'discover', '-s', dir, '-p', `${suite}.py`, '-v'], { timeout: 30000, encoding: 'utf8' });
		assert.ifError(report.error);
		assert.equal(report.status, 0, report.stderr);
		assert.match(report.stderr, /Ran [1-9]\d* tests? in /);
	});
}
