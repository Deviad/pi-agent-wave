import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { GraphStore } from "../store.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { renderStatus } from "../commands.ts";
import { progressNotificationSink, renderFollow, watchRun } from "../index.ts";
import { visibleWidth } from '@earendil-works/pi-tui';
import { attemptDetail, listRows, renderAgentList, resetAgentListForTests, restoreAgentList } from "../agent-list.ts";
import { projectWorkerProgress, progressFactsFor } from "../lib/worker-progress-projection.ts";
import { boundaryName, captureProgress, readProgress } from "../lib/vm-progress.ts";
import {
	progressAlertsEnabled, sweepAutoCollection, type SweepDependencies,
} from "../lib/auto-collect.ts";
import { EpisodeLedger, type EpisodeNotice, type NotificationSink } from "../lib/progress-episodes.ts";
import { classify, initialAnomalyState, type AnomalyObservation, type AnomalyState, type Diagnostic } from "../lib/progress-anomaly.ts";

// US-007 wiring (tasks/prd-vm-progress-reliability.md, Phase C, M13–M16): one captured instant is
// projected identically by every display surface, and only the trusted headless owner claims episodes
// and notifies. These tests drive the real store, the real sweep and the real separate-process viewer.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); resetAgentListForTests(); });

const MODEL = "openai-codex/gpt-5.6-sol";
const REGISTERED_AT = "2026-08-17T12:00:00.000Z";
const NOW = Date.parse(REGISTERED_AT) + 10 * 60_000;
const SESSION = "supervisor-session-progress";
const NAME = "dg-thinker";

interface Fixture {
	readonly root: string;
	readonly store: GraphStore;
	readonly runId: string;
	readonly operationId: string;
	readonly attemptKey: string;
	readonly attemptDir: string;
	readonly runDir: string;
	readonly clock: { now: number };
}

/** One registered, running headless thinker with a private run directory the projection can read. */
function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "progress-wiring-")); dirs.push(root);
	const dbPath = join(root, "graph.db");
	const clock = { now: Date.parse(REGISTERED_AT) };
	const store = new GraphStore({ dbPath, now: () => new Date(clock.now) });
	const run = store.initRun("progress-wiring", "build", "Plan the change", {
		input: { kind: "model", model: MODEL, reason: "test" },
		routes: [{ role: "thinker", tier: "exact", chain: [MODEL], thinking: "off", session: true, capabilityFloor: "planning", selectionSource: "model", promoted: false, promotionReason: null }],
	}, undefined, { supervisorSessionId: SESSION });
	const operation = store.next(run.runId).operations[0];
	const runDir = join(root, "runs", "delegate-graph-herdr-progress");
	const attemptDir = join(runDir, "acpx", NAME);
	mkdirSync(attemptDir, { recursive: true });
	const cancelScript = join(attemptDir, "cancel-acpx.sh");
	writeFileSync(cancelScript, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	const identity = createHeadlessAcpxAttemptIdentity({ runId: run.runId, operationId: operation.id, role: "thinker", modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: "codex" });
	const agentId = store.registerAgent({
		runId: run.runId, runDirectory: runDir, name: NAME, node: operation.node, role: "thinker", transport: "headless",
		selectedModel: MODEL, modelAttempt: 0, currentTask: operation.task,
		acpAgent: identity.agent, acpxRecordId: "record", acpxSessionId: "session", acpxState: "alive", acpxAttemptKey: identity.attemptKey,
		agentFsSessionId: "session", agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: cancelScript,
	});
	store.beginRuntimeAttempt({ identity, sessionId: "session", requestId: null, policyDigest: store.policy(run.runId).digest, agentId });
	clock.now = NOW;
	return { root, store, runId: run.runId, operationId: operation.id, attemptKey: identity.attemptKey, attemptDir, runDir, clock };
}

const digestOf = (attemptKey: string) => createHash("sha256").update(attemptKey).digest("hex");

function publishProgress(f: Fixture, changes: Record<string, unknown> = {}): void {
	const data = { attempt: digestOf(f.attemptKey), sequence: 4, phase: "provider", at: NOW - 5000, calls: 2, snapshot: "indexed", reads: 8, repeats: 1, correction: true, reason: "syntax", ...changes };
	writeFileSync(join(f.attemptDir, "vm-progress.json"), JSON.stringify(data), { mode: 0o600 });
}

function publishActivity(f: Fixture, lastEventAt: number | null, call = 2): void {
	writeFileSync(join(f.attemptDir, "vm-activity.json"), JSON.stringify({ attempt: digestOf(f.attemptKey), call, lastEventAt }), { mode: 0o600 });
}

function publishWork(f: Fixture, sequence: number, changes: Record<string, unknown> = {}): void {
	const work = {
		version: 1, attempt: digestOf(f.attemptKey), sequence, inspection: "v2",
		lastWork: { at: NOW - 3000, kind: "content_changed" }, active: null,
		tools: { workspaceEdit: { started: 2, ok: 2, blocked: 0, failed: 0, replayed: 0 } },
		remaining: { readBytes: null, repositoryBytes: null, checks: 3, milliseconds: null, providerCalls: 5, outputTokens: null },
		repeat: { kind: "none", consecutive: 0, since: null }, adaptive: null, ...changes,
	};
	writeFileSync(join(f.attemptDir, "vm-work.json"), JSON.stringify(work), { mode: 0o600 });
}

