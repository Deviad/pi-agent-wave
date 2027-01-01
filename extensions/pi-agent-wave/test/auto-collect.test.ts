import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphStore } from "../store.ts";
import { Database } from "../sqlite.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import type { AnomalyState } from "../lib/progress-anomaly.ts";
import { EpisodeLedger, type NotificationSink } from "../lib/progress-episodes.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";
import { spawn, spawnSync } from "node:child_process";
import { stripVTControlCharacters } from 'node:util';
import { renderStatus } from "../commands.ts";
import { mixedProposal } from './support/proposal-display.ts';
import { attemptDetail, listRows, renderAgentDetail, renderAgentList, resetAgentListForTests, restoreAgentList } from '../agent-list.ts';
import { visibleWidth } from '@earendil-works/pi-tui';
import { renderFollow, renderWatch, watchRun } from "../index.ts";
import { captureMessage, collectionInFlight, failureMessage, sweepAutoCollection, WAKE_ANSWER_BYTES, WAKE_RETRY_FLOOR_MS, WorkerCollector, type CollectionCandidate, type CollectionLimits, type SweepDependencies } from "../lib/auto-collect.ts";
import { collectionLockHolder, collectionLockPath, tryCollectionLock, waitForCollectionLock } from "../lib/collection-lock.ts";
import { CURRENT_SCHEMA_VERSION } from "../store.ts";
import { currentMessage } from '../lib/parked-delivery.ts';
import { convertToLlm } from '@earendil-works/pi-coding-agent';
import { renderSupervisorMessage, SUPERVISOR_MESSAGE_TYPE, type SupervisorMessageDetails } from "../lib/supervisor-messages.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const MODEL = "nosuchproviderxyz/dead-route";
const REGISTERED_AT = "2026-08-17T12:00:00.000Z";
/** Ten minutes after registration, so the launch grace is over and an absent process means an exited worker. */
const LATER = Date.parse(REGISTERED_AT) + 10 * 60_000;
const SESSION = "supervisor-session-1";

interface Fixture {
	readonly root: string;
	readonly store: GraphStore;
	readonly runId: string;
	readonly operationId: string;
	readonly attemptKey: string;
	readonly attemptDir: string;
	readonly runDir: string;
	/** The clock the store and the sweep share, so "time passing" is one fact in the test as it is in a session. */
	readonly clock: { now: number };
}

/**
 * One registered, unsettled thinker attempt on an active run owned by `SESSION`. `writeResult` marks the
 * worker's own turn as over, which is the fact the sweep collects on. Setup leaves the shared clock ten
 * minutes after registration, so the launch grace is over and an absent process means an exited worker.
 */
