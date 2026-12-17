import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GraphStore } from "../store.ts";
import { Database } from "../sqlite.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";

/**
 * The end-to-end half of automatic collection: the extension is loaded for real, a run is initialized
 * through the public tool, a worker is registered exactly as dispatch registers one, and the supervisor is
 * then idle. Nothing in this file calls `collect`, `status` or the collector itself — whatever arrives in
 * `sendMessage` is the automatic path or nothing.
 */

const dirs: string[] = [];
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const stop of cleanup.splice(0)) stop();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function parsed(result: unknown): Record<string, any> { return JSON.parse((result as { content: { text: string }[] }).content[0].text); }

interface Harness {
	readonly tool: Record<string, any>;
	readonly messages: string[];
	/** Wake-ups the session refused, and how many of the next ones it will refuse. */
	readonly refused: string[];
	refuseNext(count: number): void;
	readonly context: ExtensionContext;
	shutdown(): void;
	/** The same process starts another session: fires `session_start` with that session's context. */
	startSession(session: string): ExtensionContext;
}

/**
 * The extension with a session identity of its own. `session` omitted is a supervisor that never
 * registered an identity, which is how the same run behaves with automatic collection absent.
 */
async function harness(dir: string, session: string | null, offline = false): Promise<Harness> {
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	process.env.DELEGATE_GRAPH_DB = join(dir, "graph.db");
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_WORKSPACE_ID;
	delete process.env.HERDR_TAB_ID;
	process.env.PI_AUTO_COLLECT_INTERVAL_MS = "250";
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "model-routing.jsonc"), JSON.stringify({
		default_tier: "tools",
		tiers: { tools: { models: ["openai-codex/gpt-5.6-sol"], thinking: "off", session: true } },
		roles: Object.fromEntries(["thinker", "implementer", "reviewer", "tester", "auditor", "searcher"].map((role) => [role, { tier: "tools" }])),
	}));
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers: {} }));
	const { default: extension } = await import(`../index.ts?auto-collect-e2e=${Date.now()}-${Math.random()}`);
	let tool: Record<string, any>;
	const messages: string[] = [];
	const refused: string[] = [];
	const shutdowns: (() => void)[] = [];
	const starts: ((event: unknown, ctx: ExtensionContext) => void)[] = [];
	const messageStarts: ((event: { type: string; message: Record<string, unknown> }) => void)[] = [];
	const messageEnds: ((event: { type: string; message: Record<string, unknown> }) => void)[] = [];
	const refusal = { remaining: 0 };
	const fakePi = {
		registerCommand() {},
		registerTool(definition: Record<string, any>) { tool = definition; },
		on(event: string, handler: (event?: unknown, ctx?: ExtensionContext) => void) {
			if (event === "session_shutdown") shutdowns.push(handler);
			if (event === "session_start") starts.push(handler);
			if (event === "message_start") messageStarts.push(handler as (event: { type: string; message: Record<string, unknown> }) => void);
			if (event === "message_end") messageEnds.push(handler as (event: { type: string; message: Record<string, unknown> }) => void);
		},
		exec: async (command: string, args: string[]) => {
			if (offline) throw new Error("offline: no external launches");
			const result = spawnSync(command, args, { encoding: "utf8" });
			return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false };
		},
		// As Pi does it: the call returns nothing either way. A message the session takes starts (`message_start`
		// with the custom message) and the model answers it (`message_end` of an assistant message); one that is
		// lost before it starts reaches only Pi's own error handler, so nothing at all comes back.
		sendMessage(message: { customType: string; content: string; details: unknown }) {
			if (refusal.remaining > 0) { refusal.remaining -= 1; refused.push(message.content); return; }
			messages.push(message.content);
			for (const handler of messageStarts) handler({ type: "message_start", message: { role: "custom", customType: message.customType, content: message.content, display: true, details: message.details, timestamp: Date.now() } });
			for (const handler of messageEnds) handler({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } });
		},
		registerMessageRenderer() {},
		setSessionName() {},
	} as unknown as ExtensionAPI;
	extension(fakePi);
	const contextFor = (id: string | null) => ({ cwd: dir, sessionManager: id === null ? undefined : { getSessionId: () => id }, ui: { notify() {} } }) as unknown as ExtensionContext;
	const context = contextFor(session);
	const startSession = (id: string) => { const next = contextFor(id); for (const handler of starts) handler({ type: "session_start" }, next); return next; };
	const stop = () => { for (const handler of shutdowns.splice(0)) handler(); };
	cleanup.push(stop);
	return { tool, messages, refused, refuseNext: (count: number) => { refusal.remaining = count; }, context, shutdown: stop, startSession };
}

