import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GraphStore } from '../store.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { renderStatus } from '../commands.ts';
import { blockerFor, lifecycleFor } from '../lib/worker-lifecycle.ts';
import assert from 'node:assert/strict';
import { ensureViewer, renderViewerFrame, viewerExitDecision, viewerLabel, viewerState, terminalText } from '../lib/worker-view.ts';

const view = { workspace: 'w1', db: '/private/db', key: 'attempt', role: 'reviewer' };

test('read-only viewer follows publication until capture; status agrees without Herdr', { timeout: 15000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), 'wave-view-'));
	const dbPath = join(root, 'graph.db');
	const store = new GraphStore({ dbPath });
	t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
	const model = 'openai-codex/gpt-5.6-sol';
	const { runId } = store.initRun('viewer', 'build', 'Plan', {
		input: { kind: 'model', model, reason: 'test' },
		routes: [{ role: 'thinker', tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null }],
	});
	const operation = store.next(runId).operations[0];
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: operation.id, role: 'thinker', modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
	const attemptKey = identity.attemptKey;
	const agentId = store.registerAgent({ runId, name: 'planner', node: operation.node, role: 'thinker', transport: 'headless', currentTask: operation.task,
		acpAgent: identity.agent, acpxRecordId: 'record', acpxSessionId: 'session', acpxState: 'alive', acpxAttemptKey: attemptKey,
		agentFsSessionId: 'session', agentFsDbPath: join(root, 'delta.db'), acpxCancelScript: join(root, 'cancel.sh') });
	const initial = store.beginRuntimeAttempt({ identity, sessionId: 'session', requestId: null, policyDigest: store.policy(runId).digest, agentId });
	const viewer = spawn(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../scripts/worker-view.ts', import.meta.url))], {
		env: { WAVE_VIEW_DB: dbPath, WAVE_VIEW_KEY: attemptKey },
	});
	t.after(() => { if (viewer.exitCode === null) viewer.kill(); });
	const closed = once(viewer, 'close');
	viewer.stdin.end();
	let published = false, captured = false;
	for await (const frame of viewer.stdout.setEncoding('utf8')) {
		if (!published) {
			assert.match(frame, /Running · \d+s/);
			assert.match(renderStatus(store, runId), /process=Running/);
			writeFileSync(join(root, 'worker-result.json'), '{}');
			published = true;
		} else {
			assert.match(frame, /Finished — awaiting capture/);
			assert.doesNotMatch(frame, /\d+s ·/);
			const status = renderStatus(store, runId);
			assert.equal(status.match(/Finished — awaiting capture/g)?.length, 3);
			assert.deepEqual(store.runtimeAttempt(attemptKey), initial);
			const saved = store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 },
				candidate: { kind: 'research', answer: store.retainRuntimeContent(Buffer.from('plan')), sources: [] } });
			assert.equal(lifecycleFor(store, saved).viewer, 'close');
			assert.equal(renderStatus(store, runId).match(/Saved — awaiting decision/g)?.length, 3);
			captured = true;
		}
	}
	assert.equal((await closed)[0], 0);
	assert.ok(captured);
	store.decideRuntimeCandidate({ attemptKey, decision: 'rejected', reason: 'sensitive-canary' });
	assert.equal(blockerFor(store, runId), `rejected ${operation.id}`);
	assert.doesNotMatch(renderStatus(store, runId), /sensitive-canary/);
});

