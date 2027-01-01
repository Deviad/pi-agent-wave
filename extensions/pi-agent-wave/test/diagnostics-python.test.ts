import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url));

for (const file of ['test_diagnostics.py', 'test_diagnostics_replay.py', 'test_diag_live_emit.py', 'test_diag_audit_fixes.py', 'test_diag_us004_gaps.py', 'test_diag_report_trace.py', 'test_diag_final_boxes.py', 'test_diag_gap_closures.py']) {
	test(`diagnostic history Python suite: ${file}`, () => {
		const script = join(PKG_DIR, 'test', 'support', 'vm', file);
		const res = spawnSync('python3', ['-B', script], { encoding: 'utf8', timeout: 180_000 });
		assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
	});
}