function fakeSink(): { notices: EpisodeNotice[]; sink: NotificationSink } {
	const notices: EpisodeNotice[] = [];
	return { notices, sink: { deliver(notice) { notices.push(notice); return 'accepted'; } } };
}

function withClock<T>(now: number, fn: () => T): T {
	const original = Date.now;
	Date.now = () => now;
	try { return fn(); } finally { Date.now = original; }
}

/** Sweep dependencies with a live (uncollected) worker and the owner's progress ports. */
function ownerDeps(f: Fixture, sink: NotificationSink, states: Map<string, AnomalyState>, overrides: Partial<SweepDependencies> = {}): SweepDependencies {
	return {
		store: f.store,
		runIds: () => f.store.runsForSupervisor(SESSION),
		collect: async () => ({ settled: false }),
		brief: () => ({ node: "thinker_plan", decide: { op: "decide", runId: f.runId, operationId: f.operationId, decision: "accepted | rejected", payload: { slices: [] } }, note: "" }),
		deliver: (_message, confirm) => { confirm(); return "started"; },
		processes: () => [`node ${f.attemptDir}/acpx-run`],
		now: () => f.clock.now,
		progress: { owner: SESSION, sink, states },
		...overrides,
	};
}

/** A validated observation for driving the classifier/ledger directly in the dedup tests. */
function observation(partial: Partial<AnomalyObservation> & { launchedAt: number }): AnomalyObservation {
	return {
		binding: "binding", lifecycle: "active", outcome: "unknown", independentReview: false,
		sample: null, invalidRead: false, detail: "absent", work: null,
		stream: { availability: "unsupported", lastEventAt: null }, completedCalls: null, ...partial,
	};
}

function confirmedTelemetry(binding: string, now: number): Diagnostic {
	const obs = observation({ binding, launchedAt: now - 120_000 });
	const first = classify(obs, initialAnomalyState, now);
	return classify(obs, first.state, now);
}

async function tabFrame(f: Fixture): Promise<string> {
	const clock = `data:text/javascript,Date.now=()=>${f.clock.now}`;
	const viewer = spawn(process.execPath, ['--experimental-strip-types', '--import', clock, fileURLToPath(new URL('../scripts/worker-view.ts', import.meta.url))], {
		env: { WAVE_VIEW_DB: f.store.dbPath, WAVE_VIEW_KEY: f.attemptKey, PI_CODING_AGENT_DIR: f.root }, timeout: 10000,
	});
	const closed = once(viewer, 'close');
	try {
		viewer.stdout.setEncoding('utf8');
		for await (const frame of viewer.stdout) return String(frame);
		throw new Error('no worker frame');
	} finally { viewer.kill(); await closed; }
}

for (const refresh of ['missing', 'malformed', 'silent', 'adaptive']) {
	test(`US-001 owner and fresh worker tab at 122s: ${refresh}`, async () => {
		const f = fixture();
		const states = new Map<string, AnomalyState>();
		const deps = ownerDeps(f, progressNotificationSink(undefined, {}), states);
		publishProgress(f, { at: NOW, callStartedAt: NOW });
		publishActivity(f, NOW);
		await sweepAutoCollection(deps);
		assert.equal(states.get(f.attemptKey)?.candidate, null);
		assert.match(await tabFrame(f), /call 2/);
		const path = join(f.attemptDir, 'vm-progress.json');
		if (refresh === 'missing') rmSync(path);
		if (refresh === 'malformed') writeFileSync(path, '{');
		if (refresh === 'adaptive') publishProgress(f, { sequence: 5, at: NOW + 100000, callStartedAt: NOW });
		f.clock.now += 122000;
		await sweepAutoCollection(deps);
		const frame = await tabFrame(f);
		const quiet = refresh === 'silent' || refresh === 'adaptive';
		console.log(refresh, f.clock.now, states.get(f.attemptKey)?.candidate?.kind, frame.split('\n').filter(line => /telemetry|provider quiet|call 2/.test(line)));
		assert.equal(states.get(f.attemptKey)?.candidate?.kind, quiet ? 'provider_quiet' : 'telemetry_unavailable');
		assert.match(frame, quiet ? /provider quiet/ : /telemetry unavailable/);
		if (!quiet) assert.doesNotMatch(frame, /provider quiet|overdue tool|active without new work/);
	});
}

for (const phase of ['finished', 'failed']) test(`US-001: display-first ${phase} is fenced but never reused as live data`, async () => {
	const f = fixture();
	const read = () => captureProgress(f.runDir, NAME, f.attemptKey, NOW, false, SESSION);
	publishProgress(f, { phase });
	assert.equal(read().kind, 'terminal');
	await sweepAutoCollection(ownerDeps(f, fakeSink().sink, new Map()));
	const boundary = JSON.parse(readFileSync(join(f.attemptDir, boundaryName), 'utf8'));
	assert.equal(boundary.base.phase, phase);
	rmSync(join(f.attemptDir, 'vm-progress.json'));
	const frozen = read();
	assert.equal(frozen.kind, 'terminal');
	assert.equal(frozen.sample, undefined);
	assert.match(await tabFrame(f), /awaiting capture/);
	publishProgress(f, { sequence: 5 });
	assert.doesNotMatch(await tabFrame(f), /awaiting provider|provider quiet/);
	assert.equal(readProgress(f.runDir, NAME, f.attemptKey)?.phase, phase, 'legacy sticky terminal');
});

