import { createHash } from 'node:crypto';
import { renderStatus } from '../commands.ts';
import { watchRun } from '../index.ts';
import { readProgress, renderProgress } from '../lib/vm-progress.ts';
import { draftLines } from '../lib/vm-draft.ts';
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { resolveFixtureModel } from "./support/isolated-routing.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { attemptDetail, refreshAgentListLiveViews } from "../agent-list.ts";
import { LIVE_VIEW_PENDING, LIVE_VIEW_UNAVAILABLE, liveViewFor, refreshLiveView, resetLiveViewsForTests, streamRunDirectory } from "../lib/live-stream.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { GraphStore } from "../store.ts";
import { packageRoot } from "./support/repoRoot.ts";

/**
 * The live view for a worker that has no terminal. US-003 gave a headless worker a stream to publish;
 * these prove the view actually reads it, that it does so without ever blocking the terminal, and that a
 * worker publishing nothing says so rather than showing a capture file in its place.
 */

const dirs: string[] = [];
const drivers: ChildProcess[] = [];
/** The supervisor of each started worker, which leads its own process group and must be killed as one. */
const supervisorGroups: number[] = [];
afterEach(() => {
	resetLiveViewsForTests();
	// The driver starts the supervisor with `start_new_session`, so it survives killing the driver: only a
	// process-group kill reaches it and its PTY child and worker. Without this the suite leaks a supervisor,
	// a `script` PTY and a worker per test, none of which ever exit.
	for (const pid of supervisorGroups.splice(0)) {
		try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
	}
	for (const driver of drivers.splice(0)) {
		driver.kill("SIGTERM");
		setTimeout(() => driver.kill("SIGKILL"), 200).unref?.();
	}
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ROLES = ["thinker", "implementer", "reviewer", "tester", "auditor", "searcher"];
const MODEL = "openai-codex/gpt-5.6-sol";

interface StartedWorker { root: string; runDir: string; attemptDir: string; cancelScript: string; attemptKey: string }

/** Starts the real supervisor and a real worker, and reports where it put them. */
async function startLiveWorker(): Promise<StartedWorker> {
	const driver = spawn("python3", [join(packageRoot, "test/support/live-view-driver.py")], { stdio: ["ignore", "pipe", "pipe"] });
	drivers.push(driver);
	let stderr = "";
	driver.stderr!.setEncoding("utf8");
	driver.stderr!.on("data", (chunk: string) => { stderr += chunk; });
	return await new Promise<StartedWorker>((resolve, reject) => {
		let text = "";
		const timer = setTimeout(() => reject(new Error(`the live-view driver did not report a worker in 20s; stderr: ${stderr.slice(-400)}`)), 20_000);
		driver.stdout!.setEncoding("utf8");
		driver.stdout!.on("data", (chunk: string) => {
			text += chunk;
			// The driver prints its record on one line and then holds the worker alive.
			const line = text.split("\n").find((item) => item.trim().startsWith("{"));
			if (!line) return;
			try {
				const parsed = JSON.parse(line) as StartedWorker & { workerPid?: number };
				if (typeof parsed.workerPid === "number") supervisorGroups.push(parsed.workerPid);
				// The driver's own scratch root is the test's to remove: it outlives the driver by design.
				dirs.push(parsed.root);
				clearTimeout(timer);
				resolve(parsed);
			} catch { /* partial line: the next chunk completes it */ }
		});
		driver.on("error", (error) => { clearTimeout(timer); reject(error); });
	});
}

/** A run with the policy the store needs, so the detail view has real rows to read. */
function newRun(store: GraphStore, story: string): { runId: string; operationId: string } {
	const resolved = resolveFixtureModel(dirs, MODEL, ROLES);
	const policy = { kind: "model" as const, input: resolved.input, routes: resolved.roles.map((route: Record<string, any>) => ({ role: route.role, tier: route.tier, chain: route.models, thinking: route.thinking ?? "off", session: route.session ?? false, capabilityFloor: route.capabilityFloor ?? "", promoted: route.promoted, promotedFrom: route.promotedFrom, promotionReason: null, selectionSource: "exact-model" })) };
	const state = store.initRun(story, "research", "Investigate", policy as never);
	return { runId: state.runId, operationId: store.next(state.runId).operations[0]!.id };
}

/** Registers a headless worker bound to the real cancel script the driver created, exactly as dispatch does. */
function registerFor(store: GraphStore, dir: string, runId: string, operationId: string, cancelScript: string, attemptKey: string, runDirectory?: string): string {
	const operation = store.getOperation(operationId);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: "thinker", modelAttempt: operation.model_attempt, transientAttempt: operation.transient_attempts, selectedModel: MODEL, agent: "codex" });
	const attemptDir = join(dir, "provenance");
	mkdirSync(attemptDir, { recursive: true });
	const agentId = store.registerAgent({ runId, runDirectory, name: "dg-liveview-thinker", node: operation.node, role: "thinker", transport: "headless", selectedModel: MODEL, modelAttempt: operation.model_attempt, acpAgent: "codex", acpxRecordId: identity.sessionName, acpxSessionId: identity.sessionName, acpxState: "alive", acpxAttemptKey: identity.attemptKey, agentFsSessionId: identity.agentFsSession, agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: cancelScript, currentTask: operation.task });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest, agentId });
	return identity.attemptKey;
}

