import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

test('offline Pi terminal rehearses the shipping gateway without enabling web', () => {
  const result = spawnSync('python3', ['-I', join(import.meta.dirname, 'support/gateway-terminal.py')], {
    encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const [before, rehearsal, after] = JSON.parse(result.stdout);
  const disabled = 'Web disabled; mode ask_once; revision 0; 0 approvals;';
  assert.ok(before.includes(disabled), before);
  assert.equal(rehearsal, 'Gateway fixture passed; no network or policy changes.');
  assert.ok(after.includes(disabled), after);
});