test('US-005: an unverifiable boundary interrupts confirmation without implying recovery', async () => {
	const f = fixture();
	const { sink, notices } = fakeSink();
	const states = new Map<string, AnomalyState>();
	const deps = ownerDeps(f, sink, states);
	publishProgress(f, { at: NOW - 122000, callStartedAt: NOW - 122000 });
	publishActivity(f, null);
	await sweepAutoCollection(deps);
	const file = join(f.attemptDir, boundaryName);
	const clean = readFileSync(file);
	writeFileSync(file, '{');
	await sweepAutoCollection(deps);
	writeFileSync(file, clean);
	await sweepAutoCollection(deps);
	assert.equal(notices.length, 0);
	await sweepAutoCollection(deps);
	assert.deepEqual(notices.map(n => n.kind), ['opened']);
});

for (const regression of ['sequence', 'same-generation', 'stream']) {
	test(`US-001 fresh tab respects the owner's high water mark: ${regression}`, async () => {
		const f = fixture();
		const states = new Map<string, AnomalyState>();
		const deps = ownerDeps(f, progressNotificationSink(undefined, {}), states);
		const provider = { at: NOW - 140000, callStartedAt: NOW - 140000 };
		publishProgress(f, provider);
		publishActivity(f, NOW);
		await sweepAutoCollection(deps);
		if (regression !== 'stream') publishProgress(f, { ...provider, sequence: regression === 'sequence' ? 3 : 4, reads: 4 });
		publishActivity(f, NOW - 139000);
		await sweepAutoCollection(deps);
		const frame = await tabFrame(f);
		assert.doesNotMatch(frame, /provider quiet/);
		assert.match(frame, regression === 'stream' ? /stream activity unknown/ : /telemetry unavailable/);
		assert.notEqual(states.get(f.attemptKey)?.candidate?.kind, 'provider_quiet');
	});
}

const golden = JSON.parse(readFileSync(new URL('./support/progress-golden/remediation.json', import.meta.url), 'utf8'));

function publishGolden(f: Fixture, changes: Record<string, unknown> = {}) {
	publishWork(f, 88, { ...golden, attempt: digestOf(f.attemptKey), ...changes });
}

function project(f: Fixture, previous?: AnomalyState) {
	return projectWorkerProgress(progressFactsFor(f.store.agents(f.runId)[0], f.store.runtimeAttempt(f.attemptKey), false, { previous, supervisorSessionId: SESSION }), f.clock.now);
}

test('US-007: missing directory, startup and historical samples are labelled, not live', () => {
	const f = fixture();
	const facts = progressFactsFor(f.store.agents(f.runId)[0], f.store.runtimeAttempt(f.attemptKey), false);
	const missing = projectWorkerProgress({ ...facts, directory: null }, NOW);
	assert.match(missing.summary, /unavailable/);
	assert.equal(missing.progress, undefined);
	assert.match(projectWorkerProgress(facts, facts.launchedAt).detail, /not_yet_reported/);
	publishProgress(f);
	project(f);
	publishProgress(f, { sequence: 3 });
	const stale = project(f);
	assert.equal(stale.validity, 'stale');
	assert.match(stale.detail, /last known 5s ago/);
	assert.equal(stale.progress, undefined);
	assert.equal(stale.work, undefined);
});

test('US-007: unbound or exited workers never supply a live call or an awaiting-capture hint', () => {
	const f = fixture();
	publishProgress(f, { phase: 'provider', callStartedAt: NOW - 5000 });
	const agent = f.store.agents(f.runId)[0];
	const attempt = f.store.runtimeAttempt(f.attemptKey);
	for (const facts of [progressFactsFor(undefined, attempt, false), progressFactsFor(agent, undefined, false),
		progressFactsFor(agent, { ...attempt, processState: 'exited' }, false)]) {
		const view = projectWorkerProgress(facts, NOW);
		assert.equal(view.validity, 'terminal');
		assert.equal(view.compact, 'terminal');
		assert.equal(view.progress, undefined);
		assert.doesNotMatch(view.detail, /awaiting capture|provider quiet|call 2/);
	}
});

