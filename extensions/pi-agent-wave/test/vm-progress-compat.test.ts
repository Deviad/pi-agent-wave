import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProgress, renderProgress, type VmProgress } from '../lib/vm-progress.ts';
import { joinWork, parseWork, readWork, type WorkSnapshot } from '../lib/vm-work.ts';
import { classify, parseObservation, type AnomalyObservation, type Diagnostic } from '../lib/progress-anomaly.ts';
import { EpisodeLedger } from '../lib/progress-episodes.ts';

// US-009 compatibility/rollback verification (tasks/prd-vm-progress-reliability.md, M17/M18 minus
// docs): old-writer/new-reader tolerance, diagnostics on/off parity through the real Python
// producers replayed with isolated doubles, new-writer/old-reader rollback against the pre-PRD
// pinned reader, bounded cleanup of episode state, alert-setting independence of the readers,
// and packaged-reader inclusion. All state is temporary; no live provider, no VM boot.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = join(ROOT, 'scripts');
const goldenDir = fileURLToPath(new URL('./support/progress-golden/', import.meta.url));
const binding: { key: string; digest: string; name: string } = JSON.parse(readFileSync(join(goldenDir, 'binding.json'), 'utf8'));
const goldenBase: Record<string, unknown> = JSON.parse(readFileSync(join(goldenDir, 'vm-progress.json'), 'utf8'));
const goldenWork: Record<string, unknown> = JSON.parse(readFileSync(join(goldenDir, 'vm-work.json'), 'utf8'));
const NOW = 1_700_000_005_000;

// Byte-exact lib/vm-progress.ts and scripts/vm_progress.py tracking output at
// a9ef3cfe4622a783e2c7ac9e16941a55036e470c (golden binding, fixed 1700000000000 ms,
// inline → provider → returned). Keep source as text: its type imports belong to that revision.
function historical(file: string, sha256: string): Buffer {
	const bytes = readFileSync(join(goldenDir, `a9ef3cfe-${file}`));
	assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, file);
	return bytes;
}
function oldReader(): string {
	const file = join(tmp('old-reader'), 'vm-progress-old.mts');
	writeFileSync(file, historical('vm-progress.ts.txt', 'eb1167e80803f7451b2f3e2cd2cbd3b55023f906fe5dfd49db3c0f824210c657'));
	return file;
}

