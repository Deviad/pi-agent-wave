import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeProgress, boundaryName, captureProgress, readProgress, renderProgress } from '../lib/vm-progress.ts';
import { GraphStore } from '../store.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';

// US-001 (tasks/prd-vm-progress-reliability.md): the reader must accept safe-integer sequence and calls
// while every other validation, the file protocol and the cache rules stay exactly as they were.
// The golden fixture is the synthetic incident sample (sequence 88, calls 36); no live data is used.
const goldenDir = fileURLToPath(new URL('./support/progress-golden/', import.meta.url));
const binding: { key: string; digest: string; name: string } = JSON.parse(readFileSync(join(goldenDir, 'binding.json'), 'utf8'));
const goldenProgress: Record<string, unknown> = JSON.parse(readFileSync(join(goldenDir, 'vm-progress.json'), 'utf8'));
const goldenActivity: Record<string, unknown> = JSON.parse(readFileSync(join(goldenDir, 'vm-activity.json'), 'utf8'));

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function privateDir(label: string): { root: string; folder: string } {
	const root = mkdtempSync(join(tmpdir(), `vm-progress-limits-${label}-`));
	dirs.push(root);
	const folder = join(root, 'acpx', binding.name);
	mkdirSync(folder, { recursive: true });
	return { root, folder };
}

function publish(folder: string, data: unknown, file = 'vm-progress.json'): void {
	writeFileSync(join(folder, file), JSON.stringify(data), { mode: 0o600 });
}

// The module-level milestone cache is keyed by attempt digest and has no reset export, so every cold
// case derives its own key from the golden key; warm cases reuse one key across reads.
let serial = 0;
function freshKey(label: string): { key: string; digest: string } {
	const key = `${binding.key}:${label}:${++serial}`;
	return { key, digest: createHash('sha256').update(key).digest('hex') };
}

function sample(digest: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
	return { attempt: digest, sequence: 1, at: 1700000000000, phase: 'provider', calls: 1, snapshot: 'indexed', reads: 0, repeats: 0, correction: false, reason: null, ...changes };
}

test('US-001: a damaged owner boundary cannot certify a cached or readable milestone', () => {
	const { root, folder } = privateDir('owner-boundary');
	const { key, digest } = freshKey('owner-boundary');
	const now = 1_700_000_000_000;
	const base = { ...goldenProgress, attempt: digest, callStartedAt: now - 10 };
	const read = () => captureProgress(root, binding.name, key, now, false, 'test-owner');
	publish(folder, base);
	const original = read();
	assert.equal(original.kind, 'current');
	const fence = original.boundary;
	assert.ok(fence && fence !== 'invalid');
	for (const value of [null, { ...fence, version: 2 }, { ...fence, owner: 'other' }, { ...fence, capturedAt: now + 1 },
		{ ...fence, capturedAt: now - 1 }, { ...fence, base: null }, { ...fence, base: { ...fence.base, calls: 0 } },
		{ ...fence, event: now - 11 }, { ...fence, event: now + 1 }]) {
		publish(folder, value, boundaryName);
		assert.deepEqual(read(), { kind: 'invalid', boundary: 'invalid' });
	}
	publish(folder, fence, boundaryName);
	for (const [changes, kind] of [
		[{ callStartedAt: now + 1 }, 'invalid'], [{ sequence: 89, callStartedAt: now }, 'invalid'],
		[{ sequence: 89, calls: 35 }, 'stale'], [{ sequence: 89, at: now - 1 }, 'stale'],
	] as const) {
		publish(folder, { ...base, ...changes });
		assert.equal(read().kind, kind);
	}
	publish(folder, base);
	assert.equal(read().kind, 'current');
});

test('M01: a cold reader accepts the incident fixture at call 36 instead of reporting no progress', () => {
	assert.equal(binding.digest, createHash('sha256').update(binding.key).digest('hex'), 'the golden binding is the SHA-256 of its key');
	assert.equal(goldenProgress.attempt, binding.digest);
	assert.equal(goldenActivity.attempt, binding.digest);
	const { root, folder } = privateDir('incident');
	publish(folder, goldenProgress);
	publish(folder, goldenActivity, 'vm-activity.json');
	const view = readProgress(root, binding.name, binding.key);
	assert.ok(view, 'the incident sample must not vanish for a new observer');
	assert.equal(view.sequence, 88);
	assert.equal(view.calls, 36);
	assert.equal(view.phase, 'provider');
	assert.equal(view.lastEventAt, 1700000002000);
	const text = renderProgress(view, 1700000005000);
	assert.match(text, /call 36/);
	assert.match(text, /last stream event 3s ago/);
	assert.doesNotMatch(text, /no progress reported/);
});