test('US-002: unmetered legacy budgets stay unknown and a known active deadline is displayed', () => {
	const f = fixture();
	publishProgress(f, { phase: 'check' });
	const deadlineAt = NOW + 1000;
	publishWork(f, 4, { inspection: 'legacy', lastWork: null, active: { kind: 'runCheck', startedAt: NOW, deadlineAt },
		tools: { runCheck: { started: 1, ok: 0, failed: 0, blocked: 0, replayed: 0 } },
		remaining: { readBytes: null, repositoryBytes: null, checks: null, milliseconds: null, providerCalls: null, outputTokens: null } });
	const view = project(f);
	assert.equal(view.diagnostic.kind, 'normal');
	assert.match(view.summary, /8\/8 reads used/);
	assert.match(view.detail, /checks left unknown/);
	assert.match(view.detail, /calls left unknown/);
	assert.ok(view.detail.includes(`deadline ${deadlineAt}`));
	assert.doesNotMatch(view.summary, /checks left 0|calls left 0/);
});

test('US-002: unavailable tools retain previous counts and active commands preserve unknown deadlines', () => {
	const f = fixture();
	publishProgress(f, { sequence: 88, calls: 3 });
	const tools = { ...golden.tools, runCheck: { ...golden.tools.runCheck, started: 3 } };
	publishGolden(f, { tools, offered: [], adaptive: null, active: { kind: 'runCheck', startedAt: NOW, deadlineAt: null },
		remaining: { ...golden.remaining, outputTokens: null } });
	const view = project(f);
	assert.match(view.detail, /now unavailable/);
	assert.match(view.detail, /executing runCheck, deadline unknown/);
	assert.match(view.detail, /token balance unavailable/);
	assert.match(view.detail, /adaptive off/);
	assert.equal(view.diagnostic.kind, 'normal');
});

test('H-02 H-08 M-05: version 2 metering, command exits and acknowledged checkpoint across views', async () => {
	const f = fixture();
	publishProgress(f, { sequence: 88, calls: 3, at: NOW, callStartedAt: NOW });
	publishGolden(f);
	const view = project(f);
	assert.equal(view.work?.version, 2);
	const texts = withClock(NOW, () => {
		restoreAgentList(f.store, [f.runId]);
		const watch = watchRun(f.store, f.runId).agents[0];
		assert.deepEqual(watch.work, view.work);
		assert.equal(watch.diagnostic?.kind, view.diagnostic.kind);
		assert.equal(watch.capturedAt, NOW);
		return [renderStatus(f.store, f.runId), watch.lastActivity, listRows(f.store)[0].activity,
			attemptDetail(f.store, { number: 1, runId: f.runId, operationId: f.operationId, attemptKey: f.attemptKey }).liveOutputNote];
	});
	for (const text of [...texts, await tabFrame(f)]) {
		const line = text?.replace(/\s+/g, ' ') ?? '';
		for (const fact of ['42000 input bytes', '82000 repository bytes', 'checks left 2', '91000 ms', 'calls left 4', '91 tokens',
			'thresholds 60/75/90/100%', 'warning → checkpoint requested', 'delivered checkpoint requested', 'verified 1', 'checkpoint verified']) assert.ok(line.includes(fact), `${fact}: ${line}`);
		assert.doesNotMatch(line, /tokens unknown|\/8 reads/);
	}
	assert.match(view.detail, /runCheck exits zero 1, nonzero 1, unknown 0/);
	assert.match(view.detail, /workspaceRun unavailable/);
	assert.match(view.detail, /2 completed calls/);
	assert.doesNotMatch(view.detail, /passed|success/);
});

test('H-05 completion baseline survives coalescing, owner restart and a fresh worker process', async () => {
	const f = fixture();
	const states = new Map<string, AnomalyState>();
	const deps = ownerDeps(f, progressNotificationSink(undefined, {}), states);
	for (const completedCalls of [2, 3]) {
		const calls = completedCalls + 1;
		const sequence = 88 + completedCalls;
		publishProgress(f, { sequence, calls, at: NOW, callStartedAt: NOW });
		publishActivity(f, NOW, calls);
		publishGolden(f, { sequence, completedCalls, completedCallsAtLastWork: 0, lastWork: { at: NOW - 190000, kind: 'new_input_range' }, adaptive: null });
		await sweepAutoCollection(deps);
		const expected = completedCalls === 3 ? 'active_without_work' : 'normal';
		assert.equal(states.get(f.attemptKey)?.candidate?.kind ?? 'normal', expected);
		assert.equal(project(f).diagnostic.kind, expected);
		assert.equal((await tabFrame(f)).includes('active without new work'), completedCalls === 3);
	}
});

test('US-005 reopening a supervisor cannot recover and replay active_without_work on the same baseline', async () => {
	const f = fixture();
	const { sink, notices } = fakeSink();
	publishProgress(f, { sequence: 88, calls: 4, at: NOW, callStartedAt: NOW });
	publishActivity(f, NOW, 4);
	publishGolden(f, { completedCalls: 3, completedCallsAtLastWork: 0, lastWork: { at: NOW - 190000, kind: 'new_input_range' }, adaptive: null });
	for (const states of [new Map<string, AnomalyState>(), new Map<string, AnomalyState>()]) {
		for (let n = 0; n < 3; n++) await sweepAutoCollection(ownerDeps(f, sink, states));
	}
	assert.deepEqual(notices.map(n => n.kind), ['opened']);
});