// Isolated graph/agent state: nothing here may touch the real user home.
const temps: string[] = [];
function tmp(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `wave-compat-${label}-`));
	temps.push(dir);
	return dir;
}
const agentHome = tmp('agent-home');
process.env.PI_CODING_AGENT_DIR = agentHome;
process.env.DELEGATE_GRAPH_DB = join(agentHome, 'delegate-graph.db');
after(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

// The base reader caches per attempt digest and terminal phases are sticky: every scenario gets a
// fresh binding so no cached milestone can mask a parse result.
let serial = 0;
function freshKey(label: string): { key: string; digest: string } {
	const key = `${binding.key}:compat:${label}:${++serial}`;
	return { key, digest: createHash('sha256').update(key).digest('hex') };
}
function attemptRoot(label: string): { root: string; folder: string } {
	const root = tmp(label);
	const folder = join(root, 'acpx', binding.name);
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	return { root, folder };
}
function writeBase(folder: string, digest: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const base = { ...structuredClone(goldenBase), attempt: digest, ...overrides };
	writeFileSync(join(folder, 'vm-progress.json'), JSON.stringify(base), { mode: 0o600 });
	return base;
}
function writeDetail(folder: string, detail: Record<string, unknown>): void {
	writeFileSync(join(folder, 'vm-work.json'), JSON.stringify(detail), { mode: 0o600 });
}
function detailFor(digest: string, sequence: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { ...structuredClone(goldenWork), attempt: digest, sequence, ...overrides };
}
function observation(key: string, p: VmProgress, detail: 'current' | 'absent', work: WorkSnapshot | null, now: number, lifecycle: 'active' | 'exited' = 'active'): AnomalyObservation {
	// The reader's phase is a validated string; parseObservation re-validates the narrowed shape.
	const parsed = parseObservation({
		binding: key, lifecycle, outcome: lifecycle === 'exited' ? 'completed' : 'unknown', independentReview: false,
		launchedAt: now - 600_000, sample: { sequence: p.sequence, at: p.at, phase: p.phase, calls: p.calls },
		invalidRead: false, detail, work, stream: null, completedCalls: p.calls,
	});
	assert.ok(parsed, 'observation must be valid');
	return parsed;
}

test('M17 old-writer milestone-only snapshot: base renders, detail degrades, no false silence', () => {
	const { key, digest } = freshKey('old-writer');
	const { root, folder } = attemptRoot('old-writer');
	writeBase(folder, digest); // no vm-work.json, no vm-activity.json, no adaptive events
	const p = readProgress(root, binding.name, key);
	assert.ok(p, 'old-format base sample must parse');
	assert.equal(p.sequence, 88);
	assert.equal(p.calls, 36);
	const rendered = renderProgress(p, NOW);
	assert.notEqual(rendered, 'no progress reported');
	assert.match(rendered, /awaiting provider response/);
	assert.match(rendered, /call 36/);
	assert.equal(readWork(folder, key, p.sequence), undefined);
	const joined = joinWork(p, undefined);
	assert.deepEqual(joined, p);
	assert.equal('work' in joined, false);
	// The detail surface degrades to the milestone text, never to silence.
	assert.notEqual(renderProgress(p, NOW, 'detail'), 'no progress reported');
});

test('M18 new-writer extra base fields stay parseable (forward tolerance)', () => {
	const { key, digest } = freshKey('extra-fields');
	const { root, folder } = attemptRoot('extra-fields');
	writeBase(folder, digest, { futureField: { nested: true }, futureFlag: 1 });
	const p = readProgress(root, binding.name, key);
	assert.ok(p, 'unknown extra base fields must not reject the core sample');
	assert.equal(p.calls, 36);
	assert.notEqual(renderProgress(p, NOW), 'no progress reported');
});

test('M17 strict detail refusal: unsupported versions, unknown fields and mismatches never crash or silence the base', () => {
	// Positive control first: the golden detail parses and joins at its own generation.
	const control = freshKey('detail-control');
	const controlDirs = attemptRoot('detail-control');
	writeBase(controlDirs.folder, control.digest);
	writeDetail(controlDirs.folder, detailFor(control.digest, 88));
	const controlBase = readProgress(controlDirs.root, binding.name, control.key);
	assert.ok(controlBase);
	const controlWork = readWork(controlDirs.folder, control.key, 88);
	assert.ok(controlWork, 'valid detail must parse');
	assert.equal(controlWork.sequence, 88);
	assert.ok('work' in joinWork(controlBase, controlWork));

	const variants: Array<{ label: string; detail: Record<string, unknown> }> = [
		{ label: 'unsupported-version', detail: detailFor('', 88, { version: 999 }) },
		{ label: 'v1-mislabeled-v2', detail: detailFor('', 88, { version: 2 }) },
		{ label: 'extra-key', detail: detailFor('', 88, { futureDetail: 1 }) },
		{ label: 'unknown-tool', detail: detailFor('', 88, { tools: { telepathy: { started: 1, ok: 1, blocked: 0, failed: 0, replayed: 0 } } }) },
		{ label: 'unknown-kind', detail: detailFor('', 88, { lastWork: { at: NOW, kind: 'teleported' } }) },
		{ label: 'unknown-inspection', detail: detailFor('', 88, { inspection: 'v3' }) },
	];
	for (const variant of variants) {
		const { key, digest } = freshKey(variant.label);
		const { root, folder } = attemptRoot(variant.label);
		writeBase(folder, digest);
		const detail = { ...variant.detail, attempt: digest };
		writeDetail(folder, detail);
		assert.equal(parseWork(detail, digest, 88), undefined, `${variant.label}: parseWork must refuse`);
		assert.equal(readWork(folder, key, 88), undefined, `${variant.label}: readWork must refuse`);
		const p = readProgress(root, binding.name, key);
		assert.ok(p, `${variant.label}: base survives a bad detail`);
		assert.notEqual(renderProgress(p, NOW), 'no progress reported', `${variant.label}: no false silence`);
		assert.deepEqual(joinWork(p, readWork(folder, key, 88)), p);
	}
	// Identity and generation binding: a foreign attempt digest or a stale sequence is refused.
	const mismatch = freshKey('detail-mismatch');
	const mismatchDirs = attemptRoot('detail-mismatch');
	writeBase(mismatchDirs.folder, mismatch.digest);
	const foreign = freshKey('foreign-attempt');
	writeDetail(mismatchDirs.folder, detailFor(foreign.digest, 88));
	assert.equal(readWork(mismatchDirs.folder, mismatch.key, 88), undefined, 'foreign attempt digest refused');
	writeDetail(mismatchDirs.folder, detailFor(mismatch.digest, 89));
	assert.equal(readWork(mismatchDirs.folder, mismatch.key, 88), undefined, 'sequence mismatch refused');
	assert.ok(readProgress(mismatchDirs.root, binding.name, mismatch.key), 'base still renders after refused details');
});

test('M17 every shipped invalid golden detail is refused while the base keeps rendering', () => {
	const { root, folder } = attemptRoot('golden-invalid');
	writeBase(folder, binding.digest); // golden binding: digest and sequence 88 match the golden files
	const workDir = join(goldenDir, 'work');
	const invalid = readdirSync(workDir).filter(name => name.startsWith('invalid-') || name === 'malformed.json');
	assert.ok(invalid.length >= 15, 'the golden invalid corpus must be present');
	for (const name of invalid) {
		const bytes = readFileSync(join(workDir, name));
		const path = join(folder, 'vm-work.json');
		writeFileSync(path, bytes, { mode: 0o600 });
		chmodSync(path, 0o600); // the private-file protocol refuses group/other bits; keep content the only variable
		if (name !== 'malformed.json') {
			// Content-level proof independent of the file protocol: the parser itself refuses.
			assert.equal(parseWork(JSON.parse(bytes.toString()), binding.digest, 88), undefined, `${name} content must be refused`);
		}
		assert.equal(readWork(folder, binding.key, 88), undefined, `${name} must be refused`);
		const p = readProgress(root, binding.name, binding.key);
		assert.ok(p, `${name}: base survives`);
		assert.notEqual(renderProgress(p, NOW), 'no progress reported');
	}
	const validPath = join(folder, 'vm-work.json');
	writeFileSync(validPath, readFileSync(join(workDir, 'valid.json')), { mode: 0o600 });
	chmodSync(validPath, 0o600);
	assert.ok(readWork(folder, binding.key, 88), 'valid golden detail parses after the invalid sweep');
});

// Shared with the packaged-reader case below: the real producers' terminal long-session output.
let emittedOn: ReturnType<typeof emitLongSession> | undefined;

function emitLongSession(mode: 'on' | 'off'): { root: string; folder: string; key: string; calls: number; sequence: number; workPresent: boolean } {
	const { key } = freshKey(`emit-${mode}`);
	const root = tmp(`emit-${mode}`);
	const result = spawnSync('python3', ['-I', '-B', join(ROOT, 'test/support/vm/test_progress_compat.py'), '--emit', root, mode, key],
		{ encoding: 'utf8', timeout: 120_000 });
	assert.equal(result.status, 0, `producer replay (${mode}) failed:\n${result.stdout}\n${result.stderr}`);
	const summary: { phase: string; calls: number; sequence: number; workPresent: boolean } = JSON.parse(result.stdout.trim());
	assert.equal(summary.phase, 'finished');
	assert.equal(summary.workPresent, mode === 'on');
	return { root, folder: join(root, 'acpx', binding.name), key, calls: summary.calls, sequence: summary.sequence, workPresent: summary.workPresent };
}

test('M17 real-producer long session replay: diagnostics on/off parity reaches the TypeScript readers', () => {
	const on = emitLongSession('on');
	const off = emitLongSession('off');
	emittedOn = on;
	// Same counted work either way; the mechanical ceilings are gone in both modes. The base
	// generation counter legitimately advances faster with detail instrumentation (each work event
	// is a mark); M17 parity is about work results, routing, evidence authority and budgets, and the
	// detail always binds to its own base generation.
	assert.equal(on.calls, off.calls);
	assert.ok(on.calls > 16, 'long session exceeds the pre-PRD call ceiling');
	assert.ok(on.sequence > 96, 'long session exceeds the pre-PRD sequence ceiling');
	assert.ok(off.sequence > 96, 'diagnostics-off long session also exceeds the pre-PRD sequence ceiling');
	const onBase = readProgress(on.root, binding.name, on.key);
	const offBase = readProgress(off.root, binding.name, off.key);
	assert.ok(onBase);
	assert.ok(offBase);
	assert.equal(onBase.calls, on.calls);
	assert.equal(onBase.sequence, on.sequence);
	assert.equal(onBase.phase, 'finished');
	assert.equal(offBase.calls, off.calls);
	assert.equal(offBase.sequence, off.sequence);
	assert.equal(offBase.phase, 'finished');
	assert.notEqual(renderProgress(onBase, NOW), 'no progress reported');
	assert.notEqual(renderProgress(offBase, NOW), 'no progress reported');
	assert.match(renderProgress(onBase, NOW), /broker returned; awaiting capture/);
	assert.match(renderProgress(offBase, NOW), /broker returned; awaiting capture/);
	// Detail exists only with diagnostics on; the off mode degrades to the milestone, not to silence.
	const onWork = readWork(on.folder, on.key, onBase.sequence);
	assert.ok(onWork, 'diagnostics-on detail must reach readWork');
	assert.equal(onWork.sequence, onBase.sequence, 'detail binds to its own base generation');
	assert.equal(onWork.inspection, 'legacy');
	assert.deepEqual(onWork.tools.runCheck, { started: 2, ok: 2, blocked: 0, failed: 0, replayed: 0 });
	assert.equal(onWork.remaining.checks, 1);
	assert.equal(readWork(off.folder, off.key, offBase.sequence), undefined);
	assert.ok('work' in joinWork(onBase, onWork));
	assert.equal('work' in joinWork(offBase, undefined), false);
	// The classifier sees the same terminal outcome either way.
	const onDiagnostic = classify(observation(on.key, onBase, 'current', onWork, NOW, 'exited'), undefined, NOW);
	const offDiagnostic = classify(observation(off.key, offBase, 'absent', null, NOW, 'exited'), undefined, NOW);
	assert.equal(onDiagnostic.kind, offDiagnostic.kind);
	assert.equal(onDiagnostic.kind, 'terminal');
	assert.equal(onDiagnostic.notify, offDiagnostic.notify);
});

test('M18 rollback: a9ef3cfe reader tolerates new-writer files within its limits and refuses beyond them cleanly', () => {
	const oldFile = oldReader();

	const short = freshKey('rollback-short');
	const shortDirs = attemptRoot('rollback-short');
	// New writer: within old limits, but carrying the new detail file and an unknown extra field.
	writeBase(shortDirs.folder, short.digest, { sequence: 20, calls: 4, phase: 'returned', at: NOW - 2000, futureField: true });
	writeDetail(shortDirs.folder, detailFor(short.digest, 20));
	const long = freshKey('rollback-long');
	const longDirs = attemptRoot('rollback-long');
	writeBase(longDirs.folder, long.digest, { sequence: 200, calls: 120, phase: 'finished', at: NOW - 2000 });

	const script = `
const [oldFile, shortDir, longDir, shortKey, longKey, name, nowText] = process.argv.slice(1);
const { pathToFileURL } = await import('node:url');
const { readProgress, renderProgress } = await import(pathToFileURL(oldFile).href);
const now = Number(nowText);
const short = readProgress(shortDir, name, shortKey);
const long = readProgress(longDir, name, longKey);
console.log(JSON.stringify({
	shortParsed: short !== undefined, shortRender: renderProgress(short, now),
	longParsed: long !== undefined, longRender: renderProgress(long, now),
}));
`;
	const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script,
		oldFile, shortDirs.root, longDirs.root, short.key, long.key, binding.name, String(NOW)], { encoding: 'utf8', timeout: 60_000 });
	assert.equal(result.status, 0, result.stderr);
	const old: { shortParsed: boolean; shortRender: string; longParsed: boolean; longRender: string } = JSON.parse(result.stdout.trim());
	// Core repair stays functional on the old reader even with new-writer files beside the base.
	assert.equal(old.shortParsed, true);
	assert.match(old.shortRender, /provider returned; validating/);
	assert.match(old.shortRender, /call 4/);
	assert.notEqual(old.shortRender, 'no progress reported');
	// Beyond the old ceilings the old reader refuses cleanly (undefined, no crash, no throw).
	assert.equal(old.longParsed, false);
	assert.equal(old.longRender, 'no progress reported');
	// The current reader handles the same long-session snapshot: the fix is in the reader bounds.
	const current = readProgress(longDirs.root, binding.name, long.key);
	assert.ok(current);
	assert.equal(current.calls, 120);
	assert.equal(current.sequence, 200);
});