test('M01: a warm reader advances to call 36 instead of serving the stale cached milestone', () => {
	const { root, folder } = privateDir('warm');
	const { key, digest } = freshKey('warm');
	publish(folder, sample(digest, { sequence: 50, calls: 16 }));
	const before = readProgress(root, binding.name, key);
	assert.ok(before);
	assert.equal(before.calls, 16);
	publish(folder, { ...goldenProgress, attempt: digest });
	publish(folder, { ...goldenActivity, attempt: digest }, 'vm-activity.json');
	const after = readProgress(root, binding.name, key);
	assert.ok(after, 'a valid newer milestone must replace the cached one');
	assert.equal(after.sequence, 88);
	assert.equal(after.calls, 36);
	assert.equal(after.lastEventAt, 1700000002000);
	assert.match(renderProgress(after, 1700000005000), /call 36/);
});

test('M01: cold readers accept the full safe-integer range for sequence and calls', () => {
	for (const sequence of [1, 96, 97, 10000, Number.MAX_SAFE_INTEGER]) {
		for (const calls of [0, 16, 17, 36, Number.MAX_SAFE_INTEGER]) {
			const { root, folder } = privateDir('range');
			const { key, digest } = freshKey('range');
			publish(folder, sample(digest, { sequence, calls }));
			const view = readProgress(root, binding.name, key);
			assert.ok(view, `sequence ${sequence}, calls ${calls} must be accepted`);
			assert.equal(view.sequence, sequence);
			assert.equal(view.calls, calls);
		}
	}
});

test('M01: warm readers cross the historical sequence and call ceilings', () => {
	const { root, folder } = privateDir('warm-range');
	const { key, digest } = freshKey('warm-range');
	for (const [sequence, calls] of [[96, 16], [97, 17], [10000, 36]] as const) {
		publish(folder, sample(digest, { sequence, calls }));
		const view = readProgress(root, binding.name, key);
		assert.ok(view);
		assert.equal(view.sequence, sequence);
		assert.equal(view.calls, calls);
	}
});

test('M02: invalid sequence, calls and timestamp integers stay rejected', () => {
	// NaN and Infinity cannot survive JSON; MAX_SAFE_INTEGER + 1 is the unsafe integer that can.
	for (const sequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, true, '97', null]) {
		const { root, folder } = privateDir('bad-sequence');
		const { key, digest } = freshKey('bad-sequence');
		publish(folder, sample(digest, { sequence }));
		assert.equal(readProgress(root, binding.name, key), undefined, `sequence ${String(sequence)} must be rejected`);
	}
	for (const calls of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, true, '36', null]) {
		const { root, folder } = privateDir('bad-calls');
		const { key, digest } = freshKey('bad-calls');
		publish(folder, sample(digest, { calls }));
		assert.equal(readProgress(root, binding.name, key), undefined, `calls ${String(calls)} must be rejected`);
	}
	for (const at of [0, -1, 1.5]) {
		const { root, folder } = privateDir('bad-at');
		const { key, digest } = freshKey('bad-at');
		publish(folder, sample(digest, { at }));
		assert.equal(readProgress(root, binding.name, key), undefined, `at ${at} must be rejected`);
	}
});

test('M02: legacy field validation and read limits stay valid for legacy data', () => {
	const invalid: Record<string, unknown>[] = [
		{ reads: 9 }, { reads: -1 }, { reads: 1.5 },
		{ reads: 2, repeats: 3 }, { repeats: -1 },
		{ snapshot: 'inline', reads: 1 }, { snapshot: 'secret' },
		{ phase: 'secret' }, { reason: 'secret' }, { correction: 'false' },
		{ attempt: 'foreign' },
	];
	for (const changes of invalid) {
		const { root, folder } = privateDir('legacy-bad');
		const { key, digest } = freshKey('legacy-bad');
		publish(folder, sample(digest, changes));
		assert.equal(readProgress(root, binding.name, key), undefined, `${JSON.stringify(changes)} must be rejected`);
	}
	// A legacy indexed sample at the old read ceiling still parses and still renders the legacy text.
	const { root, folder } = privateDir('legacy-good');
	const { key, digest } = freshKey('legacy-good');
	publish(folder, sample(digest, { sequence: 96, calls: 16, reads: 8, repeats: 2, correction: true, reason: 'syntax' }));
	const view = readProgress(root, binding.name, key);
	assert.ok(view);
	assert.equal(view.reads, 8);
	assert.equal(view.repeats, 2);
	assert.match(renderProgress(view, 1700000001000, 'summary', { inspection: 'legacy' }), /indexed, 8\/8 reads used, 2 repeated/);
	for (const inspection of ['unknown', 'v2'] as const) assert.doesNotMatch(renderProgress(view, 1700000001000, 'summary', { inspection }), /\/8 reads/);
});