test('M-01 M-02 missing base and 40-cell rendered list and watch retain the dominant diagnosis', async () => {
	const f = fixture();
	withClock(NOW, () => {
		restoreAgentList(f.store, [f.runId]);
		const missing = watchRun(f.store, f.runId);
		assert.equal(missing.agents[0].diagnostic?.kind, 'telemetry_unavailable');
		assert.equal(missing.agents[0].validity, 'unavailable');
		for (const text of [missing.agents[0].lastActivity, listRows(f.store)[0].activity, renderStatus(f.store, f.runId),
			attemptDetail(f.store, {number: 1, runId: f.runId, operationId: f.operationId, attemptKey: f.attemptKey}).liveOutputNote]) assert.match(text ?? '', /telemetry unavailable/);
		publishProgress(f, { at: NOW - 122000, callStartedAt: NOW - 122000 });
		publishActivity(f, null);
		const lines = [renderAgentList(listRows(f.store), '', null, false, null, false, 40)[1], renderFollow(watchRun(f.store, f.runId), '', null, 0, false, 40)[1]];
		for (const line of lines) {
			console.log('terminal', NOW, visibleWidth(line), line);
			assert.ok(visibleWidth(line) <= 40);
			assert.match(line, /provider quiet.*call 2/);
		}
	});
});

test('M-04 bad detail cannot displace the base or claim overdue', () => {
	const f = fixture();
	publishProgress(f, { sequence: 88, calls: 3 });
	const active = { kind: 'runCheck', startedAt: NOW - 3000, deadlineAt: NOW - 1000 };
	const tools = { ...golden.tools, runCheck: { ...golden.tools.runCheck, started: 3 } };
	for (const changes of [{ active }, { active, tools: { ...tools, readInput: { ...tools.readInput, started: 2 } } },
		{ tools, active: { ...active, kind: 'readInput' } }, { tools, active: { ...active, deadlineAt: NOW - 4000 } },
		{ tools, active, completedCalls: 9 }, { active, tools, sequence: 99 }, { active, tools, attempt: 'a'.repeat(64) }, { active, tools, version: 27 }]) {
		publishGolden(f, changes);
		const view = project(f);
		assert.equal(view.progress?.sequence, 88);
		assert.equal(view.work, undefined);
		assert.match(view.detail, /work unavailable/);
		assert.notEqual(view.diagnostic.kind, 'overdue_tool');
	}
	publishGolden(f, { active, tools });
	assert.equal(project(f).diagnostic.kind, 'overdue_tool');
});

test('H-03 time alone never converts a two-second repeat streak into an alarm', () => {
	const f = fixture();
	const since = NOW - 100000;
	for (const duration of [2000, 60000]) {
		const sequence = 88 + duration;
		publishProgress(f, { sequence, calls: 3, at: NOW, callStartedAt: NOW });
		publishActivity(f, NOW, 3);
		publishGolden(f, { sequence, tools: { ...golden.tools, readInput: { ...golden.tools.readInput, ok: 4, started: 4 } }, repeat: {kind: 'same_read', consecutive: 3, since, lastCompletedAt: since + duration} });
		const initial = project(f);
		assert.equal(initial.diagnostic.kind, duration === 2000 ? 'normal' : 'repeated_action');
		assert.equal(project(f, initial.diagnostic.state).diagnostic.notify, duration === 60000);
	}
});

