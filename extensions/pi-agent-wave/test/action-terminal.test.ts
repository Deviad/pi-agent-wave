import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

// Real installed Pi UI; the command and adapter are test-only, not Wave registration.
test('US012 M23/M24: offline Pi terminal previews and local approval bindings', () => {
  const changes = ['field', 'attachment', 'recipient', 'route', 'session', 'page', 'policy', 'expiry'];
  const cases = ['deny', 'cancel', 'approve', ...changes.map(key => `stale-${key}`), ...changes];
  const result = spawnSync('python3', ['-I', join(import.meta.dirname, 'support/action-terminal/drive.py'), ...cases], {
    encoding: 'utf8', env: { PATH: process.env.PATH, npm_config_offline: 'true' },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const rows = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.mode), cases);
  const hash = createHash('sha256').update('abc').digest('hex');
  for (const row of rows) {
    const { mode, screen, choice, prepared, approved, status, sends, error } = row;
    for (const line of ['POST https://forms.example.org/apply', 'Effect: "File application"', `Intent: "application-${mode}"`,
      'Encoding: multipart/form-data;', 'title: "Engineer" (public)', 'email: redacted (private)', 'note: omitted',
      `doc: "cv.txt" ("local-cv", 3 bytes, SHA-256 ${hash})`, 'Expires: 2026-01-01T00:05:00.000Z',
      `Plan: ${row.id} SHA-256 ${row.digest}`, 'Preview only. A separate Submit once decision is required.', 'Deny', 'Submit once']) {
      assert.ok(screen.includes(line), `${mode} missing ${line}: ${screen}`);
    }
    assert.doesNotMatch(screen, /private@example.org/);
    assert.equal(prepared, 'prepared');
    assert.equal(sends, 0, mode);
    const negative = mode === 'deny' || mode === 'cancel';
    const stale = mode.startsWith('stale-');
    assert.equal(choice, negative ? mode : 'Submit once');
    assert.equal(approved, !negative && !stale, mode);
    assert.equal(status, mode === 'approve' ? 'approved' : mode.endsWith('expiry') ? 'expired' : negative || stale ? 'denied' : 'revoked', mode);
    assert.equal(error, negative || mode === 'approve' ? null : mode.endsWith('expiry') ? 'unsupported_action' : 'policy_changed', mode);
    console.log(mode, choice, status, error, 'sendOnce calls:', sends);
  }
});
