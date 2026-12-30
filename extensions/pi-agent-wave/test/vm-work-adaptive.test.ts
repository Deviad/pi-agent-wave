import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { joinWork, parseWork, readWork, workFileLimit } from '../lib/vm-work.ts';
import { projectAdaptive, readProgress } from '../lib/vm-progress.ts';

// US-005 (tasks/prd-vm-progress-reliability.md, M09/M10): the adaptive bridge detail extends the
// legacy seven-field shape with bounded step ordinal, effective thresholds, ordered crossings,
// pending vs actually delivered guidance, stop reason and metered token balance. The legacy shape
// stays parseable (projectAdaptive fallback on legacy data); a bad detail is unavailable, never a
// reason to reject the base sample. All data is synthetic.
const goldenDir = fileURLToPath(new URL('./support/progress-golden/', import.meta.url));
const binding: { key: string; digest: string; name: string } = JSON.parse(readFileSync(join(goldenDir, 'binding.json'), 'utf8'));
const valid: Record<string, unknown> = JSON.parse(readFileSync(join(goldenDir, 'work/valid.json'), 'utf8'));
const goldenProgress: Record<string, unknown> = JSON.parse(readFileSync(join(goldenDir, 'vm-progress.json'), 'utf8'));

// The base milestone cache is keyed by attempt digest with no reset export; each base read uses a fresh key.
let serial = 0;
function freshKey(label: string): { key: string; digest: string } {
	const key = `${binding.key}:${label}:${++serial}`;
	return { key, digest: createHash('sha256').update(key).digest('hex') };
}

const crossings = ['warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted'] as const;
const bridge = {
	step: 'step-1', ordinal: 1, event: 'warning', verified: 0, verifiedAt: null,
	queued: 'warning', delivered: null, callsLeft: 12, timeLeft: 10800000,
	thresholds: [70, 85, 95, 100], crossed: ['warning'], stop: null, tokens: null,
};
const legacy = { step: 'step-1', event: 'warning', verified: 1, verifiedAt: 1700000000000, queued: null, callsLeft: 12, timeLeft: 3300000 };

function detail(adaptive: unknown): Record<string, unknown> {
	return { ...structuredClone(valid), adaptive };
}

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function privateDir(label: string): string {
	const root = mkdtempSync(join(tmpdir(), `vm-work-adaptive-${label}-`));
	dirs.push(root);
	const folder = join(root, 'acpx', binding.name);
	mkdirSync(folder, { recursive: true });
	return folder;
}

test('the bridge detail parses and the legacy seven-field shape stays parseable', () => {
	const parsed = parseWork(detail(bridge), binding.digest, 88);
	assert.ok(parsed);
	assert.deepEqual(parsed.adaptive, bridge);
	const old = parseWork(detail(legacy), binding.digest, 88);
	assert.ok(old, 'legacy data must keep parsing for the projectAdaptive fallback');
	assert.deepEqual(old.adaptive, legacy);
	assert.equal(workFileLimit, 8192, 'the bridge never raises the detail byte limit');
});

test('both adaptive shapes keep exact key sets', () => {
	assert.equal(parseWork(detail({ ...bridge, extra: 0 }), binding.digest, 88), undefined);
	assert.equal(parseWork(detail({ ...legacy, extra: 0 }), binding.digest, 88), undefined);
	for (const key of Object.keys(bridge)) {
		const partial: Record<string, unknown> = { ...bridge };
		delete partial[key];
		assert.equal(parseWork(detail(partial), binding.digest, 88), undefined, `missing ${key} must be rejected`);
	}
	for (const key of Object.keys(legacy)) {
		const partial: Record<string, unknown> = { ...legacy };
		delete partial[key];
		assert.equal(parseWork(detail(partial), binding.digest, 88), undefined, `legacy missing ${key} must be rejected`);
	}
});