describe("US-007 M13 — one captured instant agrees across surfaces", () => {
	test("status, watch, list and detail format the same projection at one instant", () => {
		const f = fixture();
		publishProgress(f); publishActivity(f, NOW - 2000); publishWork(f, 4);
		withClock(NOW, () => {
			const agent = f.store.agents(f.runId).find(a => a.acpx_attempt_key === f.attemptKey);
			const attempt = f.store.runtimeAttempt(f.attemptKey);
			const view = projectWorkerProgress(progressFactsFor(agent, attempt, false), NOW);
			assert.ok(view.progress, "the base sample is read");
			assert.ok(view.work, "the same-generation work detail joins");
			assert.match(view.summary, /call 2/);
			assert.match(view.summary, /work 3s ago/);
			assert.equal(watchRun(f.store, f.runId).agents[0].lastActivity, view.summary);
			assert.ok(renderStatus(f.store, f.runId).includes(view.summary), "status formats the projection summary");
			restoreAgentList(f.store, [f.runId]);
			const list = renderAgentList(listRows(f.store), "", null, false, null, false, 1024).join("\n");
			assert.ok(list.includes(view.summary), "the agent list formats the projection summary");
			const detail = attemptDetail(f.store, { number: 1, runId: f.runId, operationId: f.operationId, attemptKey: f.attemptKey });
			assert.equal(detail.liveOutputNote, view.detail, "the detail view formats the projection detail");
		});
	});

	test("the dominant warning label is shown on a fresh draw without a confirmed episode", () => {
		const f = fixture();
		// A future milestone cannot be placed on the current time window.
		publishProgress(f, { at: NOW + 1000 });
		withClock(NOW, () => {
			const agent = f.store.agents(f.runId).find(a => a.acpx_attempt_key === f.attemptKey);
			const attempt = f.store.runtimeAttempt(f.attemptKey);
			const view = projectWorkerProgress(progressFactsFor(agent, attempt, false), NOW);
			assert.equal(view.diagnostic.kind, "telemetry_unavailable");
			assert.equal(view.diagnostic.notify, false, "a single fresh observation is not yet confirmed");
			assert.match(view.summary, /telemetry unavailable/);
			assert.ok(renderStatus(f.store, f.runId).includes("telemetry unavailable"));
			assert.match(watchRun(f.store, f.runId).agents[0].lastActivity ?? "", /telemetry unavailable/);
		});
	});

	test("Herdr workers keep pane rendering: the projection gates headless-only", () => {
		const f = fixture();
		publishProgress(f);
		const agent = f.store.agents(f.runId).find(a => a.acpx_attempt_key === f.attemptKey);
		const attempt = f.store.runtimeAttempt(f.attemptKey);
		const facts = progressFactsFor(agent, attempt, false);
		const herdr = projectWorkerProgress({ ...facts, headless: false }, NOW);
		assert.equal(herdr.progress, undefined);
		assert.match(herdr.summary, /^no progress reported/);
	});

	test("the separate-process viewer formats the same projection content", async () => {
		const f = fixture();
		const real = Date.now();
		publishProgress(f, { at: real - 2000 }); publishActivity(f, real - 1000); publishWork(f, 4, { lastWork: { at: real - 1500, kind: "content_changed" } });
		const viewer = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../scripts/worker-view.ts", import.meta.url))], {
			env: { WAVE_VIEW_DB: f.store.dbPath, WAVE_VIEW_KEY: f.attemptKey },
		});
		let text = "";
		viewer.stdout.setEncoding("utf8");
		viewer.stdout.on("data", (chunk: string) => { text += chunk; });
		const deadline = Date.now() + 10_000;
		while (!text.includes("call 2") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
		viewer.kill();
		await once(viewer, "close").catch(() => {});
		assert.match(text, /call 2/, "the viewer shows the provider call number");
		assert.match(text, /workspaceEdit 2\/2/, "the viewer shows the joined work detail");
		assert.match(text, /checks left 3/, "the viewer shows remaining resources");
	});
});

describe("US-007 M14 — independent ages, no stale/fresh mixing", () => {
	test("stream, milestone and work ages remain independent", () => {
		const f = fixture();
		publishProgress(f, { at: NOW - 6000 }); publishActivity(f, NOW - 2000); publishWork(f, 4, { lastWork: { at: NOW - 3000, kind: "content_changed" } });
		withClock(NOW, () => {
			const base = readProgress(f.runDir, NAME, f.attemptKey);
			assert.ok(base);
			assert.equal(base.at, NOW - 6000, "the milestone clock is not advanced by stream activity");
			assert.equal(base.lastEventAt, NOW - 2000);
			const agent = f.store.agents(f.runId).find(a => a.acpx_attempt_key === f.attemptKey);
			const view = projectWorkerProgress(progressFactsFor(agent, f.store.runtimeAttempt(f.attemptKey), false), NOW);
			assert.match(view.summary, /last stream event 2s ago/);
			assert.match(view.summary, /last progress 6s ago/);
			assert.match(view.summary, /work 3s ago/);
		});
	});

	test("a finished milestone frozen in the cache does not mix with later-generation work", () => {
		const f = fixture();
		publishProgress(f, { phase: "finished", sequence: 4, at: NOW - 1000 });
		assert.equal(readProgress(f.runDir, NAME, f.attemptKey)?.phase, "finished");
		// A later provider generation cannot displace the frozen finished cache, and its work cannot join.
		publishProgress(f, { phase: "provider", sequence: 5, at: NOW });
		publishWork(f, 5);
		withClock(NOW, () => {
			const agent = f.store.agents(f.runId).find(a => a.acpx_attempt_key === f.attemptKey);
			const view = projectWorkerProgress(progressFactsFor(agent, f.store.runtimeAttempt(f.attemptKey), false), NOW);
			assert.equal(view.lastKnown?.phase, "finished", "the base stays frozen at finished");
			assert.equal(view.lastKnown?.sequence, 4);
			assert.equal(view.progress, undefined, 'historical terminal is not a live sample');
			assert.equal(view.validity, 'terminal');
			assert.match(view.detail, /awaiting capture/);
			assert.equal(view.work, undefined, "work of a different generation never joins");
			assert.doesNotMatch(view.summary, /work \d+s ago/);
		});
	});

	test("a corrupt optional detail does not hide a valid base sample", () => {
		const f = fixture();
		publishProgress(f); publishActivity(f, NOW - 2000);
		writeFileSync(join(f.attemptDir, "vm-work.json"), "{ not json", { mode: 0o600 });
		withClock(NOW, () => {
			const agent = f.store.agents(f.runId).find(a => a.acpx_attempt_key === f.attemptKey);
			const view = projectWorkerProgress(progressFactsFor(agent, f.store.runtimeAttempt(f.attemptKey), false), NOW);
			assert.ok(view.progress, "the valid base sample survives a bad detail");
			assert.equal(view.work, undefined);
			assert.match(view.summary, /call 2/);
		});
	});
});