test('US-007: the viewer renders the projection work detail and warning, and never claims an episode', { timeout: 15000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), 'wave-view-work-'));
	const dbPath = join(root, 'graph.db');
	const store = new GraphStore({ dbPath });
	t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
	const model = 'openai-codex/gpt-5.6-sol';
	const { runId } = store.initRun('viewer-work', 'build', 'Plan', {
		input: { kind: 'model', model, reason: 'test' },
		routes: [{ role: 'thinker', tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null }],
	});
	const operation = store.next(runId).operations[0];
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: operation.id, role: 'thinker', modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
	const attemptKey = identity.attemptKey;
	const runDir = join(root, 'runs', 'delegate-graph-herdr-work');
	const folder = join(runDir, 'acpx', 'planner');
	mkdirSync(folder, { recursive: true });
	const agentId = store.registerAgent({ runId, runDirectory: runDir, name: 'planner', node: operation.node, role: 'thinker', transport: 'headless', currentTask: operation.task,
		acpAgent: identity.agent, acpxRecordId: 'record', acpxSessionId: 'session', acpxState: 'alive', acpxAttemptKey: attemptKey,
		agentFsSessionId: 'session', agentFsDbPath: join(root, 'delta.db'), acpxCancelScript: join(folder, 'cancel.sh') });
	store.beginRuntimeAttempt({ identity, sessionId: 'session', requestId: null, policyDigest: store.policy(runId).digest, agentId });
	const attempt = createHash('sha256').update(attemptKey).digest('hex');
	const now = Date.now();
	writeFileSync(join(folder, 'vm-progress.json'), JSON.stringify({ attempt, sequence: 4, phase: 'provider', at: now - 5000, calls: 2, snapshot: 'indexed', reads: 8, repeats: 1, correction: true, reason: 'syntax' }), { mode: 0o600 });
	writeFileSync(join(folder, 'vm-work.json'), JSON.stringify({ version: 1, attempt, sequence: 4, inspection: 'v2', lastWork: { at: now - 3000, kind: 'content_changed' }, active: null, tools: { workspaceEdit: { started: 2, ok: 2, blocked: 0, failed: 0, replayed: 0 } }, remaining: { readBytes: null, repositoryBytes: null, checks: 3, milliseconds: null, providerCalls: 5, outputTokens: null }, repeat: { kind: 'none', consecutive: 0, since: null }, adaptive: null }), { mode: 0o600 });
	const viewer = spawn(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../scripts/worker-view.ts', import.meta.url))], {
		env: { WAVE_VIEW_DB: dbPath, WAVE_VIEW_KEY: attemptKey },
	});
	t.after(() => { if (viewer.exitCode === null) viewer.kill(); });
	let out = '', saw = false;
	for await (const chunk of viewer.stdout.setEncoding('utf8')) {
		out += chunk;
		if (/call 2/.test(out) && /checks left 3/.test(out)) { saw = true; break; }
	}
	viewer.kill();
	assert.ok(saw, 'the viewer renders the projection work detail from the same shared projection');
	assert.doesNotMatch(out, /episode claimed|notification delivered/, 'the viewer never claims episodes or notifies');
});

test('viewer starts unfocused once across resume, never passes task or identity into shell', async () => {
	const tabs: {label: string}[] = [];
	const commands: string[][] = [];
	const run = async (...argv: string[]) => {
		commands.push(argv);
		if (argv[1] === 'list') return JSON.stringify({result: {tabs}});
		if (argv[1] === 'create') {
			assert.ok(argv.includes('--no-focus'));
			tabs.push({label: argv[argv.indexOf('--label') + 1]});
			return JSON.stringify({result: {tab: {tab_id: 't'}, root_pane: {pane_id: 'p'}}});
		}
		return '';
	};
	const input = {...view, key: 'attempt; echo injected'};
	assert.ok(await ensureViewer(input, run));
	assert.ok(await ensureViewer(input, run));
	assert.deepEqual(commands.map(x => x[1]), ['list','create','run','list']);
	assert.doesNotMatch(commands[2].join(' '), /injected/);
	assert.ok(commands[1].includes(`WAVE_VIEW_AGENT=wave-reviewer-${viewerLabel(input).slice(-8)}`));
	assert.notEqual(viewerLabel(view), viewerLabel({...view, db: '/other'}));
});