/**
 * The planning operation as a registered attempt whose launcher is already gone and whose diagnostics were
 * retained: the shape a supervisor sees when a worker died without producing a candidate.
 */
async function deadAttempt(dir: string, session: string | null, privateRunDir = join(dir, "run-private")): Promise<{ harness: Harness; runId: string; operationId: string; attemptKey: string }> {
	const loaded = await harness(dir, session);
	const init = parsed(await loaded.tool.execute("init", { op: "init", story: "auto-collect-e2e", graph: "build", task: "Plan the wave" }, undefined, () => {}, loaded.context));
	if (init.error) throw new Error(`init failed: ${init.error}`);
	const operation = init.next.operations[0];
	const attemptDir = join(privateRunDir, "acpx", "dg-dead-thinker");
	mkdirSync(attemptDir, { recursive: true });
	writeFileSync(join(privateRunDir, `failure-${operation.id}.json`), `${JSON.stringify({ schemaVersion: 1, terminalKind: "failed", processExitCode: 1 })}\n`, { mode: 0o600 });
	const cancelScript = join(attemptDir, "cancel-acpx.sh");
	writeFileSync(cancelScript, "#!/bin/sh\nprintf 'worker session already gone\\n' >&2\nexit 1\n", { mode: 0o700 });
	chmodSync(cancelScript, 0o700);
	const selectedModel: string = operation.route.chain[0];
	const identity = createHeadlessAcpxAttemptIdentity({ runId: init.state.runId, operationId: operation.id, role: "thinker", modelAttempt: 0, transientAttempt: 0, selectedModel, agent: selectAcpAgent(selectedModel) });
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	try {
		if (session === "auto-replace") store.claimDispatch(init.state.runId, operation.id, 0, 0, [], true);
		const agentId = store.registerAgent({ runId: init.state.runId, name: "dg-dead-thinker", node: "thinker_plan", role: "thinker", transport: "headless", policyDigest: init.next.policy.digest, selectedModel, modelAttempt: 0, currentTask: operation.task, acpAgent: identity.agent, acpxRecordId: "dg-dead-session", acpxSessionId: "dg-dead-session", acpxState: "alive", acpxAttemptKey: identity.attemptKey, agentFsSessionId: "dg-dead-session", agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: cancelScript });
		store.beginRuntimeAttempt({ identity, sessionId: "dg-dead-session", requestId: null, policyDigest: init.next.policy.digest, agentId });
		// The worker died a while ago: the launch grace is real time, and a test may not spend a minute on it.
		const backdate = new Database(process.env.DELEGATE_GRAPH_DB!);
		try { backdate.query("UPDATE agents SET last_activity_at=? WHERE id=?").run(new Date(Date.now() - 10 * 60_000).toISOString(), agentId); } finally { backdate.close(); }
	} finally { store.close(); }
	return { harness: loaded, runId: init.state.runId, operationId: operation.id, attemptKey: identity.attemptKey };
}

/** Waits for a condition the automatic path has to satisfy on its own timer. */
async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return predicate();
}