test('M18 cleanup: episode state and claim files live inside the attempt folder and ordinary cleanup removes them', () => {
	const { key } = freshKey('episodes');
	const { root, folder } = attemptRoot('episodes');
	const notices: unknown[] = [];
	const options = { owner: 'compat-owner', now: () => NOW };
	const ledger = new EpisodeLedger({ ...options, folder, sink: { deliver(notice) { notices.push(notice); return 'accepted'; } } });
	// Drive the real classifier to a notifying alarm (provider quiet on a stale provider milestone).
	const stale: VmProgress = { sequence: 20, at: NOW - 130_000, phase: 'provider', calls: 5, snapshot: 'inline', reads: 0, repeats: 0, correction: false, reason: null };
	const obs = observation(key, stale, 'absent', null, NOW);
	let diagnostic: Diagnostic = classify(obs, undefined, NOW);
	for (let step = 1; step <= 5 && !diagnostic.notify; step++) diagnostic = classify(obs, diagnostic.state, NOW + step * 60_000);
	assert.equal(diagnostic.notify, true, 'a stale provider milestone must eventually notify');
	assert.notEqual(diagnostic.kind, 'normal');
	assert.notEqual(diagnostic.kind, 'terminal');
	ledger.advance(key, diagnostic);
	assert.ok(existsSync(join(folder, 'vm-episodes.json')), 'episode state is written inside the attempt folder');
	assert.ok(readdirSync(folder).some(name => name.startsWith('vm-episode-claim-') && name.endsWith('.json')), 'claim receipt is inside the attempt folder');
	assert.ok(notices.length >= 1, 'the opened episode was delivered');
	// On restart an unknown ledger version must not be treated as an empty history.
	const restart = attemptRoot('unsupported-ledger');
	const path = join(restart.folder, 'vm-episodes.json');
	const state = JSON.parse(readFileSync(join(folder, 'vm-episodes.json'), 'utf8'));
	const unsupported = JSON.stringify({ ...state, version: 999 });
	writeFileSync(path, unsupported, { mode: 0o600 });
	const unexpected: unknown[] = [];
	new EpisodeLedger({ ...options, folder: restart.folder, sink: { deliver(notice) { unexpected.push(notice); return 'accepted'; } } }).advance(key, diagnostic);
	assert.deepEqual(unexpected, []);
	assert.equal(readFileSync(path, 'utf8'), unsupported);
	assert.deepEqual(readdirSync(restart.folder), ['vm-episodes.json']);
	ledger.finish(key); // normal close prunes the claim, keeps the bounded state file
	assert.ok(existsSync(join(folder, 'vm-episodes.json')));
	// The existing supervisor cleanup (scripts/cleanup_tree.py) removes the attempt tree whole;
	// no separate reaper is needed because nothing lives outside it.
	const cleanup = spawnSync('python3', ['-I', '-B', '-c',
		'import sys; sys.path.insert(0, sys.argv[1]); from pathlib import Path; from cleanup_tree import remove_run_tree; ' +
		'errors = remove_run_tree(Path(sys.argv[2]), Path(sys.argv[3])); print("\\n".join(errors)); sys.exit(1 if errors else 0)',
		SCRIPTS, realpathSync(root), realpathSync(folder)], { encoding: 'utf8', timeout: 30_000 });
	assert.equal(cleanup.status, 0, cleanup.stdout + cleanup.stderr);
	assert.equal(existsSync(folder), false, 'ordinary cleanup removed the episode state and claims with the attempt');
	assert.ok(existsSync(root), 'cleanup stays inside the declared tree');
});

