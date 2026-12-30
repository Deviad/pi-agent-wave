import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureWork, joinWork, parseWork, readWork, workFileLimit } from '../lib/vm-work.ts';
import { readProgress } from '../lib/vm-progress.ts';

// US-003/US-004 (tasks/prd-vm-progress-reliability.md, Phase B): the optional vm-work.json detail is
// strict, bounded and observation-only. A bad detail never rejects a valid base sample; generations
// join only when sequences agree. All data is synthetic; the binding is the shared golden fixture.
const goldenDir = fileURLToPath(new URL('./support/progress-golden/', import.meta.url));
const workDir = join(goldenDir, 'work');
const binding: { key: string; digest: string; name: string } = JSON.parse(readFileSync(join(goldenDir, 'binding.json'), 'utf8'));
const goldenProgress: Record<string, unknown> = JSON.parse(readFileSync(join(goldenDir, 'vm-progress.json'), 'utf8'));

function fixture(name: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(workDir, name), 'utf8'));
}
const valid = fixture('valid.json');

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function privateDir(label: string): { root: string; folder: string } {
	const root = mkdtempSync(join(tmpdir(), `vm-work-detail-${label}-`));
	dirs.push(root);
	const folder = join(root, 'acpx', binding.name);
	mkdirSync(folder, { recursive: true });
	return { root, folder };
}

function publish(folder: string, data: unknown, file = 'vm-work.json'): void {
	writeFileSync(join(folder, file), JSON.stringify(data), { mode: 0o600 });
}

// The base milestone cache in vm-progress.ts is keyed by attempt digest with no reset export, so
// every case that reads a base sample derives its own key from the golden key.
let serial = 0;
function freshKey(label: string): { key: string; digest: string } {
	const key = `${binding.key}:${label}:${++serial}`;
	return { key, digest: createHash('sha256').update(key).digest('hex') };
}

function isRecord(input: unknown): input is Record<string, unknown> {
	return input !== null && typeof input === 'object' && !Array.isArray(input);
}

// A copy of the valid detail with one or more nested values replaced; paths must already exist.
function variant(changes: ReadonlyArray<readonly [readonly string[], unknown]>): Record<string, unknown> {
	const copy = structuredClone(valid);
	for (const [path, value] of changes) {
		let node: Record<string, unknown> = copy;
		for (const key of path.slice(0, -1)) {
			const next = node[key];
			if (!isRecord(next)) throw new Error(`variant path does not exist: ${path.join('.')}`);
			node = next;
		}
		node[path[path.length - 1]] = value;
	}
	return copy;
}

const invalidFixtures = [
	'invalid-version.json', 'invalid-attempt.json', 'invalid-sequence.json', 'invalid-tool.json',
	'invalid-counters.json', 'invalid-inflight.json', 'invalid-key.json', 'invalid-timestamp.json',
	'invalid-enum.json', 'invalid-repeat.json', 'invalid-remaining.json', 'invalid-unsafe.json',
	'invalid-active.json', 'invalid-adaptive.json',
];

test('US-004: reject impossible v2 command totals, policy and completion intervals', () => {
	const { folder } = privateDir('inconsistent');
	const now = 1_700_000_000_000;
	const detail: Record<string, unknown> = JSON.parse(readFileSync(join(goldenDir, 'remediation.json'), 'utf8'));
	const read = (sample: unknown) => {
		publish(folder, sample);
		return captureWork(folder, binding.key, 88, 2, now).kind;
	};
	assert.equal(read(detail), 'current');
	assert.equal(read(null), 'invalid');
	assert.equal(parseWork(detail, binding.digest, 0), undefined);
	const repeat = { kind: 'same_read', consecutive: 1, since: now, lastCompletedAt: now };
	assert.equal(read({ ...detail, repeat }), 'current');
	assert.equal(read({ ...detail, repeat: { ...repeat, since: now + 1, lastCompletedAt: now + 1 } }), 'stale');
	for (const patch of [
		{ completedCalls: 3 }, { completedCallsAtLastWork: 3 }, { lastWork: null },
		{ repeat: { ...repeat, consecutive: 4 } }, { repeat: { ...repeat, since: null } },
		{ repeat: { ...repeat, lastCompletedAt: now + 1 } }, { repeat: { ...repeat, lastCompletedAt: now - 1 } },
		{ repeat: { ...repeat, consecutive: 2, since: now - 1 } },
		{ repeat: { ...repeat, kind: 'none', consecutive: 0, since: null } },
		{ offered: null }, { offered: ['readInput', 'readInput'] }, { offered: ['workspaceRun'] },
		{ exits: null }, { exits: { runCheck: null } },
	]) assert.equal(read({ ...detail, ...patch }), 'invalid', JSON.stringify(patch));
	const none = { zero: 0, nonzero: 0, unknown: 0 };
	for (const runCheck of [null, { zero: 1 }, { ...none, unknown: -1 }, { ...none, zero: 3 },
		{ ...none, nonzero: Number.MAX_SAFE_INTEGER, unknown: 1 }]) {
		assert.equal(read({ ...detail, exits: { workspaceRun: none, runCheck } }), 'invalid');
	}
	assert.equal(read({ ...detail, exits: { runCheck: none, workspaceRun: { ...none, unknown: 1 } } }), 'invalid');
	assert.equal(read(detail), 'current');
});