describe("automatic collection, end to end", () => {
	test("automatic replacement is owner-bound, delayed, restart-safe and claimed once", async () => {
		const dir = mkdtempSync(join(tmpdir(), "wave-replace-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const run = await deadAttempt(dir, "auto-replace");
			run.harness.shutdown();
			const dbPath = join(dir, "graph.db");
			const { runId, operationId, attemptKey } = run;
			let now = Date.now();
			const options = { dbPath, now: () => new Date(now), random: () => 0.5 };
			const first = new GraphStore(options);
			try {
				first.settleRuntimeAttempt({ attemptKey, outcome: { kind: "failed", error: "worker timeout", exitCode: null } });
				assert.throws(() => first.retryRuntimeAttempt({ runId, operationId }, { session: "wrong", attemptKey }));
				const result = first.retryRuntimeAttempt({ runId, operationId }, { session: "auto-replace", attemptKey });
				assert.ok(result.retry);
				assert.deepEqual(first.authorizedReplacements(runId, "auto-replace"), []);
				now = Date.parse(result.retry.notBefore);
			} finally { first.close(); }
			const resumed = new GraphStore(options);
			try {
				assert.deepEqual(resumed.authorizedReplacements(runId, "other"), []);
				assert.deepEqual(resumed.authorizedReplacements(runId, "auto-replace"), [operationId]);
				assert.deepEqual(resumed.pendingCollectionNotifications([runId]), []);
				resumed.claimDispatch(runId, operationId, 0, 1, [], true);
				assert.deepEqual(resumed.authorizedReplacements(runId, "auto-replace"), []);
				assert.throws(() => resumed.claimDispatch(runId, operationId, 0, 1, [], true), /already claimed/);
			} finally { resumed.close(); }
		} finally { process.env = saved; }
	});
	for (const [clean, error, expected, link] of [
		[true, "HTTP 429", true], [false, "HTTP 429", false],
		[true, "worker timeout", false, "attempt"], [true, "HTTP 503", false, "evidence"],
		[true, "ACPX session ensure failed after 2 attempt(s): HTTP 429", false],
		[true, "invalid config at line 500", false],
	] as const) test(`collector replacement after bound cleanup: ${clean}, ${error}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "wave-retry-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const run = await deadAttempt(dir, "auto-replace");
			run.harness.shutdown();
			const store = new GraphStore({ dbPath: join(dir, "graph.db") });
			try {
				const { runId, attemptKey } = run;
				const outcome = { kind: "failed" as const, exitCode: 1, error };
				store.settleRuntimeAttempt({ attemptKey, outcome });
				const bytes = JSON.stringify({ resultContract: "runtime-v1", attemptKey, outcome });
				store.retainRunEvidence(runId, "runtime-settlement-dg-dead-thinker.json", bytes);
				store.retainRunEvidence(runId, "cleanup-dg-dead-thinker.json", JSON.stringify({ schemaVersion: 1, agent: "dg-dead-thinker", sessionClosureEvidence: "close-proved",
					attemptKey, settlementSha256: createHash("sha256").update(bytes).digest("hex"),
					tabAbsent: true, paneAbsent: true, agentAbsent: true, queueOwnerAbsent: true, acpxSessionFilesAbsent: true, providerLinksAbsent: true, reportRepairChildAbsent: true,
					attemptDirectoryAbsent: true, ownedProcessesAbsent: clean, sessionClosed: true }));
				rmSync(join(dir, "run-private"), { recursive: true });
				if (link === "attempt") {
					const parent = join(dir, "run-private", "acpx");
					mkdirSync(parent, { recursive: true });
					symlinkSync("missing", join(parent, "dg-dead-thinker"));
				}
				if (link === "evidence") {
					const { renameSync } = await import("node:fs");
					renameSync(join(dir, "evidence", runId), join(dir, "moved"));
					symlinkSync(join(dir, "moved"), join(dir, "evidence", runId));
				}
				const resumed = await harness(dir, "auto-replace", true);
				resumed.startSession("auto-replace");
				assert.ok(await waitFor(() => !!store.runtimeAttempt(attemptKey).supersededAt || resumed.messages.length > 0));
				assert.equal(!!store.runtimeAttempt(attemptKey).supersededAt, expected);
				assert.equal(resumed.messages.length, expected ? 0 : 1);
				resumed.shutdown();
			} finally { store.close(); }
		} finally { process.env = saved; }
	});
	for (const scenario of ["complete", "wrong-attempt", "incomplete-cleanup", "duplicate", "stale-cleanup", "altered-record"]) test(`expired collection on restart: ${scenario}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "wave-restart-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const privateDir = join(dir, "runs", "delegate-graph-herdr-restart");
			const run = await deadAttempt(dir, "restart", privateDir);
			run.harness.shutdown();
			const store = new GraphStore({ dbPath: join(dir, "graph.db") });
			try {
				store.observeCollectionCandidate(run.attemptKey);
				for (let i = 0; i < 5; i++) store.countCollectionAttempt(run.attemptKey);
				const evidence = JSON.stringify({ resultContract: "runtime-v1", attemptKey: scenario === "wrong-attempt" ? "other" : run.attemptKey,
					outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "research", answer: store.retainRuntimeContent(Buffer.from("recovered plan")), sources: [] } });
				writeFileSync(join(privateDir, "runtime-settlement-dg-dead-thinker.json"), evidence, { mode: 0o600 });
				if (scenario === "duplicate") writeFileSync(join(privateDir, "runtime-settlement-other.json"), evidence);
				rmSync(join(privateDir, "acpx"), { recursive: true });
				const capture = "runtime-capture-dg-dead-thinker.ndjson";
				writeFileSync(join(privateDir, capture), "{}\n", { mode: 0o600 });
				writeFileSync(join(privateDir, "cleanup-dg-dead-thinker.json"), JSON.stringify({ schemaVersion: 1, agent: "dg-dead-thinker", sessionClosureEvidence: "close-proved",
					attemptKey: scenario === "stale-cleanup" ? "previous" : run.attemptKey,
					settlementSha256: createHash("sha256").update(scenario === "altered-record" ? evidence + "\n" : evidence).digest("hex"),
					tabAbsent: true, paneAbsent: true, agentAbsent: true, queueOwnerAbsent: true, acpxSessionFilesAbsent: true, providerLinksAbsent: true, reportRepairChildAbsent: true,
					attemptDirectoryAbsent: true, ownedProcessesAbsent: scenario !== "incomplete-cleanup", sessionClosed: true }), { mode: 0o600 });
				const resumed = await harness(dir, "restart");
				resumed.startSession("restart");
				assert.ok(await waitFor(() => resumed.messages.length > 0));
				assert.equal(store.collectionState(run.attemptKey).attempts, 5);
				if (scenario === "complete") {
					assert.match(resumed.messages[0], /recovered plan/);
					assert.equal(readFileSync(join(dir, "evidence", run.runId, capture), "utf8"), "{}\n");
					assert.equal(store.collectionState(run.attemptKey).failedAt, null);
					assert.equal(store.runtimeAttempt(run.attemptKey).decision, null);
				} else {
					assert.ok(store.collectionState(run.attemptKey).failedAt);
					assert.equal(store.runtimeAttempt(run.attemptKey).outcome, null);
				}
			} finally { store.close(); }
		} finally { process.env = saved; }
	});
	test("an idle supervisor is woken with no collect call, no status call and no view", async () => {
		const dir = mkdtempSync(join(tmpdir(), "auto-collect-e2e-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const run = await deadAttempt(dir, "session-e2e");
			assert.equal(run.harness.messages.length, 0, "nothing is delivered until the worker's fate is known");
			const delivered = await waitFor(() => run.harness.messages.length > 0);
			assert.equal(delivered, true, "the supervisor must be woken without any tool call of its own");
			const message = run.harness.messages[0];
			assert.ok(message.includes(run.runId) && message.includes(run.operationId) && message.includes(run.attemptKey), `the wake-up names run, operation and attempt: ${message}`);
			assert.match(message, /reason: /, "a failure wake-up names its reason");
			assert.match(message, /recovery: .*op=collect on this operation/, "and the action that resolves it");

			const store = new GraphStore({ dbPath: join(dir, "graph.db") });
			try {
				assert.equal(store.runtimeAttempt(run.attemptKey).outcome, null, "collection giving up does not settle the worker's outcome");
				assert.notEqual(store.collectionState(run.attemptKey).failedAt, null, "the collection failure is recorded on its own");
				assert.equal(await waitFor(() => store.collectionState(run.attemptKey).notifiedAt !== null), true, "the delivery is recorded once the session took it");
			} finally { store.close(); }

			await new Promise((resolve) => setTimeout(resolve, 1200));
			assert.equal(run.harness.messages.length, 1, "further sweeps never repeat a delivered outcome");

			// The recovery the wake-up names. Here nothing can be captured (the worker left no usable run
			// directory), so the manual collect is what settles the attempt failed and makes op=retry possible.
			const collected = parsed(await run.harness.tool.execute("collect", { op: "collect", runId: run.runId, operationId: run.operationId }, undefined, () => {}, run.harness.context));
			assert.equal(collected.settled, true, JSON.stringify(collected));
			assert.equal(collected.candidate, null);
			assert.match(collected.reason, /manual collection failed after automatic collection gave up/);
			const after = new GraphStore({ dbPath: join(dir, "graph.db") });
			try { assert.equal(after.runtimeAttempt(run.attemptKey).outcome?.kind, "failed"); } finally { after.close(); }
		} finally { process.env = saved; }
	});

	test("a session switch inside one process never hands a worker's result to the other session", async () => {
		const dir = mkdtempSync(join(tmpdir(), "auto-collect-e2e-switch-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const run = await deadAttempt(dir, "session-first");
			// The process moves to another session before the first one's collector has swept.
			run.harness.startSession("session-second");
			await new Promise((resolve) => setTimeout(resolve, 1500));
			assert.equal(run.harness.messages.length, 0, "the second session receives nothing for a run it does not own");
			const store = new GraphStore({ dbPath: join(dir, "graph.db") });
			try {
				assert.equal(store.runtimeAttempt(run.attemptKey).outcome, null, "and settles nothing of it");
				assert.equal(store.collectionState(run.attemptKey).notifiedAt, null);
			} finally { store.close(); }

			run.harness.startSession("session-first");
			const delivered = await waitFor(() => run.harness.messages.length > 0);
			assert.equal(delivered, true, "the owner is woken when it returns");
			assert.ok(run.harness.messages[0].includes(run.attemptKey));
		} finally { process.env = saved; }
	});

	test("a captured plan reaches the supervisor with its answer in the wake-up", async () => {
		const dir = mkdtempSync(join(tmpdir(), "auto-collect-e2e-answer-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const run = await deadAttempt(dir, "session-plan");
			const plan = "Plan for the wave\n- slice api: owns src/api\n- slice ui: owns src/ui";
			// The capture itself is settled here, before the first sweep; everything after it - the pending
			// notification, the decision brief read from retained content, the message - is the shipped path.
			const store = new GraphStore({ dbPath: join(dir, "graph.db") });
			try {
				store.settleRuntimeAttempt({
					attemptKey: run.attemptKey,
					outcome: { kind: "exited", exitCode: 0 },
					candidate: { kind: "research", answer: store.retainRuntimeContent(Buffer.from(plan)), sources: [] },
					observation: { sessionId: "acp-plan", requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null },
				});
			} finally { store.close(); }
			const delivered = await waitFor(() => run.harness.messages.length > 0);
			assert.equal(delivered, true);
			const message = run.harness.messages[0];
			assert.match(message, /worker result captured with no prompt/);
			assert.ok(message.includes(plan), `the planner's answer is in the wake-up: ${message}`);
			assert.ok(message.includes('"slices"'), "beside the decide template it fills in");
			assert.match(message, /Derive payload\.slices from the retained answer/);
		} finally { process.env = saved; }
	});

	test("a wake-up the session refuses is not recorded as delivered and arrives once the session takes it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "auto-collect-e2e-refused-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const run = await deadAttempt(dir, "session-compacting");
			run.harness.refuseNext(1);
			assert.equal(await waitFor(() => run.harness.refused.length === 1), true, "the wake-up was submitted and refused");
			// Longer than the acknowledgement wait: the refused submission has been given up on by now.
			await new Promise((resolve) => setTimeout(resolve, 5500));
			const store = new GraphStore({ dbPath: join(dir, "graph.db") });
			try {
				assert.equal(store.collectionState(run.attemptKey).notifiedAt, null, "a refused wake-up is not recorded as delivered");
				assert.equal(store.pendingCollectionNotifications([run.runId]).length, 1);
			} finally { store.close(); }
			assert.equal(run.harness.messages.length, 0);

			assert.equal(await waitFor(() => run.harness.messages.length === 1, 15_000), true, "it is submitted again and reaches the supervisor");
			assert.ok(run.harness.messages[0].includes(run.attemptKey));
			const after = new GraphStore({ dbPath: join(dir, "graph.db") });
			try {
				assert.equal(await waitFor(() => after.collectionState(run.attemptKey).notifiedAt !== null), true, "and only then is the delivery recorded");
			} finally { after.close(); }
		} finally { process.env = saved; }
	});

	test("a supervisor without a session identity still collects the run it initialized", async () => {
		const dir = mkdtempSync(join(tmpdir(), "auto-collect-e2e-headless-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const run = await deadAttempt(dir, null);
			const delivered = await waitFor(() => run.harness.messages.length > 0);
			assert.equal(delivered, true, "a headless supervisor owns what this process initialized");
			assert.ok(run.harness.messages[0].includes(run.attemptKey));
		} finally { process.env = saved; }
	});

	test("another supervisor on the same database neither collects nor wakes for a run it does not own", async () => {
		const dir = mkdtempSync(join(tmpdir(), "auto-collect-e2e-other-")); dirs.push(dir);
		const saved = { ...process.env };
		try {
			const run = await deadAttempt(dir, "session-owner");
			// The owner goes away, as it would when a different Pi session is the one left inspecting the database.
			run.harness.shutdown();
			const other = await harness(dir, "session-other");
			await other.tool.execute("status", { op: "status", runId: run.runId }, undefined, () => {}, other.context);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			assert.deepEqual(other.messages, [], "a supervisor is never woken for another supervisor's worker");
			const store = new GraphStore({ dbPath: join(dir, "graph.db") });
			try { assert.equal(store.runtimeAttempt(run.attemptKey).outcome, null, "and it never settles one either"); } finally { store.close(); }
		} finally { process.env = saved; }
	});
});