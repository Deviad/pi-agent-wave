import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const scriptsDir = resolve(import.meta.dirname, '../scripts');

test('run_spec_bridge enforces fractional caller timeout with real subprocess and clamps ceiling at 10s', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'spec-bridge-timeout-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const brokerCopy = join(dir, 'vm_broker.py');
	const bridgeCopy = join(dir, 'spec-correction-claim.mjs');
	writeFileSync(brokerCopy, '');
	writeFileSync(bridgeCopy, '#!/usr/bin/env python3\nimport time\ntime.sleep(2)\n', { mode: 0o755 });
	chmodSync(bridgeCopy, 0o755);
	const script = `
import importlib.util, json, sys, time
sys.path.insert(0, ${JSON.stringify(scriptsDir)})
import vm_broker as mod
mod.__file__ = ${JSON.stringify(brokerCopy)}
fallback = {'ok': False, 'code': 'SPEC_CORRECTION_EXHAUSTED'}
start = time.monotonic()
res = mod.run_spec_bridge({'schemaNode': sys.executable}, {'op': 'verify'}, fallback, timeout=0.2)
elapsed = time.monotonic() - start
seen = []
real_run = mod.subprocess.run
def spy_run(*a, **kw):
    seen.append(kw.get('timeout'))
    return type('R', (), {'stdout': '{"ok": true}'})()
mod.subprocess.run = spy_run
mod.run_spec_bridge({'schemaNode': 'node'}, {}, fallback)
mod.run_spec_bridge({'schemaNode': 'node'}, {}, fallback, timeout=0.2)
mod.run_spec_bridge({'schemaNode': 'node'}, {}, fallback, timeout=99)
print(json.dumps({'ok': res == fallback, 'elapsed': elapsed, 'timeouts': seen}))
`;
	const result = spawnSync('python3', ['-c', script], {
		encoding: 'utf8',
		env: { PATH: process.env.PATH ?? '', PYTHONDONTWRITEBYTECODE: '1' },
		timeout: 15_000,
	});
	assert.equal(result.status, 0, result.stderr);
	const parsed = JSON.parse(result.stdout.trim()) as { ok: boolean; elapsed: number; timeouts: number[] };
	assert.equal(parsed.ok, true);
	assert.ok(parsed.elapsed >= 0.15 && parsed.elapsed < 1.0, `real bridge child must stop near 0.2s, got ${parsed.elapsed}s`);
	assert.deepEqual(parsed.timeouts, [10.0, 0.2, 10.0]);
});

test('validate_spec_issue rejects unhashable code values like TypeScript validateSpecIssue (L7b)', () => {
	const py = `
import sys, json
sys.path.insert(0, ${JSON.stringify(scriptsDir)})
import vm_proposal as mod
base = {'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'recipe_bytes', 'unitId': 'unit-a', 'field': 'recipe', 'limit': 8192, 'actual': 8193, 'measure': 'canonical_bytes', 'correctable': True}
bad = dict(base, code=[])
nested = dict(base, code={'x': 1})
print(json.dumps({'valid': mod.validate_spec_issue(base) is not None, 'badList': mod.validate_spec_issue(bad) is None, 'badObj': mod.validate_spec_issue(nested) is None}))
`;
	const result = spawnSync('python3', ['-c', py], {
		encoding: 'utf8',
		env: { PATH: process.env.PATH ?? '', PYTHONDONTWRITEBYTECODE: '1' },
		timeout: 15_000,
	});
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout.trim()), { valid: true, badList: true, badObj: true });
});