describe("headless live view", () => {
	test('broker milestones survive reconnect and agree across watch, status, detail and viewer', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'live-progress-')); dirs.push(dir);
		const store = new GraphStore({ dbPath: join(dir, 'graph.db') });
		try {
			const run = newRun(store, 'progress');
			const runDir = join(dir, 'runs', 'delegate-graph-herdr-progress');
			const name = 'dg-liveview-thinker';
			const folder = join(runDir, 'acpx', name);
			mkdirSync(folder, { recursive: true });
			const attemptKey = registerFor(store, dir, run.runId, run.operationId, join(folder, 'cancel-acpx.sh'), 'progress', runDir);
			const data = { attempt: createHash('sha256').update(attemptKey).digest('hex'), sequence: 4, phase: 'provider', at: 10000, calls: 2, snapshot: 'indexed', reads: 8, repeats: 1, correction: true, reason: 'syntax' };
			const publish = (changes: object) => writeFileSync(join(folder, 'vm-progress.json'), JSON.stringify({ ...data, ...changes }), { mode: 0o600 });
			const view = () => readProgress(runDir, name, attemptKey);
			assert.equal(renderProgress(view()), 'no progress reported');
			publish({});
			assert.match(renderProgress(view(), 11000), /last progress 1s ago/);
			assert.match(renderProgress(view(), 16000), /last progress 6s ago/);
			assert.match(renderProgress(view()), /stream activity unknown/);
			const activity = join(folder, 'vm-activity.json');
			const sample = (lastEventAt: number | null, extra = {}) => writeFileSync(activity,
				JSON.stringify({ attempt: data.attempt, call: 2, lastEventAt, ...extra }), { mode: 0o600 });
			sample(null);
			assert.match(renderProgress(view()), /no stream event yet/);
			for (const extra of [{ call: 1 }, { attempt: 'other' }, { lastEventAt: 9999 }, { lastEventAt: Date.now() + 60000 }, { text: 'CANARY\x1b' }]) {
				sample(11000, extra);
				assert.match(renderProgress(view()), /stream activity unknown/);
			}
			sample(12000);
			assert.match(renderProgress(view(), 16000), /last stream event 4s ago.*last progress 6s ago/);
			sample(13000);
			assert.match(renderProgress(view(), 16000), /last stream event 3s ago.*last progress 6s ago/);
			assert.equal(view()?.sequence, 4);
			sample(12000);
			assert.equal(view()?.lastEventAt, 13000);
			const liveDetail = attemptDetail(store, { ...run, number: 1, attemptKey });
			for (const text of [watchRun(store, run.runId).agents[0].lastActivity, liveDetail.liveOutputNote, renderStatus(store, run.runId)]) {
				assert.match(text ?? '', /call 2.*last stream event/);
			}
			chmodSync(activity, 0o644);
			assert.match(renderProgress(view()), /stream activity unknown/);
			rmSync(activity);
			const other = join(folder, 'other');
			writeFileSync(other, JSON.stringify({ attempt: data.attempt, call: 2, lastEventAt: 15000 }), { mode: 0o600 });
			symlinkSync(other, activity);
			assert.match(renderProgress(view()), /stream activity unknown/);
			rmSync(activity);
			for (const invalid of ['{', ' '.repeat(1025)]) {
				writeFileSync(activity, invalid, { mode: 0o600 });
				assert.match(renderProgress(view()), /stream activity unknown/);
			}
			sample(15000);
			for (const stale of [{ sequence: 1 }, { sequence: 4 }, { sequence: 5, attempt: 'other' }, { sequence: 5, reason: 'secret' }]) {
				publish({ phase: 'finished', ...stale });
				assert.equal(view()?.phase, 'provider');
			}
			publish({ sequence: 5, phase: 'returned', at: 16000 });
			assert.doesNotMatch(renderProgress(view()), /stream/);
			publish({ sequence: 6, phase: 'check', at: 18000 });
			assert.equal(view()?.lastEventAt, undefined);
			const row = watchRun(store, run.runId).agents[0];
			assert.equal(row.vmProgress?.at, 18000);
			const show = () => attemptDetail(store, { ...run, number: 1, attemptKey }).liveOutput.join('\n');
			const draft = (sequence: number, text: string, call = 2) => writeFileSync(join(folder, 'vm-draft.json'), JSON.stringify({ attempt: data.attempt, sequence, call, entries: text ? [{ kind: 'text', text: text + '\n' }] : [], truncated: false }), { mode: 0o600 });
			draft(1, 'old', 1);
			assert.match(show(), /No activity yet/);
			draft(2, 'First line 🌊');
			assert.match(show(), /First line 🌊/);
			draft(1, 'obsolete');
			assert.doesNotMatch(show(), /obsolete/);
			draft(2, 'First line 🌊');
			assert.doesNotMatch(JSON.stringify(row), /First line/);
			const detail = attemptDetail(store, { ...run, number: 1, attemptKey });
			for (const text of [row.lastActivity, detail.liveOutputNote, renderStatus(store, run.runId), renderProgress(view())]) {
				assert.match(text ?? '', /running check .*8\/8 reads used, 1 repeated .*correction: used .*rejection: syntax/);
			}
			// Fresh viewer process: no access to the supervisor's in-memory cache.
			const viewer = spawn(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, '../scripts/worker-view.ts')], {
				env: { WAVE_VIEW_DB: join(dir, 'graph.db'), WAVE_VIEW_KEY: attemptKey }, timeout: 5000,
			});
			try {
				const first = await new Promise<string>((resolve, reject) => {
					viewer.stdout.once('data', chunk => resolve(String(chunk)));
					viewer.once('error', reject);
					viewer.once('exit', () => reject(new Error('viewer exited without a frame')));
				});
				assert.match(first, /running check .*8\/8 reads used, 1 repeated/);
				assert.match(first, /Live transcript .*call 2[\s\S]*First line 🌊/);
				assert.doesNotMatch(first, /Second line/);
				const second = new Promise<string>((resolve, reject) => {
					viewer.stdout.once('data', chunk => resolve(String(chunk)));
					viewer.once('exit', () => reject(new Error('viewer exited before second frame')));
				});
				draft(3, 'First line 🌊\nSecond line');
				assert.match(show(), /First line 🌊[\s\S]*Second line/);
				assert.match(await second, /Live transcript .*call 2[\s\S]*First line 🌊[\s\S]*Second line/);
				publish({ sequence: 7, phase: 'provider', calls: 3, at: 19000 });
				assert.match(renderProgress(view()), /call 3.*stream activity unknown/);
				sample(20000, { call: 3 });
				assert.match(renderProgress(view(), 21000), /call 3.*last stream event 1s ago/);
				const third = await new Promise<string>((resolve, reject) => {
					viewer.stdout.once('data', chunk => resolve(String(chunk)));
					viewer.once('exit', () => reject(new Error('viewer exited before provider activity')));
				});
				assert.match(third, /call 3.*last stream event/);
			} finally { viewer.kill(); }
			store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'failed', error: 'test', exitCode: 1 } });
			publish({ sequence: 8, phase: 'submitted', calls: 3 });
			draft(4, 'late');
			assert.doesNotMatch(show(), /Live transcript|late/);
			assert.doesNotMatch(renderStatus(store, run.runId), /proposal submitted/);
			const retained = watchRun(store, run.runId).agents;
			assert.equal(retained.length, 1);
			assert.equal(retained[0].processState, 'Failed');
			assert.equal(retained[0].vmProgress, undefined);
			assert.doesNotMatch(JSON.stringify(retained), /late|proposal submitted|last stream event/);
		} finally { store.close(); }
	});
	test("a running headless worker's view shows the lines its supervisor publishes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "live-view-")); dirs.push(dir);
		const worker = await startLiveWorker();
		// The registration carries the real paths the launcher recorded, which is how the view finds the stream.
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		try {
			const run = newRun(store, "live-view");
			const attemptKey = registerFor(store, dir, run.runId, run.operationId, worker.cancelScript, worker.attemptKey);
			await refreshLiveView(attemptKey, streamRunDirectory(worker.cancelScript), 12);
			const detail = attemptDetail(store, { number: 1, attemptKey, runId: run.runId, operationId: run.operationId });
			assert.ok(detail.liveOutput.some((line) => line.includes("LIVE VIEW LINE ONE")), `the view must show what the worker published: ${JSON.stringify(detail.liveOutput)}`);
			assert.equal(detail.liveOutputNote, null, "lines are shown, so there is nothing to explain");
			// The stream carries terminal colouring; the view must render text, not escape sequences.
			assert.ok(detail.liveOutput.some((line) => line.includes("COLOURED LIVE LINE")), `the coloured line is shown: ${JSON.stringify(detail.liveOutput)}`);
			assert.equal(detail.liveOutput.some((line) => line.includes("\u001b")), false, "no escape sequence reaches the view");
		} finally { store.close(); }
	});

	test("the run directory is discovered from the registration, not assumed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "live-view-dir-")); dirs.push(dir);
		const worker = await startLiveWorker();
		// The real layout: <run>/acpx/<agent>/cancel-acpx.sh, with the descriptor three levels up.
		assert.equal(dirname(dirname(dirname(worker.cancelScript))), worker.runDir, "the fixture matches the layout the search walks");
		assert.equal(streamRunDirectory(worker.cancelScript), worker.runDir, "the search finds the descriptor's directory");
		assert.equal(streamRunDirectory(join(worker.attemptDir, "cancel-acpx.sh")), worker.runDir, "and from the attempt directory too");
		assert.equal(streamRunDirectory(join(dir, "nowhere", "cancel-acpx.sh")), null, "a script with no descriptor above it has no stream");
		assert.equal(streamRunDirectory(null), null);
	});

	test("reading the stream never blocks the view, and an unreachable endpoint is a note", async () => {
		const dir = mkdtempSync(join(tmpdir(), "live-view-dead-")); dirs.push(dir);
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		try {
			const run = newRun(store, "dead-endpoint");
			// A descriptor pointing at a port nothing listens on: the read must give up, not hang.
			const runDir = join(dir, "run"); mkdirSync(runDir, { recursive: true });
			writeFileSync(join(runDir, "headless-w.stream-endpoint.json"), JSON.stringify({ schemaVersion: 1, backend: "loopback-tcp", host: "127.0.0.1", port: 9 }) + "\n", { mode: 0o600 });
			writeFileSync(join(runDir, "headless-w.stream-token"), "token\n", { mode: 0o600 });
			const attemptKey = registerFor(store, dir, run.runId, run.operationId, join(dir, "provenance", "cancel-acpx.sh"), "key-dead");

			// Before any read, the view renders immediately with a pending note: never a stall, never a blank.
			const started = Date.now();
			const pending = attemptDetail(store, { number: 1, attemptKey, runId: run.runId, operationId: run.operationId });
			assert.ok(Date.now() - started < 250, "rendering must not wait for a read");
			assert.equal(pending.liveOutput.length, 0);
			assert.equal(pending.liveOutputNote, LIVE_VIEW_PENDING);

			const readStarted = Date.now();
			await refreshLiveView(attemptKey, runDir, 12);
			assert.ok(Date.now() - readStarted < 5_000, "an unreachable endpoint gives up inside the budget");
			assert.equal(liveViewFor(attemptKey)?.note, LIVE_VIEW_UNAVAILABLE);
		} finally { store.close(); }
	});

	test("a run directory with no descriptor is a note, and a capture file beside it is never shown", async () => {
		const dir = mkdtempSync(join(tmpdir(), "live-view-none-")); dirs.push(dir);
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		try {
			const run = newRun(store, "no-stream");
			const runDir = join(dir, "run", "acpx", "agent"); mkdirSync(join(runDir, "runtime-output"), { recursive: true });
			// A capture file full of renderable events sitting exactly where the old display path read it.
			writeFileSync(join(runDir, "runtime-output", "worker.stdout.ndjson"), JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FILE ONLY: never displayed" } } } }) + "\n", { mode: 0o600 });
			const attemptKey = registerFor(store, dir, run.runId, run.operationId, join(runDir, "cancel-acpx.sh"), "key-none");
			await refreshLiveView(attemptKey, streamRunDirectory(join(runDir, "cancel-acpx.sh")), 12);
			const detail = attemptDetail(store, { number: 1, attemptKey, runId: run.runId, operationId: run.operationId });
			assert.equal(detail.liveOutputNote, LIVE_VIEW_UNAVAILABLE);
			assert.equal(JSON.stringify(detail).includes("FILE ONLY"), false, "the capture file is never a display source");
		} finally { store.close(); }
	});

	test('the transcript renders every frame kind and labels truncation', () => {
		const dir = mkdtempSync(join(tmpdir(), 'live-transcript-')); dirs.push(dir);
		const name = 'dg-transcript';
		const folder = join(dir, 'acpx', name); mkdirSync(folder, { recursive: true });
		const key = 'transcript-key';
		const attempt = createHash('sha256').update(key).digest('hex');
		writeFileSync(join(folder, 'vm-progress.json'), JSON.stringify({ attempt, sequence: 1, phase: 'provider', at: 1, calls: 2, snapshot: 'indexed', reads: 0, repeats: 0, correction: false, reason: null }), { mode: 0o600 });
		const progress = readProgress(dir, name, key);
		const write = (entries: object[], truncated = false, sequence = 1) => writeFileSync(join(folder, 'vm-draft.json'), JSON.stringify({ attempt, sequence, call: 2, entries, truncated }), { mode: 0o600 });
		const show = () => draftLines(dir, name, key, progress, 80).join('\n');
		write([
			{ kind: 'request', text: '{"task":"build"}' },
			{ kind: 'reasoning', text: 'thinking\n' },
			{ kind: 'tool', text: '{"name":"run_check","arguments":{"check":"print(1)"}}' },
			{ kind: 'text', text: 'safe\n' },
			{ kind: 'proposal', text: '{"answer":"ok","program":""}' },
		]);
		const out = show();
		assert.match(out, /Live transcript · untrusted · call 2/);
		assert.match(out, /→ request[\s\S]*\{"task":"build"\}/);
		assert.match(out, /· reasoning[\s\S]*thinking/);
		assert.match(out, /→ tool call[\s\S]*run_check[\s\S]*print\(1\)/);
		assert.match(out, /· text[\s\S]*safe/);
		assert.match(out, /← proposal[\s\S]*"answer":"ok"/);
		write([], false, 2);
		assert.match(show(), /No activity yet/);
		write([{ kind: 'text', text: 'x\n' }], true, 3);
		assert.match(show(), /truncated/);
	});
});