test('the golden v2 detail parses against the golden binding and sequence', () => {
	assert.equal(binding.digest, createHash('sha256').update(binding.key).digest('hex'));
	assert.equal(valid.attempt, binding.digest);
	assert.equal(valid.sequence, 88);
	const { folder } = privateDir('golden');
	publish(folder, valid);
	const work = readWork(folder, binding.key, 88);
	assert.ok(work, 'the valid synthetic detail must parse');
	assert.deepEqual(work, valid);
	assert.deepEqual(parseWork(valid, binding.digest, 88), valid);
});

test('bounded variants parse: active tool, adaptive detail, uninstrumented and zero counters', () => {
	const { folder } = privateDir('variants');
	publish(folder, fixture('valid-active.json'));
	const active = readWork(folder, binding.key, 88);
	assert.ok(active?.active);
	assert.equal(active.active.kind, 'runCheck');
	assert.equal(active.active.deadlineAt, 1700000061000);
	assert.equal(active.tools.runCheck?.started, 1);
	assert.equal(active.tools.runCheck?.ok, 0);

	publish(folder, fixture('valid-adaptive.json'));
	const adaptive = readWork(folder, binding.key, 88);
	assert.ok(adaptive?.adaptive);
	assert.equal(adaptive.adaptive.event, 'warning');
	assert.equal(adaptive.adaptive.callsLeft, 12);

	// An absent tool is not instrumented; zero counters mean offered but unused. Both must parse
	// and stay distinguishable in the snapshot.
	publish(folder, fixture('valid-uninstrumented.json'));
	const bare = readWork(folder, binding.key, 88);
	assert.ok(bare);
	assert.deepEqual(bare.tools, {});
	assert.equal('readInput' in bare.tools, false);
	assert.equal(bare.lastWork, null);
	assert.equal(bare.remaining.readBytes, null);
	const zero = variant([[['tools', 'readInput'], { started: 0, ok: 0, blocked: 0, failed: 0, replayed: 0 }]]);
	publish(folder, zero);
	const unused = readWork(folder, binding.key, 88);
	assert.ok(unused);
	assert.equal('readInput' in unused.tools, true);
	assert.deepEqual(unused.tools.readInput, { started: 0, ok: 0, blocked: 0, failed: 0, replayed: 0 });
});

test('unknown versions are unavailable', () => {
	const { folder } = privateDir('version');
	for (const version of [2, 0, '1', null]) {
		publish(folder, variant([[['version'], version]]));
		assert.equal(readWork(folder, binding.key, 88), undefined, `version ${String(version)} must be unavailable`);
	}
	const { version, ...withoutVersion } = valid;
	publish(folder, withoutVersion);
	assert.equal(readWork(folder, binding.key, 88), undefined);
});