describe("US-007 M15 — claims only in the owner, no duplicate notifications", () => {
	test("display surfaces never claim episodes or notify", async () => {
		const f = fixture();
		const { notices, sink } = fakeSink();
		const states = new Map<string, AnomalyState>();
		// Confirm an episode through the owner so a notice is owed, then draw every display surface.
		await sweepAutoCollection(ownerDeps(f, sink, states));
		f.clock.now += 2000;
		await sweepAutoCollection(ownerDeps(f, sink, states));
		assert.equal(notices.length, 1, "the owner delivered one opening");
		const before = notices.length;
		withClock(f.clock.now, () => {
			renderStatus(f.store, f.runId); watchRun(f.store, f.runId);
			restoreAgentList(f.store, [f.runId]); listRows(f.store);
			attemptDetail(f.store, { number: 1, runId: f.runId, operationId: f.operationId, attemptKey: f.attemptKey });
		});
		assert.equal(notices.length, before, "no display surface claims or notifies");
	});

	test("repeated sweeps and a restarted owner do not redeliver the opening", async () => {
		const f = fixture();
		const { notices, sink } = fakeSink();
		const states = new Map<string, AnomalyState>();
		await sweepAutoCollection(ownerDeps(f, sink, states));
		f.clock.now += 2000;
		await sweepAutoCollection(ownerDeps(f, sink, states));
		assert.equal(notices.length, 1);
		// More sweeps of the same episode never redeliver.
		for (let i = 0; i < 3; i++) { f.clock.now += 2000; await sweepAutoCollection(ownerDeps(f, sink, states)); }
		assert.equal(notices.length, 1, "auto-collection does not duplicate the opening");
		// A restart: fresh classifier memory, but the persisted ledger still holds the delivered episode.
		const restarted = new Map<string, AnomalyState>();
		for (let i = 0; i < 2; i++) { f.clock.now += 2000; await sweepAutoCollection(ownerDeps(f, sink, restarted)); }
		assert.equal(notices.length, 1, "a restarted owner does not redeliver");
	});

	test("a second concurrent observer cannot claim the same episode", () => {
		const f = fixture();
		const first = fakeSink(); const second = fakeSink();
		const diagnostic = confirmedTelemetry(f.attemptKey, NOW);
		assert.equal(diagnostic.notify, true);
		const owner = new EpisodeLedger({ folder: f.attemptDir, owner: SESSION, sink: first.sink, now: () => NOW });
		owner.advance(f.attemptKey, diagnostic);
		assert.equal(first.notices.length, 1);
		const other = new EpisodeLedger({ folder: f.attemptDir, owner: SESSION, sink: second.sink, now: () => NOW });
		other.advance(f.attemptKey, diagnostic);
		assert.equal(second.notices.length, 0, "the exclusive claim / delivered record blocks a second observer");
	});

	test("one escalation on a distinct higher-severity cause, then a new episode can notify", () => {
		const f = fixture();
		const { notices, sink } = fakeSink();
		const ledger = new EpisodeLedger({ folder: f.attemptDir, owner: SESSION, sink, now: () => NOW });
		// Open with provider_quiet (severity 2).
		const quietObs = observation({ binding: f.attemptKey, launchedAt: NOW - 300_000, sample: { sequence: 4, at: NOW - 200_000, phase: "provider", calls: 2 }, stream: { availability: "available", lastEventAt: NOW - 200_000 }, completedCalls: 2 });
		let quiet = classify(quietObs, initialAnomalyState, NOW);
		quiet = classify(quietObs, quiet.state, NOW);
		assert.equal(quiet.kind, "provider_quiet"); assert.equal(quiet.notify, true);
		ledger.advance(f.attemptKey, quiet);
		assert.equal(notices.length, 1); assert.equal(notices[0].kind, "opened");
		// A same-severity repeat does not escalate.
		ledger.advance(f.attemptKey, quiet);
		assert.equal(notices.length, 1);
		// Escalate to telemetry_unavailable (severity 5).
		const telemetry = confirmedTelemetry(f.attemptKey, NOW);
		ledger.advance(f.attemptKey, telemetry);
		assert.equal(notices.length, 2); assert.equal(notices[1].kind, "escalation");
		// Only one escalation per episode.
		ledger.advance(f.attemptKey, telemetry);
		assert.equal(notices.length, 2);
		// Clear through observed normal, then a new qualifying episode notifies again.
		const normal = classify(observation({ binding: f.attemptKey, launchedAt: NOW, sample: { sequence: 9, at: NOW, phase: "provider", calls: 3 }, stream: { availability: "available", lastEventAt: NOW } }), initialAnomalyState, NOW);
		ledger.advance(f.attemptKey, normal);
		const again = confirmedTelemetry(f.attemptKey, NOW + 1000);
		ledger.advance(f.attemptKey, again);
		assert.ok(notices.some(n => n.kind === "opened" && n !== notices[0]), "a later distinct episode can notify");
	});
});