test('failed pane launch cleans only its newly created tab, falls back inline', async () => {
	const calls: string[][] = [];
	assert.equal(await ensureViewer(view, async (...argv) => {
		calls.push(argv);
		if (argv[1] === 'list') return '{"result":{"tabs":[]}}';
		if (argv[1] === 'create') return '{"result":{"tab":{"tab_id":"new"},"root_pane":{"pane_id":"p"}}}';
		throw new Error('unavailable');
	}), false);
	assert.deepEqual(calls.at(-1), ['tab','close','new']);
});

test('only successful capture exits, not failure, cancellation or empty exit', () => {
	const row = { run_status: 'blocked', operation_status: 'running' };
	assert.equal(viewerState(row).label, 'Unknown');
	assert.equal(viewerState({ ...row, collection_failed_at: 'failed' }).viewer, 'dismiss');
	assert.equal(viewerState({ ...row, kind: 'exited', candidate_id: 'candidate', decision: 'accepted' }).viewer, 'close');
	for (const kind of ['failed','cancelled','interrupted','exited']) assert.equal(viewerState({ ...row, kind }).viewer, 'dismiss');
	assert.equal(terminalText('\x1b]52;bad\x07\r\u009b'), ']52;bad');
});

test('viewerExitDecision closes terminal states, times dismiss and stale states, and never times out Running', () => {
	assert.equal(viewerExitDecision({ label: 'Saved — awaiting decision', viewer: 'close' }, { elapsedInPhaseMs: 0 }).action, 'exit');
	assert.equal(viewerExitDecision({ label: 'Cancelled', viewer: 'dismiss' }, { elapsedInPhaseMs: 0, dismissGraceMs: 120_000 }).action, 'exit');
	const nearlyDone = viewerExitDecision({ label: 'Failed', viewer: 'dismiss' }, { elapsedInPhaseMs: 119_999, dismissGraceMs: 120_000, pollMs: 1000 });
	assert.equal(nearlyDone.action, 'wait');
	if (nearlyDone.action === 'wait') assert.ok(nearlyDone.delayMs <= 1);
	assert.equal(viewerExitDecision({ label: 'Failed', viewer: 'dismiss' }, { elapsedInPhaseMs: 120_000, dismissGraceMs: 120_000 }).action, 'exit');
	assert.equal(viewerExitDecision({ label: 'Failed', viewer: 'dismiss' }, { elapsedInPhaseMs: 0, dismissGraceMs: 0 }).action, 'exit');
	const dismissDefault = { label: 'Failed', viewer: 'dismiss' } as const;
	assert.equal(viewerExitDecision(dismissDefault, { elapsedInPhaseMs: 0 }).action, 'wait');
	assert.equal(viewerExitDecision(dismissDefault, { elapsedInPhaseMs: 119_000 }).action, 'wait');
	assert.equal(viewerExitDecision(dismissDefault, { elapsedInPhaseMs: 120_000 }).action, 'exit');
	const staleDefault = { label: 'Unknown', viewer: 'refresh' } as const;
	assert.equal(viewerExitDecision(staleDefault, { elapsedInPhaseMs: 599_999 }).action, 'wait');
	assert.equal(viewerExitDecision(staleDefault, { elapsedInPhaseMs: 600_000 }).action, 'exit');
	assert.equal(viewerExitDecision({ label: 'Running', viewer: 'refresh' }, { elapsedInPhaseMs: 10_000_000 }).action, 'wait');
});

test('worker view redraws in place without full-screen blanking escape', () => {
	const frame = renderViewerFrame(['first row', 'second row', '']);
	assert.equal(frame.includes('\x1b[2J'), false);
	assert.equal(frame, '\x1b[Hfirst row\x1b[K\nsecond row\x1b[K\n\x1b[K\x1b[J');
	assert.equal(renderViewerFrame(['tail\nline']), '\x1b[Htail\x1b[K\nline\x1b[K\x1b[J');
});