test('M02: unsafe files stay rejected and a cached milestone survives an unsafe rewrite', () => {
	for (const mode of [0o644, 0o640]) {
		const { root, folder } = privateDir('mode');
		const { key, digest } = freshKey('mode');
		publish(folder, sample(digest));
		chmodSync(join(folder, 'vm-progress.json'), mode);
		assert.equal(readProgress(root, binding.name, key), undefined, `mode ${mode.toString(8)} must be rejected`);
	}
	{
		const { root, folder } = privateDir('symlink');
		const { key, digest } = freshKey('symlink');
		const target = join(root, 'real.json');
		writeFileSync(target, JSON.stringify(sample(digest)), { mode: 0o600 });
		symlinkSync(target, join(folder, 'vm-progress.json'));
		assert.equal(readProgress(root, binding.name, key), undefined, 'a symlink must not be followed');
	}
	{
		const { root, folder } = privateDir('malformed');
		const { key } = freshKey('malformed');
		publish(folder, '{');
		assert.equal(readProgress(root, binding.name, key), undefined);
	}
	{
		const { root, folder } = privateDir('directory');
		const { key } = freshKey('directory');
		mkdirSync(join(folder, 'vm-progress.json'));
		assert.equal(readProgress(root, binding.name, key), undefined, 'a directory is not a regular file');
	}
	// The 1,024-byte limit is exact: 1024 bytes parse, 1025 do not. Unknown keys are ignored by parse.
	for (const [size, accepted] of [[1024, true], [1025, false]] as const) {
		const { root, folder } = privateDir('size');
		const { key, digest } = freshKey('size');
		const base = JSON.stringify(sample(digest));
		const pad = size - Buffer.byteLength(base) - ',"padding":""'.length;
		assert.ok(pad >= 0);
		const text = JSON.stringify({ ...sample(digest), padding: 'x'.repeat(pad) });
		assert.equal(Buffer.byteLength(text), size);
		writeFileSync(join(folder, 'vm-progress.json'), text, { mode: 0o600 });
		const view = readProgress(root, binding.name, key);
		assert.equal(view !== undefined, accepted, `${size} bytes must ${accepted ? 'parse' : 'be rejected'}`);
	}
	// An unsafe rewrite never discards valid same-attempt history already cached.
	{
		const { root, folder } = privateDir('warm-unsafe');
		const { key, digest } = freshKey('warm-unsafe');
		publish(folder, sample(digest, { sequence: 88, calls: 36 }));
		assert.ok(readProgress(root, binding.name, key));
		chmodSync(join(folder, 'vm-progress.json'), 0o644);
		const cached = readProgress(root, binding.name, key);
		assert.ok(cached, 'the cached milestone survives an unsafe file');
		assert.equal(cached.sequence, 88);
		assert.equal(cached.calls, 36);
	}
});

test('M02: stale sequences, foreign attempts and terminal phases never regress the cache', () => {
	for (const terminal of ['finished', 'failed'] as const) {
		const { root, folder } = privateDir('cache');
		const { key, digest } = freshKey('cache');
		publish(folder, sample(digest, { sequence: 88, calls: 36 }));
		assert.equal(readProgress(root, binding.name, key)?.sequence, 88);
		for (const changes of [{ sequence: 87, calls: 37 }, { sequence: 88, calls: 37 }, { sequence: 90, calls: 37, attempt: 'foreign' }]) {
			publish(folder, sample(digest, changes));
			const view = readProgress(root, binding.name, key);
			assert.equal(view?.sequence, 88, `${JSON.stringify(changes)} must not advance the cache`);
			assert.equal(view?.calls, 36);
		}
		publish(folder, sample(digest, { sequence: 89, phase: terminal, calls: 36 }));
		assert.equal(readProgress(root, binding.name, key)?.phase, terminal);
		publish(folder, sample(digest, { sequence: 90, phase: 'provider', calls: 37 }));
		const held = readProgress(root, binding.name, key);
		assert.equal(held?.phase, terminal, 'a terminal milestone blocks further advance');
		assert.equal(held?.sequence, 89);
	}
});