test('M18 alert settings do not change reader or classifier output', () => {
	const previous = process.env.PI_WAVE_PROGRESS_ALERTS;
	const results: Array<{ rendered: string; kind: string; flags: readonly string[]; notify: boolean }> = [];
	try {
		for (const setting of [undefined, '0', '1']) {
			if (setting === undefined) delete process.env.PI_WAVE_PROGRESS_ALERTS;
			else process.env.PI_WAVE_PROGRESS_ALERTS = setting;
			const { key, digest } = freshKey(`alerts-${setting ?? 'unset'}`);
			const { root, folder } = attemptRoot(`alerts-${setting ?? 'unset'}`);
			writeBase(folder, digest, { sequence: 20, calls: 3, phase: 'check', at: NOW - 500, snapshot: 'inline', reads: 0 });
			const p = readProgress(root, binding.name, key);
			assert.ok(p);
			const diagnostic = classify(observation(key, p, 'absent', null, NOW), undefined, NOW);
			results.push({ rendered: renderProgress(p, NOW), kind: diagnostic.kind, flags: diagnostic.flags, notify: diagnostic.notify });
		}
	} finally {
		if (previous === undefined) delete process.env.PI_WAVE_PROGRESS_ALERTS;
		else process.env.PI_WAVE_PROGRESS_ALERTS = previous;
	}
	assert.deepEqual(results[1], results[0], 'PI_WAVE_PROGRESS_ALERTS=0 must not change readers/classifier');
	assert.deepEqual(results[2], results[0], 'PI_WAVE_PROGRESS_ALERTS=1 must not change readers/classifier');
});