test('the attempt must equal the SHA-256 binding of the attempt key', () => {
	const { folder } = privateDir('binding');
	publish(folder, fixture('invalid-attempt.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'a foreign attempt digest must be rejected');
	publish(folder, valid);
	assert.equal(readWork(folder, `${binding.key}:other`, 88), undefined, 'another attempt key must not bind');
	assert.equal(parseWork(valid, 'foreign', 88), undefined);
	assert.equal(readWork(folder, '', 88), undefined, 'an empty binding must be rejected');
});

test('the detail sequence must match the base generation exactly', () => {
	const { folder } = privateDir('sequence');
	publish(folder, fixture('invalid-sequence.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'a stale detail generation must not join');
	publish(folder, valid);
	for (const sequence of [87, 89, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		assert.equal(readWork(folder, binding.key, sequence), undefined, `sequence ${sequence} must not join`);
	}
	assert.ok(readWork(folder, binding.key, 88));
});

test('M14: a bad detail never rejects a valid base sample', () => {
	for (const name of [...invalidFixtures, 'malformed.json']) {
		const { root, folder } = privateDir('base-survives');
		const { key, digest } = freshKey('base-survives');
		publish(folder, { ...goldenProgress, attempt: digest }, 'vm-progress.json');
		writeFileSync(join(folder, 'vm-work.json'), readFileSync(join(workDir, name)), { mode: 0o600 });
		const base = readProgress(root, binding.name, key);
		assert.ok(base, `the base must survive ${name}`);
		assert.equal(base.sequence, 88);
		assert.equal(base.calls, 36);
		const work = readWork(folder, key, base.sequence);
		assert.equal(work, undefined, `${name} must be rejected as detail`);
		const joined = joinWork(base, work);
		assert.equal('work' in joined, false, 'a rejected detail must not attach to the base');
		assert.equal(joined.sequence, 88);
	}
});

test('joinWork attaches detail only when generations agree and never mutates the base', () => {
	const { root, folder } = privateDir('join');
	const { key, digest } = freshKey('join');
	publish(folder, valid);
	const work = readWork(folder, binding.key, 88);
	assert.ok(work);
	publish(folder, { ...goldenProgress, attempt: digest }, 'vm-progress.json');
	const base = readProgress(root, binding.name, key);
	assert.ok(base);
	assert.equal(base.sequence, 88);
	const joined = joinWork(base, work);
	assert.deepEqual(joined.work, valid);
	assert.equal('work' in base, false, 'the base object itself is never mutated');
	const stale = { ...base, sequence: 89 };
	assert.equal('work' in joinWork(stale, work), false, 'different generations never combine');
	assert.equal('work' in joinWork(base, undefined), false);
});

test('unknown tool names and arbitrary keys are rejected at every level', () => {
	const { folder } = privateDir('keys');
	publish(folder, fixture('invalid-tool.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'an unknown tool name must be rejected');
	const extraKeys: ReadonlyArray<readonly [readonly string[], unknown]> = [
		[['note'], 'arbitrary'],
		[['tools', 'readInput', 'extra'], 0],
		[['remaining', 'extra'], 0],
		[['repeat', 'extra'], 0],
		[['lastWork', 'extra'], 0],
		[['adaptive'], { step: 'step-1', event: 'warning', verified: 1, verifiedAt: null, queued: null, callsLeft: 1, timeLeft: 1, extra: 0 }],
	];
	for (const [path, value] of extraKeys) {
		publish(folder, variant([[path, value]]));
		assert.equal(readWork(folder, binding.key, 88), undefined, `extra key at ${path.join('.')} must be rejected`);
	}
	publish(folder, variant([[['active'], { kind: 'runCheck', startedAt: 1700000001000, deadlineAt: null, extra: 0 }]]));
	assert.equal(readWork(folder, binding.key, 88), undefined);
	// Required members may not be omitted.
	const { adaptive, ...withoutAdaptive } = valid;
	publish(folder, withoutAdaptive);
	assert.equal(readWork(folder, binding.key, 88), undefined);
	const { remaining, ...withoutRemaining } = valid;
	publish(folder, withoutRemaining);
	assert.equal(readWork(folder, binding.key, 88), undefined);
	const { tools, ...withoutTools } = valid;
	publish(folder, withoutTools);
	assert.equal(readWork(folder, binding.key, 88), undefined);
});

test('tool counters stay consistent: outcomes never exceed started, at most one in flight', () => {
	const { folder } = privateDir('counters');
	publish(folder, fixture('invalid-counters.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'ok + blocked + failed + replayed > started must be rejected');
	publish(folder, fixture('invalid-inflight.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'two in-flight calls must be rejected for serial execution');
	const counters = (started: number, ok: number, blocked = 0, failed = 0, replayed = 0) =>
		variant([[['tools', 'readInput'], { started, ok, blocked, failed, replayed }]]);
	publish(folder, counters(4, 3));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'an outstanding call needs its matching active tool');
	publish(folder, { ...counters(4, 3), active: { kind: 'readInput', startedAt: 1700000001000, deadlineAt: null } });
	assert.ok(readWork(folder, binding.key, 88), 'exactly one in flight is allowed');
	publish(folder, counters(4, 2, 1, 1, 0));
	assert.ok(readWork(folder, binding.key, 88), 'a fully settled tool is allowed');
	publish(folder, counters(4, 1, 1, 1, 1));
	assert.ok(readWork(folder, binding.key, 88), 'replayed outcomes count toward started');
	for (const bad of [-1, 1.5, '3', true, null, Number.MAX_SAFE_INTEGER + 1]) {
		publish(folder, counters(4, bad));
		assert.equal(readWork(folder, binding.key, 88), undefined, `counter ${String(bad)} must be rejected`);
	}
	// An unsafe sum is rejected even when every component is a safe integer.
	publish(folder, counters(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER));
	assert.equal(readWork(folder, binding.key, 88), undefined);
});

test('remaining values are non-negative safe integers or null, never invented limits', () => {
	const { folder } = privateDir('remaining');
	publish(folder, fixture('invalid-remaining.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined);
	publish(folder, fixture('invalid-unsafe.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined);
	const remainingKeys = ['readBytes', 'repositoryBytes', 'checks', 'milliseconds', 'providerCalls', 'outputTokens'] as const;
	for (const key of remainingKeys) {
		for (const bad of [-1, 0.5, '42', false]) {
			publish(folder, variant([[['remaining', key], bad]]));
			assert.equal(readWork(folder, binding.key, 88), undefined, `remaining.${key} = ${String(bad)} must be rejected`);
		}
		publish(folder, variant([[['remaining', key], null]]));
		assert.ok(readWork(folder, binding.key, 88), `remaining.${key} = null means not measured`);
		publish(folder, variant([[['remaining', key], 0]]));
		const zero = readWork(folder, binding.key, 88);
		assert.ok(zero);
		assert.equal(zero.remaining[key], 0, 'zero is distinct from null');
	}
});

test('timestamps are exact positive safe integers; the reader never computes ages', () => {
	const { folder } = privateDir('timestamps');
	publish(folder, fixture('invalid-timestamp.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined);
	for (const bad of [0, -1, 1.5, '1700000000000', null]) {
		publish(folder, variant([[['lastWork', 'at'], bad]]));
		assert.equal(readWork(folder, binding.key, 88), undefined, `lastWork.at ${String(bad)} must be rejected`);
	}
	const activeShape = { kind: 'runCheck', startedAt: 1700000001000, deadlineAt: null };
	for (const bad of [0, -1, 1.5, 'x']) {
		publish(folder, variant([[['active'], { ...activeShape, startedAt: bad }]]));
		assert.equal(readWork(folder, binding.key, 88), undefined, `active.startedAt ${String(bad)} must be rejected`);
		publish(folder, variant([[['active'], { ...activeShape, deadlineAt: bad }]]));
		assert.equal(readWork(folder, binding.key, 88), undefined, `active.deadlineAt ${String(bad)} must be rejected`);
	}
	publish(folder, variant([[['active'], activeShape], [['tools', 'runCheck'], { started: 1, ok: 0, failed: 0, blocked: 0, replayed: 0 }]]));
	assert.ok(readWork(folder, binding.key, 88), 'a nullable deadline is allowed');
	for (const bad of [0, -1, 1.5, 'x']) {
		publish(folder, variant([[['repeat'], { kind: 'same_read', consecutive: 2, since: bad }]]));
		assert.equal(readWork(folder, binding.key, 88), undefined, `repeat.since ${String(bad)} must be rejected`);
	}
	// A future timestamp parses: freshness and non-negative ages belong to the projection, which
	// must never treat a future sample as proof of recent work. The reader itself computes no age.
	publish(folder, variant([[['lastWork', 'at'], Number.MAX_SAFE_INTEGER]]));
	assert.ok(readWork(folder, binding.key, 88));
});

test('fixed enums are enforced for inspection, work kind, repeat kind, active kind and adaptive events', () => {
	const { folder } = privateDir('enums');
	publish(folder, fixture('invalid-enum.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined);
	publish(folder, fixture('invalid-active.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined);
	for (const [path, value] of [
		[['inspection'], 'v3'],
		[['lastWork', 'kind'], 'secret'],
		[['repeat', 'kind'], 'secret'],
		[['active'], { kind: 'shellExec', startedAt: 1700000001000, deadlineAt: null }],
	] as ReadonlyArray<readonly [readonly string[], unknown]>) {
		publish(folder, variant([[path, value]]));
		assert.equal(readWork(folder, binding.key, 88), undefined, `${path.join('.')} = ${JSON.stringify(value)} must be rejected`);
	}
});

test('repeat state stays consistent with its kind', () => {
	const { folder } = privateDir('repeat');
	publish(folder, fixture('invalid-repeat.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'kind none cannot carry a streak');
	publish(folder, variant([[['repeat'], { kind: 'same_read', consecutive: 0, since: null }]]));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'a zero streak must be kind none');
	publish(folder, variant([[['repeat'], { kind: 'none', consecutive: 0, since: 1700000000000 }]]));
	assert.equal(readWork(folder, binding.key, 88), undefined, 'kind none cannot carry an onset');
	publish(folder, variant([[['repeat'], { kind: 'same_failure', consecutive: 3, since: 1700000000000 }]]));
	assert.ok(readWork(folder, binding.key, 88));
	publish(folder, variant([[['repeat'], { kind: 'unknown', consecutive: 2, since: null }]]));
	assert.ok(readWork(folder, binding.key, 88), 'an ambiguous comparison stays unknown with a nullable onset');
});

test('adaptive detail mirrors the base adaptive bounds and drops itself when invalid', () => {
	const { folder } = privateDir('adaptive');
	publish(folder, fixture('invalid-adaptive.json'));
	assert.equal(readWork(folder, binding.key, 88), undefined);
	const good = { step: 'step-1', event: 'warning', verified: 1, verifiedAt: 1700000000000, queued: null, callsLeft: 12, timeLeft: 3300000 };
	for (const changes of [{ callsLeft: -1 }, { timeLeft: 10800001 }, { verified: 4 }, { verifiedAt: 0 }, { event: 'secret' }, { step: 'Bad' }, { queued: 'secret' }]) {
		publish(folder, variant([[['adaptive'], { ...good, ...changes }]]));
		assert.equal(readWork(folder, binding.key, 88), undefined, `${JSON.stringify(changes)} must be rejected`);
	}
	publish(folder, variant([[['adaptive'], good]]));
	assert.ok(readWork(folder, binding.key, 88));
	publish(folder, variant([[['adaptive'], null]]));
	assert.ok(readWork(folder, binding.key, 88), 'adaptive null means disabled, not invalid');
});

test('the private file protocol matches the base reader: modes, symlinks, regular files, malformed JSON', () => {
	for (const mode of [0o644, 0o640]) {
		const { folder } = privateDir('mode');
		publish(folder, valid);
		chmodSync(join(folder, 'vm-work.json'), mode);
		assert.equal(readWork(folder, binding.key, 88), undefined, `mode ${mode.toString(8)} must be rejected`);
	}
	{
		const { root, folder } = privateDir('symlink');
		const target = join(root, 'real.json');
		writeFileSync(target, JSON.stringify(valid), { mode: 0o600 });
		symlinkSync(target, join(folder, 'vm-work.json'));
		assert.equal(readWork(folder, binding.key, 88), undefined, 'a symlink must not be followed');
	}
	{
		const { folder } = privateDir('directory');
		mkdirSync(join(folder, 'vm-work.json'));
		assert.equal(readWork(folder, binding.key, 88), undefined, 'a directory is not a regular file');
	}
	{
		const { folder } = privateDir('missing');
		assert.equal(readWork(folder, binding.key, 88), undefined, 'a missing detail is unavailable, not an error');
	}
	{
		const { folder } = privateDir('malformed');
		writeFileSync(join(folder, 'vm-work.json'), readFileSync(join(workDir, 'malformed.json')), { mode: 0o600 });
		assert.equal(readWork(folder, binding.key, 88), undefined);
	}
	{
		const { folder } = privateDir('relative');
		assert.equal(readWork('relative/path', binding.key, 88), undefined, 'the folder must be absolute');
	}
});

test('the detail byte limit is exactly 8 KiB and never raises the base or activity limits', () => {
	assert.equal(workFileLimit, 8192);
	const { folder } = privateDir('size');
	const base = JSON.stringify(valid);
	// Trailing whitespace keeps the JSON valid while exercising the exact byte boundary.
	for (const [size, accepted] of [[workFileLimit, true], [workFileLimit + 1, false]] as const) {
		const pad = size - Buffer.byteLength(base);
		assert.ok(pad >= 0);
		const text = base + ' '.repeat(pad);
		assert.equal(Buffer.byteLength(text), size);
		writeFileSync(join(folder, 'vm-work.json'), text, { mode: 0o600 });
		const work = readWork(folder, binding.key, 88);
		assert.equal(work !== undefined, accepted, `${size} bytes must ${accepted ? 'parse' : 'be rejected'}`);
	}
});

test('the reader keeps no last-known-good detail: a corrupt rewrite is immediately unavailable', () => {
	const { folder } = privateDir('stateless');
	publish(folder, valid);
	assert.ok(readWork(folder, binding.key, 88));
	writeFileSync(join(folder, 'vm-work.json'), '{', { mode: 0o600 });
	assert.equal(readWork(folder, binding.key, 88), undefined, 'no stale detail may serve a live view');
	publish(folder, valid);
	assert.ok(readWork(folder, binding.key, 88), 'the next normal observation reads the restored detail');
});