function fixture(options: { writeResult?: boolean; transport?: "headless" | "herdr"; into?: Fixture } = {}): Fixture {
	// `into` adds a second run to an existing fixture's store, so two attempts share one owner.
	const root = options.into?.root ?? mkdtempSync(join(tmpdir(), "auto-collect-"));
	if (!options.into) dirs.push(root);
	const dbPath = join(root, "graph.db");
	const clock = options.into?.clock ?? { now: Date.parse(REGISTERED_AT) };
	const store = options.into?.store ?? new GraphStore({ dbPath, now: () => new Date(clock.now) });
	const policy = { input: { kind: "model" as const, model: MODEL, reason: "test" }, routes: ["thinker", "implementer", "reviewer", "tester", "auditor"].map((role) => ({ role, tier: "exact", chain: [MODEL], thinking: "off", session: true, capabilityFloor: "planning", selectionSource: "model", promoted: false, promotionReason: null })) };
	const run = store.initRun("auto-collect", "build", "Plan the change", policy as never, undefined, { supervisorSessionId: SESSION });
	const operation = store.next(run.runId).operations[0];
	const runDir = join(root, options.into ? "run-private-second" : "run-private");
	const attemptDir = join(runDir, "acpx", "dg-thinker");
	mkdirSync(attemptDir, { recursive: true });
	const cancelScript = join(attemptDir, "cancel-acpx.sh");
	writeFileSync(cancelScript, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	const session = `dg-auto-collect-${process.pid}-${Date.now()}${options.into ? "-second" : ""}`;
	const identity = createHeadlessAcpxAttemptIdentity({ runId: run.runId, operationId: operation.id, role: "thinker", modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: selectAcpAgent(MODEL) });
	const transport = options.transport ?? "headless";
	const agentId = store.registerAgent({
		runId: run.runId, name: "dg-thinker", node: "thinker_plan", role: "thinker", transport,
		...(transport === "herdr" ? { herdrAgent: "herdr-agent-1", tabId: "tab-1", herdrPaneId: "pane-1" } : {}),
		policyDigest: store.policy(run.runId).digest, selectedModel: MODEL, modelAttempt: 0, currentTask: operation.task,
		acpAgent: identity.agent, acpxRecordId: session, acpxSessionId: session, acpxState: "alive", acpxAttemptKey: identity.attemptKey,
		agentFsSessionId: session, agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: cancelScript,
	});
	store.beginRuntimeAttempt({ identity, sessionId: session, requestId: null, policyDigest: store.policy(run.runId).digest, agentId });
	if (options.writeResult) writeFileSync(join(attemptDir, "worker-result.json"), "{\"ok\":true}\n", { mode: 0o600 });
	clock.now = LATER;
	return { root, store, runId: run.runId, operationId: operation.id, attemptKey: identity.attemptKey, attemptDir, runDir, clock };
}

/** A capture that records the attempt as settled with an answer, exactly as the real one leaves the store. */
function captureAnswer(store: GraphStore) {
	return async (candidate: CollectionCandidate) => {
		const answer = store.retainRuntimeContent(Buffer.from("Plan: one slice"));
		store.settleRuntimeAttempt({
			attemptKey: candidate.attemptKey,
			outcome: { kind: "exited", exitCode: 0 },
			candidate: { kind: "research", answer, sources: [] },
			observation: { sessionId: "acp-1", requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null },
		});
		return { settled: true };
	};
}

function deps(fixture: Fixture, overrides: Partial<SweepDependencies> = {}): SweepDependencies & { delivered: string[]; collected: string[] } {
	const delivered: string[] = [];
	const collected: string[] = [];
	const base: SweepDependencies = {
		store: fixture.store,
		runIds: () => fixture.store.runsForSupervisor(SESSION),
		collect: async (candidate) => { collected.push(candidate.attemptKey); return captureAnswer(fixture.store)(candidate); },
		brief: () => ({ node: "thinker_plan", decide: { op: "decide", runId: fixture.runId, operationId: fixture.operationId, decision: "accepted | rejected", payload: { slices: [] } }, note: "Derive payload.slices from the retained answer." }),
		// A session that starts the message and answers it without a provider error at once.
		deliver: (message, confirm) => { delivered.push(message.content); confirm(); return "started"; },
		processes: () => [],
		now: () => fixture.clock.now,
	};
	return Object.assign({ ...base, ...overrides }, { delivered, collected });
}

describe("automatic worker collection", () => {
	const rejection = 'verification.guest-rejected';
	const unknown = 'cause unknown; inspect the retained outcome';
	for (const [scenario, vmFailure, stale, expected] of [
		['matching rejection', rejection, false, `${rejection}: guest supervisor rejected execution; detail unavailable`],
		['wrong attempt', rejection, true, unknown],
		['unknown category', 'verification.unknown', false, unknown],
	] as const) {
		test(`T1 legacy VM failure across public surfaces: ${scenario}`, async () => {
			const f = fixture();
			const { store, runId, operationId, attemptKey } = f;
			store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'failed', exitCode: 1, error: 'ambiguous worker launch' } });
			store.retainRunEvidence(runId, `failure-${operationId}.json`, JSON.stringify({
				runId, operationId, attemptKey: stale ? 'previous' : attemptKey, vmFailure,
			}));
			rmSync(f.runDir, { recursive: true });
			const viewer = spawnSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, '../scripts/worker-view.ts')], {
				env: { WAVE_VIEW_DB: store.dbPath, WAVE_VIEW_KEY: attemptKey, WAVE_VIEW_DISMISS_GRACE_MS: '500' },
				encoding: 'utf8', timeout: 5000,
			});
			assert.equal(viewer.status, 0, viewer.stderr);
			let notification = '';
			const delivery = deps(f, { deliver(message, confirm) {
				const view = renderSupervisorMessage(message, { expanded: true, keyHint: () => 'ctrl+o' }, { fg: (_, text) => text });
				assert.ok(view);
				notification = view.render(240).join('\n');
				confirm();
				return 'started';
			} });
			await sweepAutoCollection(delivery);
			const surfaces = { status: renderStatus(store, runId), watch: renderWatch(watchRun(store, runId)),
				viewer: viewer.stdout.replace(/\s+/g, ' '), notification };
			const label = expected + (stale ? '' : '; private evidence:');
			assert.deepEqual(Object.entries(surfaces).filter(([, text]) => !text.includes(label) || /timeout|timed out/i.test(text)), []);
		});
	}
	for (const mode of ['guest', 'mixed', 'legacy', 'history'] as const) for (const width of mode === 'guest' ? [80] : [80, 40]) test(`T7/T8 ${mode} across operator surfaces at ${width}x24`, async t => {
		const f = fixture();
		const { store, runId, operationId, attemptKey } = f;
		const table = JSON.parse(readFileSync(new URL('./support/vm/guest-detail.json', import.meta.url), 'utf8'));
		const guest = { ...table.base, ...table.valid.find((item: { reason?: string }) => item.reason === 'inventory.metadata'),
			elapsedMs: 87654321, entriesVisited: 87654322, programBytes: 87654323 };
		store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'failed', exitCode: 1, error: 'private-canary' } });
		const vmFailure = mode === 'guest' ? rejection : mode === 'history' ? 'provider.deadline' : 'proposal.invalid';
		const custom = { role: 'custom', customType: SUPERVISOR_MESSAGE_TYPE, display: true, timestamp: 1 } as const;
		const baseline: ReturnType<typeof convertToLlm>[] = [];
		const bundle = { runId, operationId, attemptKey, vmFailure, raw: 'private-canary\x1b[31m' };
		const path = store.retainRunEvidence(runId, `failure-${operationId}.json`, JSON.stringify(bundle));
		await sweepAutoCollection(deps(f, { deliver(message) {
			baseline.push(convertToLlm([{ ...custom, ...message }]));
			return 'started'; // Leave the same attempt pending for the comparison.
		} }));
		writeFileSync(path, JSON.stringify({ ...bundle,
			proposalDiagnostic: mode === 'mixed' || mode === 'history' ? mixedProposal(attemptKey) : undefined,
			vmDiagnostic: mode === 'guest' ? { version: 1, guest, secondary: 'journal.ambiguous-launch' } : undefined }));
		rmSync(f.runDir, { recursive: true });
		const tab = spawnSync('python3', ['-c', `
import os, pty, subprocess, sys, termios
master, slave = pty.openpty()
termios.tcsetwinsize(slave, (24, ${width}))
with subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, env={k:v for k,v in os.environ.items() if k.startswith('WAVE_VIEW_')}) as viewer:
    os.close(slave)
    screen = b''
    while b'close now' not in screen.replace(b'\\r\\n', b' '):
        data = os.read(master, 8192)
        assert data
        screen += data
    os.write(master, b'q')
    assert viewer.wait(timeout=3) == 0
    print(screen.split(b'\\x1b[H')[-1].replace(b'\\x1b[K', b'').replace(b'\\x1b[J', b'').decode().replace('\\r', '').rstrip())
`, process.execPath, '--experimental-strip-types', join(import.meta.dirname, '../scripts/worker-view.ts')], {
			env: { PATH: process.env.PATH, WAVE_VIEW_DB: store.dbPath, WAVE_VIEW_KEY: attemptKey }, encoding: 'utf8', timeout: 8000,
		});
		assert.equal(tab.status, 0, tab.stderr);
		assert.ok(tab.stdout.trimEnd().split('\n').length < 24);
		assert.doesNotMatch(tab.stdout, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
		const messages: string[] = [];
		const inputs: ReturnType<typeof convertToLlm>[] = [];
		const prior = mode === 'guest' ? unknown : mode === 'history' ? 'provider.deadline: provider proposal deadline exceeded; inspect frozen route and retry eligibility' : 'proposal.invalid: invalid proposal; check the currently offered tools and their required fields';
		const expected = `[delegate-graph] worker failure retained: run ${runId}, operation ${operationId} (node ${store.getOperation(operationId).node}), attempt ${attemptKey}.\nreason: ${prior}; private evidence: ${runId}/${operationId} attempt ${attemptKey}\nrecovery: Inspect the retained failure. Only the existing policy and run state determine retry eligibility.`;
		const delivery = deps(f, { deliver(message, confirm) {
			assert.equal(message.details.deliveryKey, attemptKey);
			inputs.push(convertToLlm([{ ...custom, ...message }]));
			for (const expanded of [false, true]) {
				const view = renderSupervisorMessage(message, { expanded, keyHint: () => 'ctrl+o' }, { fg: (_, text) => text });
				assert.ok(view);
				const lines = view.render(width);
				assert.ok(lines.every(line => visibleWidth(line) <= width));
				messages.push(stripVTControlCharacters(lines.join('\n')));
				if (!expanded) messages.push(stripVTControlCharacters(view.render(160).join('\n')));
			}
			confirm();
			return 'started';
		} });
		await sweepAutoCollection(delivery);
		await sweepAutoCollection(delivery);
		assert.equal(JSON.stringify(inputs), JSON.stringify(baseline));
		assert.deepEqual(inputs, [convertToLlm([{ ...custom, content: expected, details: {} }])]);
		assert.equal(messages.length, 3);
		const [collapsed, wide, expanded] = messages;
		if (mode !== 'guest') {
			t.after(resetAgentListForTests);
			restoreAgentList(store, [runId]);
			const list = renderAgentList(listRows(store), '', null, false, null, false, width).join('\n');
			const detail = renderAgentDetail(attemptDetail(store, { number: 1, runId, operationId, attemptKey }), null, false, width).join('\n');
			const view = watchRun(store, runId);
			const surfaces = { status: renderStatus(store, runId), watch: renderWatch(view), follow: renderFollow(view, '', null, null, false, width).join('\n'), detail, tab: tab.stdout, expanded };
			const compact = mode === 'mixed' ? 'Invalid proposal: text + toolCall; correction rejected' : mode === 'legacy' ? 'Invalid provider proposal; detail unavailable' : 'provider.deadline: provider proposal deadline exceeded';
			if (process.env.WAVE_TEST_DIAGNOSTIC_CAPTURE) console.log({ ...surfaces, list, collapsed, wide });
			assert.ok(wide.startsWith(compact), wide);
			assert.ok(collapsed.startsWith(compact.slice(0, 30)) && collapsed.includes('ctrl+o'), collapsed);
			assert.ok(list.includes(compact.slice(0, 30)), list);
			assert.match(expanded, /No candidate/);
			assert.match(expanded, /recovery: Inspect/);
			assert.ok(expanded.split('\n').length <= 24);
			assert.ok(tab.stdout.split('\n').every(line => visibleWidth(line) <= width));
			assert.doesNotMatch(list + collapsed + wide, /private-canary/);
			for (const [name, text] of Object.entries(surfaces)) {
				const flat = text.replace(/\s+/g, ' ');
				assert.doesNotMatch(flat, /private-canary|8765432|\x1b/);
				if (mode === 'legacy') assert.ok(flat.includes(compact), name + flat);
				else {
					assert.match(flat, /Call 3: text \+ toolCall .*Correction after call 3: .*rejected on call 4.*Call 4: text \+ toolCall/, name + flat);
					if (mode === 'history') assert.match(flat, /provider.deadline: .*Earlier history.*Call 3/);
					else assert.match(flat, /Invalid provider proposal .*Call 3/);
				}
			}
			return;
		}
		const primary = `${rejection}: workspace inventory rejected file metadata`;
		const secondary = '; secondary: recovery refused an ambiguous launch';
		const surfaces = { status: renderStatus(store, runId), watch: renderWatch(watchRun(store, runId)), tab: tab.stdout, expanded };
		for (const [name, text] of Object.entries(surfaces)) {
			const flat = text.replace(/\s+/g, ' ');
			assert.ok(flat.includes(primary + secondary + '; private evidence:'), name);
			assert.equal(flat.split('secondary:').length, 2, name);
			assert.doesNotMatch(text, /private-canary|8765432|ValueError|entriesVisited|elapsedMs|programBytes/);
		}
		const flat = expanded.replace(/\s+/g, ' ');
		assert.ok(flat.indexOf(primary) < flat.indexOf(runId), flat);
		assert.ok(collapsed.replace(/\s+/g, ' ').startsWith(primary + secondary));
		assert.equal(collapsed.split('\n').length, 2);
		assert.ok(collapsed.includes('ctrl+o'));
		assert.ok(wide.startsWith(primary + secondary));
		assert.doesNotMatch(collapsed + wide, /private-canary|8765432|ValueError|entriesVisited|elapsedMs|programBytes/);
		assert.ok(flat.includes('recovery: Inspect the retained failure. Only the existing policy and run state determine retry eligibility.'));
		if (process.env.WAVE_TEST_DIAGNOSTIC_CAPTURE) {
			for (const [name, text] of Object.entries({ ...surfaces, collapsed, wide })) {
				const sanitized = text.replace(/[a-f0-9-]{8,}/g, token => 'x'.repeat(token.length));
				console.log(`--- ${name} ---\n${sanitized}`);
			}
		}
	});
	test('active backoff is not parked backoff; manual delivery invalidates queued briefs', async () => {
		const f = fixture({ writeResult: true });
		const queued: SupervisorMessageDetails[] = [];
		const parked: string[] = [];
		const d = deps(f, { deliver: message => { queued.push(message.details); return 'not-acknowledged'; },
			parked: target => parked.push(target.attemptKey) });
		await sweepAutoCollection(d);
		const current = () => currentMessage(f.store, queued[0], () => true);
		assert.ok(current());
		const db = new Database(f.store.dbPath);
		try {
			db.exec("UPDATE runs SET status='blocked'");
			await sweepAutoCollection(d);
			assert.deepEqual(parked, [f.attemptKey]);
			assert.equal(current(), false);
			db.exec("UPDATE runs SET status='active'");
			f.store.markCollectionNotified(f.attemptKey);
			assert.equal(current(), false);
		} finally { db.close(); }
	});

	test('a retained failure supersedes an exhausted capture notice and only sends a safe diagnosis', async () => {
		const f = fixture({ writeResult: true });
		const queued: SupervisorMessageDetails[] = [];
		const d = deps(f, { maxAttempts: 0, deliver: message => { queued.push(message.details); return 'queued'; } });
		await sweepAutoCollection(d);
		assert.ok(currentMessage(f.store, queued[0], () => true));
		f.store.settleRuntimeAttempt({ attemptKey: f.attemptKey, outcome: { kind: 'failed', exitCode: 1, error: 'password=secret-canary' } });
		await sweepAutoCollection(d);
		assert.equal(currentMessage(f.store, queued[0], () => true), false);
		assert.ok(currentMessage(f.store, queued[1], () => true));
		const identity = { runId: f.runId, operationId: f.operationId, attemptKey: f.attemptKey };
		f.store.retainRunEvidence(f.runId, `failure-${f.operationId}.json`, JSON.stringify({ ...identity, vmFailure: 'provider.stream' }));
		const retry = deps(f);
		await sweepAutoCollection(retry);
		assert.match(retry.delivered[0], /provider stream failed/);
		assert.doesNotMatch(retry.delivered[0], /secret-canary/);
	});
	for (const status of ["awaiting_user", "blocked", "deferred"]) {
		test(`capture and expiry while ${status} never consume active delivery`, async () => {
			for (const expired of [false, true]) {
				const f = fixture({ writeResult: true });
				const db = new Database(join(f.root, "graph.db"));
				try { db.query("UPDATE runs SET status=? WHERE id=?").run(status, f.runId); } finally { db.close(); }
				const d = deps(f, { maxAttempts: expired ? 0 : 1, replaceFailed: async () => assert.fail("parked replacement") });
				const result = await sweepAutoCollection(d);
				assert.deepEqual(expired ? result.failed : result.collected, [f.attemptKey]);
				assert.equal(f.store.getRun(f.runId).status, status);
				assert.equal(f.store.collectionState(f.attemptKey).notifiedAt, null);
				assert.deepEqual(d.delivered, []);
			}
		});
	}
	test("a finished worker is captured and its outcome delivered into the owning session, once", async () => {
		const fixtureWithResult = fixture({ writeResult: true });
		const dependencies = deps(fixtureWithResult);
		const report = await sweepAutoCollection(dependencies);

		assert.deepEqual(report.collected, [fixtureWithResult.attemptKey], "the finished worker was captured without a view, a poll or a user message");
		assert.deepEqual(dependencies.collected, [fixtureWithResult.attemptKey]);
		assert.equal(dependencies.delivered.length, 1, "one signal, one delivery");
		const message = dependencies.delivered[0];
		assert.ok(message.includes(fixtureWithResult.runId), "the delivery names the run");
		assert.ok(message.includes(fixtureWithResult.operationId), "the delivery names the operation");
		assert.ok(message.includes(fixtureWithResult.attemptKey), "the delivery names the attempt");
		assert.match(message, /Nothing has been decided and no successor exists/, "delivery never claims a decision was taken");
		assert.ok(message.includes('"op":"decide"'), "the delivery carries the decide template");
		assert.equal(fixtureWithResult.store.runtimeAttempt(fixtureWithResult.attemptKey).outcome !== null, true, "the attempt is settled facts-first");
		assert.deepEqual(fixtureWithResult.store.pendingCollectionNotifications([fixtureWithResult.runId]), [], "delivery is recorded in the store");

		const again = await sweepAutoCollection(dependencies);
		assert.deepEqual([again.collected, again.delivered], [[], []], "a settled, notified attempt is never captured or delivered a second time");
	});

	test("the process table decides an exit: a live worker, an unreadable table and an absent result file settle nothing", async () => {
		const live = fixture();
		const liveDeps = deps(live, { processes: () => [`node ${live.attemptDir}/acpx-run`] });
		const liveReport = await sweepAutoCollection(liveDeps);
		assert.deepEqual([liveReport.collected, liveDeps.delivered], [[], []], "a live worker is never collected");
		assert.deepEqual(liveReport.skipped.map((entry) => entry.reason), ["liveness-alive"]);
		assert.equal(live.store.runtimeAttempt(live.attemptKey).outcome, null);

		const unreadable = fixture();
		const unreadableDeps = deps(unreadable, { processes: () => null });
		const unreadableReport = await sweepAutoCollection(unreadableDeps);
		assert.deepEqual(unreadableReport.collected, [], "a refused process table is not an exit");
		assert.deepEqual(unreadableReport.skipped.map((entry) => entry.reason), ["liveness-unknown"]);
		assert.equal(unreadable.store.runtimeAttempt(unreadable.attemptKey).outcome, null, "the attempt stays unsettled");

		const registering = fixture();
		const registeringDeps = deps(registering, { now: () => Date.parse(REGISTERED_AT) + 1 });
		const registeringReport = await sweepAutoCollection(registeringDeps);
		assert.deepEqual(registeringReport.skipped.map((entry) => entry.reason), ["liveness-alive"], "the launch grace keeps a just-registered worker alive");

		const gone = fixture();
		const goneDeps = deps(gone);
		const goneReport = await sweepAutoCollection(goneDeps);
		assert.deepEqual(goneReport.collected, [gone.attemptKey], "a provably gone worker with no result file is captured as a recorded failure");
		assert.notEqual(gone.store.runtimeAttempt(gone.attemptKey).outcome, null);
	});

	test("a worker whose turn ended while its process is still running is collected from its own result file", async () => {
		const hanging = fixture({ writeResult: true });
		const hangingDeps = deps(hanging, { processes: () => [`node ${hanging.attemptDir}/acpx-run`] });
		const report = await sweepAutoCollection(hangingDeps);
		assert.deepEqual(report.collected, [hanging.attemptKey], "the result file is completion even while the process lingers");
		assert.equal(hangingDeps.delivered.length, 1);
	});

	test("the deadline counts from the first completion signal, so a long turn is never mistaken for a stall", async () => {
		const slow = fixture();
		const slowDeps = deps(slow, { processes: () => [`node ${slow.attemptDir}/acpx-run`], maxAttempts: 1, deadlineMs: 60_000 });
		const report = await sweepAutoCollection(slowDeps);
		assert.deepEqual([report.collected, report.failed], [[], []], "a worker that has not signalled completion is never reported as a failed collection");
		assert.equal(slow.store.runtimeAttempt(slow.attemptKey).outcome, null);
	});

	test("a failed capture is retried inside its budget and then reported once, naming the retained diagnostic", async () => {
		const failing = fixture({ writeResult: true });
		let calls = 0;
		const failingDeps = deps(failing, { maxAttempts: 2, collect: async () => { calls += 1; throw new Error("capture incomplete"); } });

		const first = await sweepAutoCollection(failingDeps);
		assert.deepEqual(first.collected, []);
		assert.match(first.skipped[0].reason, /retry-scheduled: capture incomplete/);
		assert.equal(failing.store.runtimeAttempt(failing.attemptKey).outcome, null, "one failure does not settle the attempt");

		const second = await sweepAutoCollection(failingDeps);
		assert.deepEqual(second.failed, [failing.attemptKey], "the second failure reaches the budget and is reported");
		assert.equal(calls, 2);
		assert.equal(failing.store.runtimeAttempt(failing.attemptKey).outcome, null, "giving up on collection does not settle the worker's outcome");
		const gaveUp = failing.store.collectionState(failing.attemptKey);
		assert.notEqual(gaveUp.failedAt, null, "the failure is its own recorded fact");
		const diagnostics = join(failing.root, "failures", failing.runId, `collection-failure-${failing.operationId}.json`);
		assert.equal(existsSync(diagnostics), true, "a diagnostic is retained");
		assert.match(String(gaveUp.failure), /capture incomplete\nretained worker diagnostics/);
		assert.equal(JSON.parse(readFileSync(diagnostics, "utf8")).attemptKey, failing.attemptKey);
		assert.equal(failingDeps.delivered.length, 1, "the supervisor is told once");
		assert.match(failingDeps.delivered[0], /worker result not captured[\s\S]*capture incomplete[\s\S]*recovery: the attempt is not settled and its run directory is kept\. op=collect/);

		const third = await sweepAutoCollection(failingDeps);
		assert.deepEqual([third.collected, third.failed, third.delivered], [[], [], []], "an attempt collection gave up on is neither retried nor reported again");
		assert.deepEqual(third.skipped.map((entry) => entry.reason), ["collection-failed-awaiting-collect"]);
		assert.equal(calls, 2);
	});

	test("a capture that succeeded before a crash is delivered exactly once on the next sweep", async () => {
		const crashed = fixture({ writeResult: true });
		await captureAnswer(crashed.store)({ runId: crashed.runId, operationId: crashed.operationId, attemptKey: crashed.attemptKey, agentId: "agent", agentName: "dg-thinker", attemptDirectory: crashed.attemptDir, liveness: { state: "awaiting-collect" }, hasResultFile: true });
		assert.equal(crashed.store.pendingCollectionNotifications([crashed.runId]).length, 1, "capture without delivery is pending");

		const recovered = deps(crashed, { collect: async () => { throw new Error("must not capture an already settled attempt"); } });
		const first = await sweepAutoCollection(recovered);
		assert.deepEqual(first.delivered, [crashed.attemptKey], "the pending outcome is delivered after the restart");
		assert.equal(crashed.store.pendingCollectionNotifications([crashed.runId]).length, 0);
		const second = await sweepAutoCollection(recovered);
		assert.deepEqual(second.delivered, [], "a recorded delivery is never repeated");
		assert.equal(recovered.delivered.length, 1);
	});

	test("a superseded attempt and a run that is no longer active are marked instead of woken", async () => {
		const superseded = fixture({ writeResult: true });
		await captureAnswer(superseded.store)({ runId: superseded.runId, operationId: superseded.operationId, attemptKey: superseded.attemptKey, agentId: "agent", agentName: "dg-thinker", attemptDirectory: superseded.attemptDir, liveness: { state: "awaiting-collect" }, hasResultFile: true });
		const db = new Database(join(superseded.root, "graph.db"));
		try { db.query("UPDATE runtime_attempts SET superseded_at=? WHERE attempt_key=?").run(REGISTERED_AT, superseded.attemptKey); } finally { db.close(); }
		const supersededDeps = deps(superseded);
		const supersededReport = await sweepAutoCollection(supersededDeps);
		assert.deepEqual(supersededDeps.delivered, [], "a superseded attempt never wakes the supervisor");
		// A superseded attempt is not pending at all (its replacement owns the outcome), so no later sweep can wake it.
		assert.deepEqual(superseded.store.pendingCollectionNotifications([superseded.runId]), []);

		const cancelled = fixture({ writeResult: true });
		await captureAnswer(cancelled.store)({ runId: cancelled.runId, operationId: cancelled.operationId, attemptKey: cancelled.attemptKey, agentId: "agent", agentName: "dg-thinker", attemptDirectory: cancelled.attemptDir, liveness: { state: "awaiting-collect" }, hasResultFile: true });
		const cancelDb = new Database(join(cancelled.root, "graph.db"));
		try { cancelDb.query("UPDATE runs SET status='cancelled' WHERE id=?").run(cancelled.runId); } finally { cancelDb.close(); }
		const cancelledDeps = deps(cancelled);
		const cancelledReport = await sweepAutoCollection(cancelledDeps);
		assert.deepEqual(cancelledDeps.delivered, [], "a cancelled run is not woken");
		assert.deepEqual(cancelledReport.skipped.map((entry) => entry.reason), ["run-cancelled-before-delivery"]);
		assert.notEqual(cancelled.store.collectionState(cancelled.attemptKey).notifiedAt, null);
	});

	for (const change of ['terminal', 'cancelled', 'replaced']) {
		test(`${change} between observation and lock prevents capture, advice and budget spend`, async t => {
			const f = fixture({ writeResult: true });
			const db = new Database(f.store.dbPath);
			t.after(() => db.close());
			db.exec("UPDATE runs SET status='blocked'");
			const observe = f.store.observeCollectionCandidate.bind(f.store);
			t.mock.method(f.store, 'observeCollectionCandidate', (key: string) => {
				const seen = observe(key);
				if (change === 'replaced') db.exec("UPDATE agents SET acpx_attempt_key='replacement'");
				else db.query('UPDATE runs SET status=?').run(change);
				return seen;
			});
			const d = deps(f, { parked: () => assert.fail('obsolete advice'), replaceFailed: async () => assert.fail('replacement') });
			await sweepAutoCollection(d);
			const state = f.store.collectionState(f.attemptKey);
			assert.ok(state.firstSeenAt);
			assert.equal(state.attempts, 0);
			assert.equal(state.failedAt, null);
			assert.equal(f.store.runtimeAttempt(f.attemptKey).outcome, null);
			assert.deepEqual(d.collected, []);
			assert.deepEqual(d.delivered, []);
		});
	}

	test("a Herdr worker is collected by the same sweep: presentation is not a precondition", async () => {
		const herdr = fixture({ writeResult: true, transport: "herdr" });
		const herdrDeps = deps(herdr);
		const report = await sweepAutoCollection(herdrDeps);
		assert.deepEqual(report.collected, [herdr.attemptKey]);
		assert.equal(herdrDeps.delivered.length, 1);
		assert.equal(herdr.store.agents(herdr.runId)[0].transport, "herdr");
	});

	test("concurrent sweeps share one capture, and the collector stops once nothing is active", async () => {
		const fixtureWithResult = fixture({ writeResult: true });
		let calls = 0;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const collector = new WorkerCollector(deps(fixtureWithResult, {
			collect: async (candidate) => { calls += 1; await gate; return captureAnswer(fixtureWithResult.store)(candidate); },
			idle: () => true,
		}), 60_000);
		const first = collector.sweep();
		const second = collector.sweep();
		assert.equal(first, second, "a second caller joins the sweep already in flight");
		release();
		await first;
		assert.equal(calls, 1, "one worker, one capture");
		assert.equal(collector.running, false, "an idle owner leaves no timer behind");

		collector.start();
		assert.equal(collector.running, true);
		collector.stop();
		assert.equal(collector.running, false);
	});

	test("a capture that does not finish is stopped at its budget, reported, and locked until its launcher stops", async () => {
		const stuck = fixture({ writeResult: true });
		let limitsSeen: CollectionLimits | undefined;
		let stopLauncher: () => void = () => {};
		const dependencies = deps(stuck, {
			deadlineMs: 50,
			// The launcher only goes away some time after it was told to stop.
			collect: (_candidate, limits) => new Promise((_resolve, reject) => {
				limitsSeen = limits;
				limits.signal.addEventListener("abort", () => { stopLauncher = () => reject(new Error("launcher terminated")); setTimeout(() => stopLauncher(), 150); });
			}),
		});
		const started = Date.now();
		const sweep = sweepAutoCollection(dependencies);
		assert.equal(collectionInFlight(stuck.attemptKey), true);
		const report = await sweep;
		assert.ok(Date.now() - started < 5000, "the sweep is bounded by the budget, not by the launcher's own hour-long wait");
		assert.equal(limitsSeen?.timeoutMs, 1000, "the budget is what is left of the deadline, never below the floor");
		assert.deepEqual(report.failed, [stuck.attemptKey]);
		assert.equal(stuck.store.runtimeAttempt(stuck.attemptKey).outcome, null, "a timeout says nothing certain about the worker, so nothing is settled");
		assert.match(String(stuck.store.collectionState(stuck.attemptKey).failure), /collection timed out after 1000 ms: launcher terminated/);
		assert.equal(collectionInFlight(stuck.attemptKey), false, "the lock is released once the launcher has stopped");
		assert.equal(collectionLockHolder(join(stuck.root, "graph.db"), stuck.attemptKey), null, "in this process and for every other one");
		assert.equal(dependencies.delivered.length, 1, "the supervisor is told about the failure");
		assert.match(dependencies.delivered[0], /worker result not captured/);
	});

	test("after a timeout the result still on disk is recovered by a manual collect, as the wake-up says", async () => {
		const timedOut = fixture({ writeResult: true });
		const dependencies = deps(timedOut, {
			deadlineMs: 50,
			collect: (_candidate, limits) => new Promise((_resolve, reject) => { limits.signal.addEventListener("abort", () => reject(new Error("launcher terminated"))); }),
		});
		const report = await sweepAutoCollection(dependencies);
		assert.deepEqual(report.failed, [timedOut.attemptKey]);
		assert.match(dependencies.delivered[0], /recovery: .*op=collect on this operation captures it by hand/);
		assert.equal(existsSync(join(timedOut.attemptDir, "worker-result.json")), true, "the worker's result and its run directory are untouched");
		assert.equal(timedOut.store.getOperation(timedOut.operationId).status, "running", "and the operation is still capturable, not failed");

		// The manual capture: the same store transition op=collect makes, taken under the same lock.
		const unlock = await waitForCollectionLock(join(timedOut.root, "graph.db"), timedOut.attemptKey, 1000);
		try {
			assert.equal(timedOut.store.runtimeAttempt(timedOut.attemptKey).outcome, null, "reread under the lock: still unsettled, so the capture runs");
			await captureAnswer(timedOut.store)({ runId: timedOut.runId, operationId: timedOut.operationId, attemptKey: timedOut.attemptKey, agentId: "agent", agentName: "dg-thinker", attemptDirectory: timedOut.attemptDir, liveness: { state: "awaiting-collect" }, hasResultFile: true });
		} finally { unlock(); }
		const recovered = timedOut.store.runtimeAttempt(timedOut.attemptKey);
		assert.equal(recovered.outcome?.kind, "exited");
		assert.equal(recovered.candidate?.kind, "research", "the valid result became a candidate after all");
		assert.equal(recovered.acceptance, "pending");
	});

	test("a launcher that will not stop is reported while it keeps its lock, and a sibling is collected meanwhile", async () => {
		const stuck = fixture({ writeResult: true });
		const sibling = fixture({ into: stuck });
		let release: (error: Error) => void = () => {};
		const dependencies = deps(stuck, {
			deadlineMs: 50,
			stopGraceMs: 30,
			collect: (candidate, _limits) => candidate.attemptKey === stuck.attemptKey
				? new Promise((_resolve, reject) => { release = reject; })
				: captureAnswer(stuck.store)(candidate),
		});
		const first = sweepAutoCollection(dependencies);
		// The sibling finishes while the first capture is stuck; a later pass must not wait for it.
		writeFileSync(join(sibling.attemptDir, "worker-result.json"), "{\"ok\":true}\n", { mode: 0o600 });
		const second = await sweepAutoCollection(dependencies);
		assert.deepEqual(second.collected, [sibling.attemptKey], "the sibling is captured while the first capture is still running");
		assert.deepEqual(second.skipped.filter((entry) => entry.attemptKey === stuck.attemptKey).map((entry) => entry.reason), ["collection-in-flight"]);
		assert.equal(dependencies.delivered.filter((message) => message.includes(sibling.attemptKey)).length, 1, "and delivered at once");

		const report = await first;
		assert.deepEqual(report.failed, [stuck.attemptKey], "past the budget and the stop grace the failure is reported");
		assert.match(String(stuck.store.collectionState(stuck.attemptKey).failure), /launcher had not stopped/);
		assert.equal(collectionInFlight(stuck.attemptKey), true, "the attempt stays locked while its launcher is still there");
		assert.equal(collectionLockHolder(join(stuck.root, "graph.db"), stuck.attemptKey)?.pid, process.pid, "for other processes too");
		release(new Error("gone"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(collectionInFlight(stuck.attemptKey), false);
		assert.equal(collectionLockHolder(join(stuck.root, "graph.db"), stuck.attemptKey), null);
	});

	test("an owner replaced while its sweep is in flight delivers nothing; the wake-up waits for the owner", async () => {
		const fixtureWithResult = fixture({ writeResult: true });
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const previous = deps(fixtureWithResult, { collect: async (candidate) => { await gate; return captureAnswer(fixtureWithResult.store)(candidate); } });
		const collector = new WorkerCollector(previous, 60_000);
		const sweep = collector.sweep();
		// The session switches here: the collector is disposed while its capture is still running.
		collector.dispose();
		release();
		const report = await sweep;
		assert.deepEqual(report.collected, [fixtureWithResult.attemptKey], "the capture already running is retained");
		assert.deepEqual([report.delivered, previous.delivered], [[], []], "nothing reaches the session that replaced the owner");
		assert.equal(fixtureWithResult.store.collectionState(fixtureWithResult.attemptKey).notifiedAt, null, "and the wake-up is still pending");
		collector.start();
		assert.equal(collector.running, false, "a disposed collector never restarts");

		const returned = deps(fixtureWithResult);
		const replay = await new WorkerCollector(returned, 60_000).sweep();
		assert.deepEqual(replay.delivered, [fixtureWithResult.attemptKey], "the owner receives it when it returns");
		assert.deepEqual(returned.collected, [], "without a second capture");
	});

	test("a wake-up the session did not acknowledge stays pending and is submitted again later", async () => {
		const rejected = fixture({ writeResult: true });
		let accept = false;
		const submissions: string[] = [];
		const dependencies = deps(rejected, { deliver: (message, confirm) => { submissions.push(message.content); if (!accept) return "not-acknowledged"; confirm(); return "started"; } });

		const first = await sweepAutoCollection(dependencies);
		assert.deepEqual(first.collected, [rejected.attemptKey]);
		assert.deepEqual(first.delivered, [], "a submission the session did not take is not a delivery");
		assert.equal(rejected.store.collectionState(rejected.attemptKey).notifiedAt, null);
		assert.equal(rejected.store.pendingCollectionNotifications([rejected.runId]).length, 1, "the wake-up is still pending, for this sweep and for a restart");

		accept = true;
		const tooSoon = await sweepAutoCollection(dependencies);
		assert.deepEqual(tooSoon.delivered, [], "it is not resubmitted on every tick");
		assert.equal(submissions.length, 1);

		rejected.clock.now += WAKE_RETRY_FLOOR_MS;
		const later = await sweepAutoCollection(dependencies);
		assert.deepEqual(later.delivered, [rejected.attemptKey], "once the session accepts it, the delivery is recorded");
		assert.equal(submissions.length, 2);
		assert.notEqual(rejected.store.collectionState(rejected.attemptKey).notifiedAt, null);
		assert.deepEqual((await sweepAutoCollection(dependencies)).delivered, []);
	});

	test("a wake-up started but not yet answered stays pending and is not resubmitted", async () => {
		const waiting = fixture({ writeResult: true });
		let confirmLater: () => void = () => {};
		const submissions: string[] = [];
		const dependencies = deps(waiting, { deliver: (message, confirm) => { submissions.push(message.content); confirmLater = confirm; return "started"; } });
		const first = await sweepAutoCollection(dependencies);
		assert.deepEqual(first.delivered, [], "a start alone is not a delivery");
		assert.equal(waiting.store.collectionState(waiting.attemptKey).notifiedAt, null);
		waiting.clock.now += WAKE_RETRY_FLOOR_MS * 4;
		await sweepAutoCollection(dependencies);
		assert.equal(submissions.length, 2, "the store still holds it pending; the session's messenger, not the sweep, suppresses duplicates");
		confirmLater();
		assert.notEqual(waiting.store.collectionState(waiting.attemptKey).notifiedAt, null, "recorded once the model answered it");
		assert.deepEqual((await sweepAutoCollection(dependencies)).delivered, []);
	});

	test("the wake-up carries identifiers only in its details", async () => {
		const shaped = fixture({ writeResult: true });
		const details: SupervisorMessageDetails[] = [];
		await sweepAutoCollection(deps(shaped, { deliver: (message, confirm) => { details.push(message.details); confirm(); return "started"; } }));
		assert.equal(details.length, 1);
		const recorded = details[0];
		assert.equal(recorded.kind, "worker-result");
		assert.equal(recorded.deliveryKey, shaped.attemptKey);
		assert.equal(recorded.attemptKey, shaped.attemptKey);
		assert.equal(recorded.runId, shaped.runId);
		assert.equal(recorded.operationId, shaped.operationId);
		assert.equal(typeof recorded.answerBytes, "number");
		// An attempt key names a model route (`provider/model`), which is not a host path.
		for (const value of Object.values(recorded)) assert.ok(typeof value !== "string" || !(value.includes(shaped.root) || value.startsWith("/") || value.includes(tmpdir())), `no host path in details: ${String(value)}`);
	});

	test("an attempt another process is collecting is left to it, and its capture is not repeated", async () => {
		const shared = fixture({ writeResult: true });
		const dbPath = join(shared.root, "graph.db");
		const holder = spawn(process.execPath, ["--experimental-strip-types", new URL("./support/collection-lock-holder.ts", import.meta.url).pathname, dbPath, shared.attemptKey], { stdio: ["pipe", "pipe", "inherit"] });
		const exited = new Promise<void>((resolve) => { holder.on("close", () => resolve()); });
		try {
			const line = await new Promise<string>((resolve) => { holder.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString().trim())); });
			assert.equal(line, "held");
			assert.equal(collectionLockHolder(dbPath, shared.attemptKey)?.pid, holder.pid);

			const dependencies = deps(shared);
			const blocked = await sweepAutoCollection(dependencies);
			assert.deepEqual(blocked.collected, []);
			assert.deepEqual(blocked.skipped.map((entry) => entry.reason), ["collection-locked-by-another-process"]);
			assert.deepEqual(dependencies.collected, [], "no launcher is started beside the other process's");
			assert.equal(shared.store.collectionState(shared.attemptKey).attempts, 0, "and the retry budget is not spent on waiting");
			assert.equal(tryCollectionLock(dbPath, shared.attemptKey), null);

			// The other process finishes its capture while a manual collect here is waiting for the lock.
			const waiting = waitForCollectionLock(dbPath, shared.attemptKey, 5000, 20);
			await captureAnswer(shared.store)({ runId: shared.runId, operationId: shared.operationId, attemptKey: shared.attemptKey, agentId: "agent", agentName: "dg-thinker", attemptDirectory: shared.attemptDir, liveness: { state: "awaiting-collect" }, hasResultFile: true });
			holder.stdin.end();
			const unlock = await waiting;
			assert.notEqual(shared.store.runtimeAttempt(shared.attemptKey).outcome, null, "reread under the lock, the attempt is already settled");
			unlock();

			const after = await sweepAutoCollection(dependencies);
			assert.deepEqual([after.collected, dependencies.collected], [[], []], "the sweep does not capture it a second time");
			assert.deepEqual(after.delivered, [shared.attemptKey], "it only delivers what the other process captured");
		} finally {
			holder.kill();
			await exited;
		}
	});

	test("a lock left by a process that no longer exists is taken over; a live holder's is not", async () => {
		const stale = fixture();
		const dbPath = join(stale.root, "graph.db");
		const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
		await new Promise<void>((resolve) => { gone.on("close", () => resolve()); });
		mkdirSync(join(stale.root, "locks"), { recursive: true });
		writeFileSync(collectionLockPath(dbPath, stale.attemptKey), JSON.stringify({ pid: gone.pid, attemptKey: stale.attemptKey, acquiredAt: REGISTERED_AT }));
		const release = tryCollectionLock(dbPath, stale.attemptKey);
		assert.notEqual(release, null, "a dead holder does not block collection for ever");
		assert.equal(collectionLockHolder(dbPath, stale.attemptKey)?.pid, process.pid);
		assert.equal(tryCollectionLock(dbPath, stale.attemptKey), null, "a live holder keeps it");
		await assert.rejects(waitForCollectionLock(dbPath, stale.attemptKey, 60, 20), /is being collected by process \d+/);
		release?.();
		release?.();
		assert.equal(existsSync(collectionLockPath(dbPath, stale.attemptKey)), false);
	});

	test("a v17 store migrates to the current schema with its attempts intact and no recorded collection failure", () => {
		const old = fixture({ writeResult: true });
		const dbPath = join(old.root, "graph.db");
		old.store.countCollectionAttempt(old.attemptKey);
		old.store.close();
		const db = new Database(dbPath);
		try { db.exec("ALTER TABLE runtime_attempts DROP COLUMN collection_failed_at; ALTER TABLE runtime_attempts DROP COLUMN collection_failure; DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (17)"); } finally { db.close(); }
		const migrated = new GraphStore({ dbPath });
		try {
			const check = new Database(dbPath);
			try { assert.equal(check.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_version").get()?.version, CURRENT_SCHEMA_VERSION); } finally { check.close(); }
			const state = migrated.collectionState(old.attemptKey);
			assert.deepEqual([state.attempts, state.failedAt, state.failure, state.notifiedAt], [1, null, null, null]);
			assert.equal(migrated.runtimeAttempt(old.attemptKey).outcome, null);
			assert.notEqual(migrated.recordCollectionFailure(old.attemptKey, "gave up").failedAt, null);
			assert.equal(migrated.recordCollectionFailure(old.attemptKey, "later").failure, "gave up", "the first recorded failure is kept");
		} finally { migrated.close(); }
	});

	test("the wake-up carries the retained answer the supervisor decides on, bounded", () => {
		const captured = fixture({ writeResult: true });
		const attempt = { ...captured.store.runtimeAttempt(captured.attemptKey), processState: "exited" as const, candidateId: "cand_1" };
		const decide = { op: "decide", runId: captured.runId, operationId: captured.operationId };
		const plan = "Plan\n1. slice api: owns src/api\n2. slice ui: owns src/ui";
		const whole = captureMessage(captured.runId, captured.operationId, attempt, { node: "thinker_plan", decide, note: "Derive payload.slices from the retained answer.", answer: plan, answerBytes: Buffer.byteLength(plan), answerTruncated: false });
		assert.ok(whole.includes(plan), "a planner wake-up contains the plan itself, not only placeholders");
		assert.match(whole, /Retained answer \(\d+ bytes, complete\)/);
		assert.ok(whole.indexOf('"op":"decide"') < whole.indexOf(plan), "the instruction comes before the material");

		const long = "é".repeat(WAKE_ANSWER_BYTES);
		const cut = captureMessage(captured.runId, captured.operationId, attempt, { node: "review", decide, answer: long, answerBytes: Buffer.byteLength(long), answerTruncated: true });
		const body = cut.slice(cut.indexOf("<retained-answer>\n") + "<retained-answer>\n".length, cut.indexOf("\n</retained-answer>"));
		assert.ok(Buffer.byteLength(body) <= WAKE_ANSWER_BYTES, "the answer is bounded");
		assert.ok(!body.includes("\uFFFD"), "and cut on a character boundary");
		assert.match(cut, new RegExp(`first ${Buffer.byteLength(body)} of ${Buffer.byteLength(long)} bytes; op=collect`));

		const none = captureMessage(captured.runId, captured.operationId, attempt, { node: "implement", decide, answer: null, answerBytes: 0 });
		assert.ok(!none.includes("retained-answer"), "a candidate with no answer claims none");
	});

	for (const candidateId of ["cand_retained", null]) test(`automatic fallback binds only a retained candidate (${candidateId})`, () => {
		const { store, attemptKey, runId, operationId } = fixture();
		const message = captureMessage(runId, operationId, { ...store.runtimeAttempt(attemptKey), candidateId }, {});
		const action = message.match(/^Review it, then decide: delegate_graph (.+)$/m);
		assert.ok(action);
		const expected = { op: "decide", runId, operationId };
		assert.deepEqual(JSON.parse(action[1]!), candidateId === null ? expected : { ...expected, candidateId });
	});

	test("the delivered messages carry the next action and never claim a decision", () => {
		const failed = failureMessage("run_1", "op_1", "implement", "attempt_1", "capture incomplete", "op=collect retries the capture by hand");
		assert.ok(failed.includes("run_1") && failed.includes("op_1") && failed.includes("attempt_1"));
		assert.match(failed, /reason: capture incomplete/);
		assert.match(failed, /recovery: op=collect retries the capture by hand/);
		const captured = captureMessage("run_1", "op_1", { attemptKey: "attempt_1", candidateId: "candidate_1", candidate: { kind: "research" }, processState: "exited", acceptance: "pending" } as never, { node: "thinker_plan", decide: { op: "decide", runId: "run_1", operationId: "op_1" } });
		assert.match(captured, /decision=none/);
		assert.ok(captured.includes('{"op":"decide","runId":"run_1","operationId":"op_1"}'));
	});

	for (const race of ['before', 'under-lock', 'after-claim', 'cancel', 'foreign', 'unknown', 'busy', 'supersede', 'agent', 'lost', 'unknown-after-claim']) {
		test(`US-005: owner suppresses live notices: ${race}`, async () => {
			const f = fixture();
			const states = new Map<string, AnomalyState>();
			let sends = 0;
			let owned = true;
			let armed = false;
			let claimed = false;
			const marker = () => writeFileSync(join(f.attemptDir, 'worker-result.json'), '{}');
			const sink: NotificationSink = { deliver() { sends++; return 'accepted'; } };
			class RacingLedger extends EpisodeLedger {
				override claim(key: string, attempt?: string) {
					const result = super.claim(key, attempt);
					claimed = result;
					if (race === 'after-claim') marker();
					if (race === 'foreign') owned = false;
					if (race === 'cancel' || race === 'supersede') f.store.settleRuntimeAttempt({ attemptKey: f.attemptKey, outcome: { kind: 'cancelled', signal: null } });
					if (race === 'supersede' || race === 'agent') {
						const db = new Database(f.store.dbPath);
						try {
							if (race === 'supersede') db.query('UPDATE runtime_attempts SET superseded_at=? WHERE attempt_key=?').run(REGISTERED_AT, f.attemptKey);
							else db.query("UPDATE agents SET status='cancelled' WHERE acpx_attempt_key=?").run(f.attemptKey);
						} finally { db.close(); }
					}
					return result;
				}
			}
			const progress = { owner: SESSION, states, sink, ledgerFor: (folder: string) => new RacingLedger({ folder, owner: SESSION, sink, now: () => LATER }) };
			const d = deps(f, { progress, active: () => race !== 'lost' || !claimed, runIds: () => owned ? [f.runId] : [], processes: () => {
				if (claimed && race === 'unknown-after-claim') return null;
				if (armed && race === 'under-lock' && collectionLockHolder(f.store.dbPath, f.attemptKey)) marker();
				return armed && race === 'unknown' ? null : [`node ${f.attemptDir}/acpx-run`];
			} });
			await sweepAutoCollection(d);
			assert.ok(states.has(f.attemptKey));
			armed = true;
			if (race === 'before') marker();
			const unlock = race === 'busy' ? tryCollectionLock(f.store.dbPath, f.attemptKey) : null;
			try { await sweepAutoCollection(d); } finally { unlock?.(); }
			assert.equal(sends, 0);
			assert.equal(claimed, ['after-claim', 'foreign', 'cancel', 'supersede', 'agent', 'lost', 'unknown-after-claim'].includes(race));
			if (['before', 'under-lock', 'after-claim'].includes(race)) assert.deepEqual(d.collected, [f.attemptKey]);
			if (!['unknown', 'busy', 'unknown-after-claim'].includes(race)) assert.equal(states.size, 0);
			if (race === 'unknown-after-claim') {
				const record = JSON.parse(readFileSync(join(f.attemptDir, 'vm-episodes.json'), 'utf8'));
				assert.equal(record.active.deliveredAt, null);
				assert.equal(record.finished, false);
			}
		});
	}

	for (const transition of ['foreign', 'cancelled', 'terminal', 'superseded', 'restart', 'operation']) test(`US-005: reconcile between sweeps: ${transition}`, async () => {
		const f = fixture();
		const states = new Map<string, AnomalyState>();
		const progress = { owner: SESSION, states, sink: { deliver() { return 'accepted' as const; } } };
		const d = deps(f, { progress, processes: () => [`node ${f.attemptDir}/acpx-run`] });
		await sweepAutoCollection(d);
		await sweepAutoCollection(d);
		const file = join(f.attemptDir, 'vm-episodes.json');
		const before = readFileSync(file, 'utf8');
		assert.ok(JSON.parse(before).active);
		if (transition === 'foreign') await sweepAutoCollection({ ...d, runIds: () => [] });
		else {
			if (transition === 'restart') states.clear();
			if (transition === 'superseded') f.store.settleRuntimeAttempt({ attemptKey: f.attemptKey, outcome: { kind: 'cancelled', signal: null } });
			const db = new Database(f.store.dbPath);
			try {
				if (transition === 'superseded') db.query('UPDATE runtime_attempts SET superseded_at=? WHERE attempt_key=?').run(REGISTERED_AT, f.attemptKey);
				else if (transition === 'operation') db.query("UPDATE operations SET status='cancelled' WHERE id=?").run(f.operationId);
				else db.query('UPDATE runs SET status=? WHERE id=?').run(transition === 'restart' ? 'cancelled' : transition, f.runId);
			} finally { db.close(); }
			await sweepAutoCollection(d);
		}
		assert.equal(states.size, 0);
		if (transition === 'foreign') assert.equal(readFileSync(file, 'utf8'), before);
		else assert.equal(JSON.parse(readFileSync(file, 'utf8')).active, null);
	});

	test('US-005: missed inventory removes local memory, not persisted delivery evidence', async () => {
		const f = fixture();
		const states = new Map<string, AnomalyState>();
		let sends = 0;
		const sink: NotificationSink = { deliver() { sends++; return 'accepted'; } };
		const d = deps(f, { progress: { owner: SESSION, states, sink }, processes: () => [`node ${f.attemptDir}/acpx-run`] });
		await sweepAutoCollection(d);
		await sweepAutoCollection(d);
		const file = join(f.attemptDir, 'vm-episodes.json');
		const before = readFileSync(file, 'utf8');
		await sweepAutoCollection({ ...d, runIds: () => [] });
		assert.equal(states.size, 0);
		assert.equal(readFileSync(file, 'utf8'), before);
		await sweepAutoCollection(d);
		await sweepAutoCollection(d);
		assert.equal(sends, 1);
	});

	test("US-007: the observation pass watches a live worker without collecting it, and collection eligibility is unchanged", async () => {
		const f = fixture();
		const states = new Map<string, AnomalyState>();
		const sink: NotificationSink = { deliver: () => {} };
		const running = () => [`node ${f.attemptDir}/acpx-run`];
		const progress = { owner: SESSION, sink, states };
		const live = deps(f, { processes: running, progress });
		await sweepAutoCollection(live);
		assert.equal(live.collected.length, 0, "a live worker with no result is observed, not collected");
		assert.ok(states.has(f.attemptKey), "the headless owner observed the running worker on the sweep");
		writeFileSync(join(f.attemptDir, "worker-result.json"), "{\"ok\":true}\n", { mode: 0o600 });
		const ready = deps(f, { processes: running, progress });
		await sweepAutoCollection(ready);
		assert.ok(ready.collected.includes(f.attemptKey), "a result still triggers collection exactly as before");
	});
});