test('step identity is a slug plus a bounded ordinal, never free-form text', () => {
	for (const step of ['Bad', '-lead', 's'.repeat(65), '', 'step one', 'step/1']) {
		assert.equal(parseWork(detail({ ...bridge, step }), binding.digest, 88), undefined, `step ${step} must be rejected`);
	}
	for (const ordinal of [0, -1, 1.5, 4097, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
		assert.equal(parseWork(detail({ ...bridge, ordinal }), binding.digest, 88), undefined, `ordinal ${String(ordinal)} must be rejected`);
	}
	assert.ok(parseWork(detail({ ...bridge, step: 's'.repeat(64), ordinal: 4096 }), binding.digest, 88));
});

test('effective thresholds are four strictly increasing percentages ending at 100', () => {
	for (const thresholds of [[70, 85, 95], [70, 85, 95, 100, 100], [85, 70, 95, 100], [70, 85, 95, 99],
		[0, 85, 95, 100], [70, 85, 95, 101], [70, 85.5, 95, 100], '70,85,95,100', null]) {
		assert.equal(parseWork(detail({ ...bridge, thresholds }), binding.digest, 88), undefined,
			`thresholds ${JSON.stringify(thresholds)} must be rejected`);
	}
	const custom = { ...bridge, thresholds: [40, 60, 80, 100] };
	assert.ok(parseWork(detail(custom), binding.digest, 88), 'custom frozen thresholds must parse');
});

test('crossings stay ordered, unique and bounded to the controller sequence', () => {
	for (const crossed of [['checkpoint_requested'], ['warning', 'warning'], ['checkpoint_requested', 'warning'],
		[...crossings, 'warning'], ['secret'], 'warning', null]) {
		assert.equal(parseWork(detail({ ...bridge, crossed, queued: null }), binding.digest, 88), undefined,
			`crossed ${JSON.stringify(crossed)} must be rejected`);
	}
	for (const [index, event] of crossings.entries()) {
		const crossed = crossings.slice(0, index + 1);
		const queued = index < 3 ? event : null;
		assert.ok(parseWork(detail({ ...bridge, crossed, queued, event }), binding.digest, 88),
			`ordered prefix ${crossed.join(',')} must parse`);
	}
});

test('pending guidance, real delivery and stop reason stay distinct and consistent', () => {
	// Queued guidance must be a crossed prompt below exhaustion; delivery must have been crossed.
	for (const changes of [{ queued: 'secret' }, { queued: 'warning', crossed: [] },
		{ queued: 'warning', crossed: [...crossings] }, { delivered: 'secret' },
		{ delivered: 'checkpoint_requested' }, { stop: 'secret' }, { stop: 'step_time' },
		{ stop: 'cancelled' }]) {
		assert.equal(parseWork(detail({ ...bridge, ...changes }), binding.digest, 88), undefined,
			`${JSON.stringify(changes)} must be rejected`);
	}
	const exhausted = { ...bridge, event: 'budget_exhausted', crossed: [...crossings], queued: null, stop: 'step_time', delivered: 'warning' };
	assert.ok(parseWork(detail(exhausted), binding.digest, 88));
	for (const stop of ['parent_time', 'parent_tokens', 'step_time', 'step_tokens']) {
		assert.ok(parseWork(detail({ ...exhausted, stop }), binding.digest, 88), `stop ${stop} must parse`);
	}
	const delivered = { ...bridge, event: 'instruction_delivered', queued: null, delivered: 'warning' };
	assert.ok(parseWork(detail(delivered), binding.digest, 88));
	assert.deepEqual(parseWork(detail(delivered), binding.digest, 88)?.adaptive, delivered);
});

test('numeric bounds mirror the legacy detail; tokens are a metered balance or null', () => {
	for (const changes of [{ callsLeft: -1 }, { callsLeft: 13 }, { timeLeft: -1 }, { timeLeft: 10800001 },
		{ verified: -1 }, { verified: 4 }, { verifiedAt: 0 }, { verifiedAt: 1.5 }, { tokens: -1 }, { tokens: 1.5 }, { tokens: '0' }]) {
		assert.equal(parseWork(detail({ ...bridge, ...changes }), binding.digest, 88), undefined,
			`${JSON.stringify(changes)} must be rejected`);
	}
	assert.ok(parseWork(detail({ ...bridge, tokens: 0 }), binding.digest, 88), 'a zero balance is distinct from null');
	assert.ok(parseWork(detail({ ...bridge, tokens: Number.MAX_SAFE_INTEGER }), binding.digest, 88));
	assert.equal(parseWork(detail({ ...bridge, event: 'secret' }), binding.digest, 88), undefined);
});

test('adaptive null means disabled and the private file protocol is unchanged', () => {
	assert.ok(parseWork(detail(null), binding.digest, 88), 'adaptive null means disabled, not invalid');
	const folder = privateDir('file');
	writeFileSync(join(folder, 'vm-work.json'), JSON.stringify(detail(bridge)), { mode: 0o600 });
	const work = readWork(folder, binding.key, 88);
	assert.ok(work);
	assert.deepEqual(work.adaptive, bridge);
	assert.equal(readWork(folder, binding.key, 89), undefined, 'a stale generation never joins');
	assert.equal(readWork(folder, `${binding.key}:other`, 88), undefined);
	const { key, digest } = freshKey('join');
	writeFileSync(join(folder, 'vm-progress.json'), JSON.stringify({ ...goldenProgress, attempt: digest }), { mode: 0o600 });
	const root = join(folder, '..', '..');
	const base = readProgress(root, binding.name, key);
	assert.ok(base);
	assert.equal(base.sequence, 88);
	const joined = joinWork(base, work);
	assert.deepEqual(joined.work?.adaptive, bridge);
	assert.equal('work' in base, false, 'the base object itself is never mutated');
	assert.equal('work' in joinWork({ ...base, sequence: 89 }, work), false, 'different generations never combine');
});

test('the legacy projectAdaptive fallback keeps rendering legacy and bridge-shaped base data', () => {
	const now = 1700000010000;
	const rendered = projectAdaptive(legacy, now);
	assert.ok(rendered.includes('step-1'));
	assert.ok(rendered.includes('warning'));
	assert.ok(rendered.includes('verified 1'));
	// The base reader ignores the bridge additions; the shared seven fields still render.
	assert.equal(projectAdaptive({ ...legacy, ...bridge, timeLeft: legacy.timeLeft, verified: 1, verifiedAt: 1700000000000, queued: null }, now), rendered);
	assert.equal(projectAdaptive({ ...legacy, event: 'secret' }, now), '', 'invalid legacy data stays unavailable');
	assert.equal(projectAdaptive(null, now), '');
});