test('M17 packaged readers: the npm artifact parses old-format and real-producer snapshots', () => {
	const replay = emittedOn ?? emitLongSession('on');
	const packDir = tmp('pack');
	const packed = spawnSync('npm', ['pack', '--offline', '--cache', tmp('npm-cache'), '--json', '--ignore-scripts', '--pack-destination', packDir],
		{ cwd: ROOT, encoding: 'utf8', timeout: 180_000, env: { ...process.env, npm_config_fund: 'false', npm_config_audit: 'false' } });
	assert.equal(packed.status, 0, packed.stderr);
	const reports: Array<{ filename: string; entryCount: number }> = JSON.parse(packed.stdout);
	const tarball = join(packDir, reports[0].filename);
	assert.ok(existsSync(tarball));
	const extractDir = tmp('extract');
	const tar = spawnSync('tar', ['-xzf', tarball, '-C', extractDir], { encoding: 'utf8' });
	assert.equal(tar.status, 0, tar.stderr);
	const libDir = join(extractDir, 'package', 'lib');
	for (const entry of ['vm-progress.ts', 'vm-work.ts', 'progress-anomaly.ts', 'progress-episodes.ts']) {
		assert.ok(existsSync(join(libDir, entry)), `${entry} must ship in the artifact`);
	}
	const milestone = freshKey('packaged-milestone');
	const milestoneDirs = attemptRoot('packaged-milestone');
	writeBase(milestoneDirs.folder, milestone.digest);
	const oldDirs = attemptRoot('packaged-old');
	writeFileSync(join(oldDirs.folder, 'vm-progress.json'), historical('vm-progress.json',
		'fb7411980a755994d9cbe117a06d48861bad5f0274d7155c3f732331cd7ac05e'), { mode: 0o600 });
	writeDetail(oldDirs.folder, detailFor(binding.digest, 5, { version: 999 }));
	const short = attemptRoot('packaged-short');
	const { key } = freshKey('packaged-short');
	const writer = spawnSync('python3', ['-I', '-B', '-c', `
import sys, threading
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import vm_progress as progress
with progress.tracking(Path(sys.argv[2]) / 'vm-progress.json', sys.argv[3]):
    progress.mark('inline')
    progress.mark('provider')
    progress.mark('returned')
for thread in threading.enumerate():
    if thread is not threading.current_thread():
        thread.join(5)
        assert not thread.is_alive()
`, join(extractDir, 'package/scripts'), short.folder, key], { encoding: 'utf8', timeout: 30_000 });
	assert.equal(writer.status, 0, writer.stderr);
	assert.ok(existsSync(join(short.folder, 'vm-work.json')));
	console.log('Packed entries:', reports[0].entryCount, 'progress files:', readdirSync(libDir).filter(name => /progress|vm-work/.test(name)));
	const script = `
const [libDir, oldDir, newDir, oldKey, newKey, name, oldFile, shortDir, shortKey, milestoneDir, milestoneKey, nowText] = process.argv.slice(1);
const { pathToFileURL } = await import('node:url');
const { readProgress, renderProgress } = await import(pathToFileURL(libDir + '/vm-progress.ts').href);
const { readWork, joinWork } = await import(pathToFileURL(libDir + '/vm-work.ts').href);
const now = Number(nowText);
const rollback = await import(pathToFileURL(oldFile).href);
const short = rollback.readProgress(shortDir, name, shortKey);
const oldSample = readProgress(oldDir, name, oldKey);
const newSample = readProgress(newDir, name, newKey);
const work = newSample ? readWork(newDir + '/acpx/' + name, newKey, newSample.sequence) : undefined;
console.log(JSON.stringify({
	milestoneRender: renderProgress(readProgress(milestoneDir, name, milestoneKey), now),
	oldRender: renderProgress(oldSample, now),
	unsupportedRejected: oldSample?.sequence === 5 && readWork(oldDir + '/acpx/' + name, oldKey, 5) === undefined,
	rollbackCalls: short?.calls, rollbackPhase: short?.phase,
	longRejected: rollback.readProgress(newDir, name, newKey) === undefined,
	newCalls: newSample ? newSample.calls : null,
	newSequence: newSample ? newSample.sequence : null,
	workParsed: work !== undefined,
	workInspection: work ? work.inspection : null,
	joined: newSample && work ? 'work' in joinWork(newSample, work) : false,
}));
`;
	const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script,
		libDir, oldDirs.root, replay.root, binding.key, replay.key, binding.name, oldReader(), short.root, key,
		milestoneDirs.root, milestone.key, String(NOW)],
		{ encoding: 'utf8', timeout: 60_000 });
	assert.equal(result.status, 0, result.stderr);
	const packaged: { milestoneRender: string; oldRender: string; unsupportedRejected: boolean; rollbackCalls: number; rollbackPhase: string;
		longRejected: boolean; newCalls: number | null; newSequence: number | null; workParsed: boolean;
		workInspection: string | null; joined: boolean } = JSON.parse(result.stdout.trim());
	assert.match(packaged.milestoneRender, /call 36/);
	assert.match(packaged.oldRender, /broker returned; awaiting capture/);
	assert.equal(packaged.unsupportedRejected, true);
	assert.equal(packaged.rollbackCalls, 1);
	assert.equal(packaged.rollbackPhase, 'finished');
	assert.equal(packaged.longRejected, true);
	assert.notEqual(packaged.oldRender, 'no progress reported');
	assert.equal(packaged.newCalls, replay.calls);
	assert.equal(packaged.newSequence, replay.sequence);
	assert.equal(packaged.workParsed, true);
	assert.equal(packaged.workInspection, 'legacy');
	assert.equal(packaged.joined, true);
	assert.ok(reports[0].entryCount > 0, 'pack report carries the artifact entry count');
});