test('M02: adaptive bounds stay enforced and a bad adaptive detail only drops itself', () => {
	const valid = { step: 'timer', event: 'warning', verified: 1, verifiedAt: 1700000000000, queued: null, callsLeft: 12, timeLeft: 10800000 };
	{
		const { root, folder } = privateDir('adaptive-good');
		const { key, digest } = freshKey('adaptive-good');
		publish(folder, sample(digest, { sequence: 88, calls: 36, adaptive: valid }));
		const view = readProgress(root, binding.name, key);
		assert.ok(view);
		assert.equal(view.calls, 36);
		assert.deepEqual(view.adaptive, valid);
	}
	for (const changes of [{ callsLeft: 13 }, { callsLeft: -1 }, { timeLeft: 10800001 }, { verified: 4 }, { verifiedAt: 0 }, { event: 'secret' }, { step: 'Bad' }, { queued: 'secret' }]) {
		const { root, folder } = privateDir('adaptive-bad');
		const { key, digest } = freshKey('adaptive-bad');
		publish(folder, sample(digest, { sequence: 88, calls: 36, adaptive: { ...valid, ...changes } }));
		const view = readProgress(root, binding.name, key);
		assert.ok(view, 'the base sample survives a bad adaptive detail');
		assert.equal(view.adaptive, undefined, `${JSON.stringify(changes)} must drop the adaptive detail`);
	}
});

test('M02: activeProgress keeps its identity, transport and supersession guards', () => {
	const root = mkdtempSync(join(tmpdir(), 'vm-progress-limits-active-'));
	dirs.push(root);
	const store = new GraphStore({ dbPath: join(root, 'graph.db') });
	try {
		const model = 'openai-codex/gpt-5.6-sol';
		const { runId } = store.initRun('limits', 'build', 'Plan', {
			input: { kind: 'model', model, reason: 'test' },
			routes: [{ role: 'thinker', tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null }],
		});
		const operation = store.next(runId).operations[0];
		const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: operation.id, role: 'thinker', modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
		const runDir = join(root, 'runs', 'delegate-graph-herdr-limits');
		const folder = join(runDir, 'acpx', binding.name);
		mkdirSync(folder, { recursive: true });
		const cancelScript = join(folder, 'cancel-acpx.sh');
		writeFileSync(cancelScript, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
		const agentId = store.registerAgent({ runId, runDirectory: runDir, name: binding.name, node: operation.node, role: 'thinker', transport: 'headless', currentTask: operation.task,
			acpAgent: identity.agent, acpxRecordId: identity.sessionName, acpxSessionId: identity.sessionName, acpxState: 'alive', acpxAttemptKey: identity.attemptKey,
			agentFsSessionId: identity.agentFsSession, agentFsDbPath: join(root, 'delta.db'), acpxCancelScript: cancelScript });
		store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest, agentId });
		const agent = store.agents(runId).find(row => row.id === agentId);
		assert.ok(agent);
		const attempt = store.runtimeAttempt(identity.attemptKey);
		const digest = createHash('sha256').update(identity.attemptKey).digest('hex');
		publish(folder, { ...goldenProgress, attempt: digest });
		publish(folder, { ...goldenActivity, attempt: digest }, 'vm-activity.json');
		const live = activeProgress(agent, attempt);
		assert.ok(live, 'the running worker shows the incident milestone, not an empty status');
		assert.equal(live.calls, 36);
		assert.match(renderProgress(live, 1700000005000), /call 36/);
		assert.equal(activeProgress(agent, { ...attempt, attemptKey: 'other' }), undefined);
		assert.equal(activeProgress(agent, { ...attempt, agentId: 'other' }), undefined);
		assert.equal(activeProgress(agent, { ...attempt, processState: 'exited' }), undefined);
		assert.equal(activeProgress({ ...agent, transport: 'herdr' }, attempt), undefined);
		assert.equal(activeProgress({ ...agent, run_directory: null }, attempt), undefined);
		assert.equal(activeProgress(undefined, attempt), undefined);
		assert.equal(activeProgress(agent, undefined), undefined);
		// A superseded worker never reports progress, even with a valid private sample.
		store.settleRuntimeAttempt({ attemptKey: identity.attemptKey, outcome: { kind: 'failed', exitCode: 1, error: 'ACPX worker failed while prompting' } });
		const retried = store.retryRuntimeAttempt({ runId, operationId: operation.id });
		assert.ok(retried.previousAttempt?.supersededAt);
		assert.equal(activeProgress(agent, store.runtimeAttempt(identity.attemptKey)), undefined);
	} finally {
		store.close();
	}
});