describe("US-007 M16 — headless owner with no tab; alert-disable", () => {
	test('US-005: result published inside the handoff before acceptance suppresses delivery', async () => {
		const f = fixture();
		const events: string[] = [];
		const sink = progressNotificationSink((_text, eligible) => {
			writeFileSync(join(f.attemptDir, 'worker-result.json'), '{}');
			events.push('published');
			if (!eligible()) { events.push('suppressed'); return 'suppressed'; }
			events.push('sent');
			return 'accepted';
		}, { PI_WAVE_PROGRESS_ALERTS: '1' });
		const deps = ownerDeps(f, sink, new Map());
		await sweepAutoCollection(deps);
		await sweepAutoCollection(deps);
		assert.deepEqual(events, ['published', 'suppressed']);
		assert.equal(JSON.parse(readFileSync(join(f.attemptDir, 'vm-episodes.json'), 'utf8')).last.deliveredAt, null);
	});
	for (const mode of ['unset', '0', '1', 'unavailable', 'failed', 'skipped']) {
		test(`receipt requires explicit notifier acceptance: ${mode}`, async () => {
			const f = fixture();
			const states = new Map<string, AnomalyState>();
			let invoked = 0;
			const sink = progressNotificationSink(
				mode === 'unavailable' ? undefined : () => {
					if (mode === 'skipped') return;
					invoked++;
					if (mode === 'failed') throw new Error('test UI unavailable');
					return 'accepted';
				}, mode === 'unset' ? {} : { PI_WAVE_PROGRESS_ALERTS: mode === '0' ? '0' : '1' });
			for (let i = 0; i < 3; i++) await sweepAutoCollection(ownerDeps(f, sink, states));
			const record = JSON.parse(readFileSync(join(f.attemptDir, 'vm-episodes.json'), 'utf8'));
			assert.equal(record.active.anomaly, 'telemetry_unavailable');
			assert.equal(record.active.deliveredAt, mode === '1' ? NOW : null);
			assert.equal(invoked, mode === '1' || mode === 'failed' ? 1 : 0);
		});
	}
	test("the headless owner with no widget gets one opening, and none after cancellation", async () => {
		const f = fixture();
		const { notices, sink } = fakeSink();
		const states = new Map<string, AnomalyState>();
		await sweepAutoCollection(ownerDeps(f, sink, states));
		f.clock.now += 2000;
		await sweepAutoCollection(ownerDeps(f, sink, states));
		assert.equal(notices.length, 1); assert.equal(notices[0].kind, "opened");
		// Cancellation settles the attempt; the existing settled path closes the episode silently.
		f.store.settleRuntimeAttempt({ attemptKey: f.attemptKey, outcome: { kind: "cancelled", signal: null } });
		f.clock.now += 2000;
		await sweepAutoCollection(ownerDeps(f, sink, states));
		assert.equal(notices.length, 1, "no recovery or redelivery after cancellation");
		assert.equal(states.has(f.attemptKey), false, "the retained classifier state is cleared on settle");
	});

	test("recovery is optional and fires when a delivered episode clears through observed work", () => {
		const f = fixture();
		const { notices, sink } = fakeSink();
		const ledger = new EpisodeLedger({ folder: f.attemptDir, owner: SESSION, sink, now: () => NOW });
		const telemetry = confirmedTelemetry(f.attemptKey, NOW);
		ledger.advance(f.attemptKey, telemetry);
		assert.equal(notices.length, 1); assert.equal(notices[0].kind, "opened");
		const normal = classify(observation({ binding: f.attemptKey, launchedAt: NOW, sample: { sequence: 9, at: NOW, phase: "provider", calls: 3 }, stream: { availability: "available", lastEventAt: NOW } }), initialAnomalyState, NOW);
		ledger.advance(f.attemptKey, normal);
		assert.equal(notices.length, 2); assert.equal(notices[1].kind, "recovery");
	});

	test("PI_WAVE_PROGRESS_ALERTS=0 suppresses notices but never base progress rendering", async () => {
		assert.equal(progressAlertsEnabled({}), false, "default off");
		assert.equal(progressAlertsEnabled({ PI_WAVE_PROGRESS_ALERTS: 'true' }), false);
		assert.equal(progressAlertsEnabled({ PI_WAVE_PROGRESS_ALERTS: "1" }), true);
		assert.equal(progressAlertsEnabled({ PI_WAVE_PROGRESS_ALERTS: "0" }), false);
		const f = fixture();
		publishProgress(f, { at: NOW - 400_000, callStartedAt: NOW - 400_000 });
		publishActivity(f, null);
		const notices: string[] = [];
		// The sink reads the switch exactly as the in-session adapter does; alerts off drops the notice.
		const env = { PI_WAVE_PROGRESS_ALERTS: "0" };
		const gated = progressNotificationSink(text => { notices.push(text); return 'accepted'; }, env);
		const states = new Map<string, AnomalyState>();
		await sweepAutoCollection(ownerDeps(f, gated, states));
		f.clock.now += 2000;
		await sweepAutoCollection(ownerDeps(f, gated, states));
		assert.equal(notices.length, 0, "alert-disable suppresses the notice");
		withClock(f.clock.now, () => {
			assert.ok(renderStatus(f.store, f.runId).includes("provider quiet"), "status still renders genuine silence with alerts off");
			assert.match(watchRun(f.store, f.runId).agents[0].lastActivity ?? "", /call 2/, "base progress rendering is unaffected");
		});
	});
});
