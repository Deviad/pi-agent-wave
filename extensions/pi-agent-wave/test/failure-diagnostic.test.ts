import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { failureDiagnostic } from '../lib/failure-diagnostic.ts';

const table = JSON.parse(readFileSync(new URL('./support/vm/guest-detail.json', import.meta.url), 'utf8'));
const labels = new Map([
	['setup.failed', 'guest setup failed'],
	['spawn.argument-too-long', 'guest could not start program; argument list too long'],
	['spawn.failed', 'guest could not start program'],
	['wait.timeout', 'guest child exceeded its execution deadline'],
	['wait.failed', 'guest could not wait for child'],
	['cleanup.failed', 'guest child cleanup failed'],
	['inventory.metadata', 'workspace inventory rejected file metadata'],
	['inventory.entry-count', 'workspace inventory exceeded entry count limit'],
	['inventory.path-length', 'workspace inventory exceeded path length limit'],
	['inventory.file-size', 'workspace inventory exceeded file size limit'],
	['inventory.tree-size', 'workspace inventory exceeded tree size limit'],
	['inventory.file-type', 'workspace inventory rejected file type'],
	['inventory.link-count', 'workspace inventory rejected link count'],
	['inventory.failed', 'workspace inventory failed'],
	['verify.failed', 'guest verification failed'],
	['encode.failed', 'guest result serialization failed'],
]);
const rejection = 'verification.guest-rejected';
const coarse = `${rejection}: guest supervisor rejected execution; detail unavailable`;
const secondary = 'journal.ambiguous-launch';
const suffix = '; secondary: recovery refused an ambiguous launch';
const identity = { runId: 'run', operationId: 'op', attemptKey: 'key' };
const locator = '; private evidence: run/op attempt key';

function projection(t: import('node:test').TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'diagnostic-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, 'evidence', 'run');
	mkdirSync(dir, { recursive: true });
	return (vmDiagnostic: unknown, vmFailure = rejection, error = '') => {
		const bundle = JSON.stringify({ ...identity, vmFailure, vmDiagnostic })
			.replace('"float-token"', '1.0').replace('"infinite-token"', '1e999');
		writeFileSync(join(dir, 'failure-op.json'), bundle, { mode: 0o600 });
		return failureDiagnostic(join(root, 'graph.db'), identity, error);
	};
}

test('T8 shared Python guest-detail valid fixtures and every fixed label', t => {
	const project = projection(t);
	const remaining = new Set(labels.keys());
	function check(guest: Record<string, unknown> & { reason: string }) {
		assert.ok(labels.has(guest.reason));
		assert.equal(project({ version: 1, guest, secondary: null }), `${rejection}: ${labels.get(guest.reason)}${locator}`);
		remaining.delete(guest.reason);
	}
	for (const change of table.valid) check({ ...table.base, ...change });
	for (const reason of remaining) check({ ...table.base, phase: 'inventory', reason, entriesVisited: 1 });
});

test('T8 shared Python invalid fixtures discard only guest detail', t => {
	const project = projection(t);
	for (const change of [...table.invalid, { elapsedMs: 'float-token' }, { elapsedMs: 'infinite-token' }, { elapsedMs: undefined }, { reason: ['setup.failed'] }]) {
		assert.equal(project({ version: 1, guest: { ...table.base, ...change }, secondary }), coarse + suffix + locator);
	}
	for (const guest of [null, [], {}, true, 'canary', { ...table.base, kind: 'check' }]) {
		assert.equal(project({ version: 1, guest, secondary }), coarse + suffix + locator);
	}
});

test('T8 strict envelope, independent settlement and unrelated primary precedence', t => {
	const project = projection(t);
	const valid = { version: 1, guest: table.base, secondary };
	for (const envelope of [[], null, { ...valid, version: true }, { ...valid, version: 'float-token' },
		{ ...valid, extra: true }, { ...valid, secondary: 'canary' }, { ...valid, guest: undefined }]) {
		assert.equal(project(envelope), coarse + locator);
	}
	assert.equal(project(valid, 'verification.timeout'), 'verification.timeout: VM verification timed out; inspect private verification evidence' + suffix + locator);
	assert.equal(project(valid, 'unknown', 'pytest timeout'), 'cause unknown; inspect the retained outcome' + suffix + '; application test timeout reported (unverified)' + locator);
});
