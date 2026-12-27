import { afterEach, test } from "node:test";
import { mixedProposal } from './support/proposal-display.ts';
import { convertToLlm } from '@earendil-works/pi-coding-agent';
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { resolveFixtureModel } from "./support/isolated-routing.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GraphStore } from "../store.ts";
import { Database } from "../sqlite.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { createHash } from "node:crypto";
import { projectWorkerProgress, progressFactsFor } from "../lib/worker-progress-projection.ts";
import { setPaneReaderForTests, type PaneReader } from "../lib/pane-read.ts";
import { renderFollow, renderWatch, watchRun } from "../index.ts";
import { AGENT_LIST_WIDGET, reopenAgentList, agentListState, attemptDetail, noteRegisteredAttempt, refreshAgentListLiveViews, resetAgentListForTests, type AgentListActions, type CancelRunReport } from "../agent-list.ts";
import { liveViewFor, LIVE_VIEW_UNAVAILABLE, resetLiveViewsForTests } from "../lib/live-stream.ts";
import { cancelRunWorkers } from "../index.ts";
import { renderStatus } from "../commands.ts";

const dirs: string[] = [];
afterEach(() => { resetAgentListForTests(); resetLiveViewsForTests(); setPaneReaderForTests(null); panes.clear(); cancelRequests.length = 0; paneReads.length = 0; for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** What each pane is showing; a pane absent from the map reads as unavailable, the way an unknown pane id does. */
const panes = new Map<string, string>();
const paneReads: { paneId: string; lines: number }[] = [];
const stubPaneReader: PaneReader = (paneId, lines) => {
	paneReads.push({ paneId, lines });
	const text = panes.get(paneId);
	return text === undefined ? null : text.split("\n").slice(-lines).join("\n");
};
function parsed(result: unknown): Record<string, any> { return JSON.parse((result as { content: { text: string }[] }).content[0].text); }
/** The live view is read asynchronously; a test asserts after it settles rather than racing it. */
async function until(check: () => boolean, ms = 3_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
}
const ROLES = ["thinker", "implementer", "reviewer", "tester", "auditor", "searcher"];

const commands = new Map<string, Record<string, any>>();
async function harness(dir: string): Promise<Record<string, any>> {
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	process.env.DELEGATE_GRAPH_DB = join(dir, "graph.db");
	delete process.env.HERDR_ENV; delete process.env.HERDR_WORKSPACE_ID; delete process.env.HERDR_TAB_ID;
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "model-routing.jsonc"), JSON.stringify({ default_tier: "tools", tiers: { tools: { models: ["openai-codex/gpt-5.6-sol"], thinking: "off", session: true } }, roles: Object.fromEntries(ROLES.map((role) => [role, { tier: "tools" }])) }));
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers: {} }));
	const { default: extension } = await import(`../index.ts?runtime-watch=${Date.now()}`);
	let tool: Record<string, any> = {};
	extension({
		registerCommand(name: string, definition: Record<string, any>) { commands.set(name, definition); }, on() {}, registerTool(definition: Record<string, any>) { tool = definition; },
		exec: async (command: string, args: string[]) => {
			if (!args.some((arg) => arg.endsWith("policy-resolver.mjs"))) throw new Error(`unexpected execution: ${command} ${args.join(" ")}`);
			const result = spawnSync(command, args, { encoding: "utf8" });
			return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false };
		},
		sendMessage() {}, registerMessageRenderer() {},
	} as unknown as ExtensionAPI);
	return tool;
}

test("op=watch renders what each running worker is doing from its own terminal and decides nothing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "runtime-watch-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	try {
		const tool = await harness(dir);
		const ctx = {} as ExtensionContext;
		const init = parsed(await tool.execute("init", { op: "init", story: "watch", graph: "research", task: "Investigate", modelPolicy: { kind: "model", model: "openai-codex/gpt-5.6-sol", reason: "fixture" } }, undefined, () => {}, ctx));
		assert.equal(init.error, undefined, JSON.stringify(init));
		const runId: string = init.state.runId;
		const operation = init.next.operations[0];
		const idle = parsed(await tool.execute("watch", { op: "watch", runId }, undefined, () => {}, ctx));
		assert.deepEqual(idle.agents, [], "nothing runs before dispatch");

		setPaneReaderForTests(stubPaneReader);
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: operation.id, role: "thinker", modelAttempt: 0, transientAttempt: 0, selectedModel: "openai-codex/gpt-5.6-sol", agent: "codex" });
		const attemptDir = join(dir, "runs", "delegate-graph-herdr-private-run", "acpx", "worker-1"); mkdirSync(join(attemptDir, "runtime-output"), { recursive: true });
		const cancelScript = join(attemptDir, "cancel-acpx.sh"); writeFileSync(cancelScript, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
		const agentId = store.registerAgent({ runId, name: "worker-1", node: operation.node, role: "thinker", transport: "herdr", herdrAgent: "herdr-worker-1", tabId: "w1:t9", herdrPaneId: "w1:p9", acpAgent: "codex", acpxRecordId: identity.sessionName, acpxSessionId: identity.sessionName, acpxState: "alive", acpxAttemptKey: identity.attemptKey, agentFsSessionId: identity.agentFsSession, agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: cancelScript, currentTask: operation.task });
		store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest, agentId });
		const before = parsed(await tool.execute("watch", { op: "watch", runId }, undefined, () => {}, ctx));
		assert.equal(before.agents.length, 1);
		assert.deepEqual([before.agents[0].agentName, before.agents[0].processState, before.agents[0].paneId, before.agents[0].lastActivity], ["worker-1", "Running", "w1:p9", null], "an unreadable pane reports no activity and never falls back to a file");

		// The stream file the display path used to read; it must stay unread now that the pane is the source.
		const streamFile = join(attemptDir, "runtime-output", "worker.stdout.ndjson");
		writeFileSync(streamFile, JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FILE ONLY: never displayed" } } } }) + "\n", { mode: 0o600 });
		panes.set("w1:p9", "\u25b8 read docs/design.md (read)\n\u2713 read docs/design.md\nReading the design notes first\n");
		const progress: Record<string, unknown>[] = [];
		const live = parsed(await tool.execute("watch", { op: "watch", runId }, undefined, (u: unknown) => progress.push(parsed(u)), ctx));
		const agent = live.agents[0];
		assert.equal(agent.lastActivity, "Reading the design notes first");
		assert.deepEqual(agent.recent, ["\u25b8 read docs/design.md (read)", "\u2713 read docs/design.md", "Reading the design notes first"]);
		assert.equal(JSON.stringify(live).includes("FILE ONLY"), false, "the worker's stream file is never a display source");
		assert.equal(progress.at(-1)?.kind, "watch");
		assert.deepEqual((progress.at(-1)?.agents as Record<string, unknown>[])[0]?.lastActivity, "Reading the design notes first");
		const rendered = renderWatch(watchRun(store, runId));
		assert.match(rendered, /^run run_[^\n]* \| node=thinker_split \| status=active\nworker-1 \| thinker_split \| Running \| Reading the design notes first\n/);
		assert.match(rendered, /    \u2713 read docs\/design\.md/);
		// The pane keeps rendering after the file is deleted, because the file was never the source.
		rmSync(streamFile);
		assert.equal(watchRun(store, runId).agents[0]!.lastActivity, "Reading the design notes first");
		assert.deepEqual(paneReads.map((read) => read.paneId), ["w1:p9", "w1:p9", "w1:p9", "w1:p9"], "every render reads the pane");
		// Watching is read-only: the attempt, the operation and the graph are untouched.
		assert.equal(store.runtimeAttempt(identity.attemptKey).outcome, null);
		assert.equal(store.getOperation(operation.id).status, "running");
		assert.equal(store.getState(runId).status, "active");
		store.close();
	} finally { process.env = originalEnv; }
});

test("/graph watch --follow keeps the overview on screen, refreshes on r, opens details by number plus Enter, and closes on q", async () => {
	const dir = mkdtempSync(join(tmpdir(), "runtime-follow-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	process.env.PI_GRAPH_WATCH_INTERVAL_MS = "60";
	try {
		const tool = await harness(dir);
		const graph = commands.get("graph")!;
		const init = parsed(await tool.execute("init", { op: "init", story: "follow", graph: "research", task: "Investigate", modelPolicy: { kind: "model", model: "openai-codex/gpt-5.6-sol", reason: "fixture" } }, undefined, () => {}, {} as ExtensionContext));
		const runId: string = init.state.runId;
		const operation = init.next.operations[0];
		const widgets: (string[] | undefined)[] = []; const notices: string[] = []; let handler: ((data: string) => unknown) | null = null; let unsubscribed = 0;
		const ctx = { mode: "tui", ui: { notify: (message: string) => notices.push(message), setWidget: (_key: string, content: string[] | undefined) => widgets.push(content), onTerminalInput: (h: (data: string) => unknown) => { handler = h; return () => { unsubscribed += 1; }; } } } as unknown as ExtensionContext;
		const headless = { mode: "headless", ui: { notify: (message: string) => notices.push(message) } } as unknown as ExtensionContext;
		await graph.handler(`watch ${runId} --follow`, headless);
		assert.match(notices.at(-1) ?? "", /needs the interactive terminal/);

		await graph.handler(`watch ${runId} --follow`, ctx);
		assert.ok(handler, "follow subscribes to terminal input");
		assert.match(widgets.at(-1)![0]!, new RegExp(`^watch ${runId} \\| node=thinker_split \\| status=active \\| keys: Enter opens the running worker or focuses the list, up/down move, number then Enter opens by number, r refresh, q close, Esc cancels the run's workers$`));
		assert.match(widgets.at(-1)![1]!, /no running workers/);

		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: operation.id, role: "thinker", modelAttempt: 0, transientAttempt: 0, selectedModel: "openai-codex/gpt-5.6-sol", agent: "codex" });
		const attemptDir = join(dir, "runs", "delegate-graph-herdr-private-run", "acpx", "worker-1"); mkdirSync(join(attemptDir, "runtime-output"), { recursive: true });
		const cancelScript = join(attemptDir, "cancel-acpx.sh"); writeFileSync(cancelScript, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
		setPaneReaderForTests(stubPaneReader);
		const agentId = store.registerAgent({ runId, name: "worker-1", node: operation.node, role: "thinker", transport: "herdr", herdrAgent: "herdr-worker-1", tabId: "w1:t9", herdrPaneId: "w1:p9", acpAgent: "codex", acpxRecordId: identity.sessionName, acpxSessionId: identity.sessionName, acpxState: "alive", acpxAttemptKey: identity.attemptKey, agentFsSessionId: identity.agentFsSession, agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: cancelScript, currentTask: operation.task });
		store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest, agentId });
		panes.set("w1:p9", "Reading the corpus\n");
		const before = widgets.length;
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.ok(widgets.length > before, "the widget redraws on the interval while the run is active");
		assert.match(widgets.at(-1)![1]!, /^1\. worker-1 \| thinker_split \| Running \| Reading the corpus$/);
		assert.deepEqual(handler!("r"), { consume: true });
		assert.deepEqual(handler!("1"), { consume: true });
		assert.match(widgets.at(-1)!.at(-1)!, /^selecting: 1_ \(Enter opens, Esc clears\)$/, "the pending digit is shown");
		assert.deepEqual(handler!("\r"), { consume: true });
		assert.match(widgets.at(-1)![0]!, /^agent 1: worker-1 \| keys: q back to list, r refresh, Esc cancels the run's workers$/, "Enter opens the worker's details in the follow view");
		assert.match(widgets.at(-1)![3]!, /^process Running \| acceptance unavailable$/);
		assert.ok(widgets.at(-1)!.some((line) => line.includes("Reading the corpus")), "details render what the worker's pane is showing");
		assert.equal(notices.some((notice) => /no pane to focus|agent_not_found/.test(notice)), false, "no Herdr focus is attempted");
		assert.deepEqual(handler!("q"), { consume: true });
		assert.match(widgets.at(-1)![0]!, new RegExp(`^watch ${runId} \\|`), "q returns from details to the overview");
		assert.deepEqual(handler!("7"), { consume: true }); assert.deepEqual(handler!("\r"), { consume: true });
		assert.match(notices.at(-1) ?? "", /no worker 7/);
		assert.equal(handler!("x"), undefined, "other keys pass through to the editor");
		assert.deepEqual(handler!("q"), { consume: true });
		assert.equal(widgets.at(-1), undefined, "closing removes the widget");
		assert.equal(unsubscribed, 1);
		assert.match(notices.at(-1) ?? "", /closed by operator/);
		const settled = widgets.length;
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(widgets.length, settled, "no redraw after close");
		assert.equal(store.getState(runId).status, "active");
		const follow = renderFollow(watchRun(store, runId));
		assert.equal(follow.length, 3);
		assert.equal(follow[2], "     run=active | blocker=unknown | summary=none");
		store.close();
	} finally { process.env = originalEnv; }
});


// ---------------------------------------------------------------------------------------------------------
// The default numbered agent list (see product.md, the numbered agent list).
// ---------------------------------------------------------------------------------------------------------

type Exec = (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string; killed: boolean }>;
const lifecycle = new Map<string, (...args: unknown[]) => unknown>();

/** Like harness(), with a caller-supplied executor for the delegate scripts and captured lifecycle handlers. */
async function harnessWith(dir: string, exec: Exec): Promise<Record<string, any>> {
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	process.env.DELEGATE_GRAPH_DB = join(dir, "graph.db");
	delete process.env.HERDR_ENV; delete process.env.HERDR_WORKSPACE_ID; delete process.env.HERDR_TAB_ID;
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "model-routing.jsonc"), JSON.stringify({ default_tier: "tools", tiers: { tools: { models: ["openai-codex/gpt-5.6-sol"], thinking: "off", session: true } }, roles: Object.fromEntries(ROLES.map((role) => [role, { tier: "tools" }])) }));
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers: { fixture: { models: [{ id: 'local', contextWindow: 128000, maxTokens: 16384 }] } } }));
	const { default: extension } = await import(`../index.ts?agent-list=${Date.now()}-${Math.random()}`);
	let tool: Record<string, any> = {};
	extension({
		registerCommand(name: string, definition: Record<string, any>) { commands.set(name, definition); },
		registerTool(definition: Record<string, any>) { tool = definition; },
		on(event: string, handler: (...args: unknown[]) => unknown) { lifecycle.set(event, handler); },
		exec: async (command: string, args: string[]) => {
			if (args.some((arg) => arg.endsWith("policy-resolver.mjs"))) {
				const result = spawnSync(command, args, { encoding: "utf8" });
				return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false };
			}
			return exec(command, args);
		},
		sendMessage() {}, registerMessageRenderer() {},
	} as unknown as ExtensionAPI);
	return tool;
}

interface FakeTui { ctx: ExtensionContext; widgets: (string[] | undefined)[]; notices: string[]; input: (data: string) => unknown; unsubscribed: number; last: () => string[] | undefined; editorText: string }
function fakeTui(mode: "tui" | "headless" = "tui", cwd = process.cwd()): FakeTui {
	const tui: FakeTui = { widgets: [], notices: [], unsubscribed: 0, input: () => { throw new Error("no terminal input handler"); }, last: () => tui.widgets.at(-1), ctx: undefined as unknown as ExtensionContext, editorText: "" };
	tui.ctx = { mode, cwd, ui: { getEditorText: () => tui.editorText, notify: (message: string) => tui.notices.push(message), setWidget: (key: string, content: string[] | undefined) => { assert.equal(key, AGENT_LIST_WIDGET); tui.widgets.push(content); }, onTerminalInput: (handler: (data: string) => unknown) => { tui.input = handler; return () => { tui.unsubscribed += 1; }; } } } as unknown as ExtensionContext;
	return tui;
}

const ENTER = "\r";
const ESCAPE = "";
const cancelRequests: string[] = [];
/** The default action double: records the request and reports nothing cancelled; tests that cancel for real use cancelRunWorkers. */
const actions: AgentListActions = { cancelRun: async (runId) => { cancelRequests.push(runId); return { runId, cancelled: [], failed: [], status: "active" }; } };

interface Registered { attemptKey: string; agentId: string; attemptDir: string; identity: ReturnType<typeof createHeadlessAcpxAttemptIdentity>; paneId: string | null }
/** Registers a worker for an operation the way the dispatch path does, without a real launch. */
function registerWorker(store: GraphStore, dir: string, runId: string, operationId: string, name: string, options: { transport?: "headless" | "herdr"; transientAttempt?: number } = {}): Registered {
	const operation = store.getOperation(operationId);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: roleOf(operation.node), modelAttempt: operation.model_attempt, transientAttempt: options.transientAttempt ?? operation.transient_attempts, selectedModel: "openai-codex/gpt-5.6-sol", agent: "codex" });
	const attemptDir = join(dir, "runs", "delegate-graph-herdr-private-run", "acpx", name); mkdirSync(join(attemptDir, "runtime-output"), { recursive: true });
	const cancelScript = join(attemptDir, "cancel-acpx.sh"); writeFileSync(cancelScript, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	const transport = options.transport ?? "headless";
	const paneId = `w1:p-${name}`;
	const agentId = store.registerAgent({ runId, name, node: operation.node, role: roleOf(operation.node), transport, herdrAgent: transport === "herdr" ? `herdr-${name}` : undefined, tabId: transport === "herdr" ? "w1:t9" : undefined, herdrPaneId: transport === "herdr" ? paneId : undefined, selectedModel: "openai-codex/gpt-5.6-sol", modelAttempt: operation.model_attempt, acpAgent: "codex", acpxRecordId: identity.sessionName, acpxSessionId: identity.sessionName, acpxState: "alive", acpxAttemptKey: identity.attemptKey, agentFsSessionId: identity.agentFsSession, agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: cancelScript, currentTask: operation.task });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest, agentId });
	return { attemptKey: identity.attemptKey, agentId, attemptDir, identity, paneId: transport === "herdr" ? paneId : null };
}
function roleOf(node: string): string { return node === "implement" ? "implementer" : node.startsWith("thinker") ? "thinker" : node.startsWith("search") ? "searcher" : node; }
function streamLine(text: string): string { return JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }); }
function newRun(store: GraphStore, story: string): { runId: string; operationId: string } {
	const resolved = resolveFixtureModel(dirs, "openai-codex/gpt-5.6-sol", ROLES);
	const policy = { kind: "model" as const, input: resolved.input, routes: resolved.roles.map((route: Record<string, any>) => ({ role: route.role, tier: route.tier, chain: route.models, thinking: route.thinking ?? "off", session: route.session ?? false, capabilityFloor: route.capabilityFloor ?? "", promoted: route.promoted, promotedFrom: route.promotedFrom, promotionReason: null, selectionSource: "exact-model" })) };
	const state = store.initRun(story, "research", "Investigate", policy as never);
	return { runId: state.runId, operationId: store.next(state.runId).operations[0]!.id };
}
function select(tui: FakeTui, number: number): void { for (const digit of String(number)) assert.deepEqual(tui.input(digit), { consume: true }); assert.deepEqual(tui.input(ENTER), { consume: true }); }
function snapshot(store: GraphStore, runId: string): string { return JSON.stringify([store.getState(runId), store.operations(runId, true), store.agents(runId).map((a) => [a.id, a.status])]); }

for (const result of ["candidate", "failure"]) {
	test(`watch follows a parked marker through ${result} without mutating the run`, async t => {
		const dir = mkdtempSync(join(tmpdir(), "watch-parked-")); dirs.push(dir);
		const originalEnv = { ...process.env };
		t.after(() => { process.env = originalEnv; });
		const tool = await harness(dir);
		const dbPath = join(dir, "graph.db");
		const store = new GraphStore({ dbPath });
		const db = new Database(dbPath);
		t.after(() => { db.close(); store.close(); });
		const { runId, operationId } = newRun(store, `watch-${result}`);
		const tui = fakeTui();
		// Open the extension's lazy GraphStore before measuring writes on the registered attempt.
		const idle = parsed(await tool.execute("watch", { op: "watch", runId }, undefined, () => {}, tui.ctx));
		assert.deepEqual(idle.agents, []);
		const { attemptKey, attemptDir, identity } = registerWorker(store, dir, runId, operationId, "worker-parked");
		noteRegisteredAttempt(store, tui.ctx, { attemptKey, runId, operationId }, 60, actions);
		const evidence = () => [snapshot(store, runId), store.runtimeAttempt(attemptKey), store.collectionState(attemptKey),
			store.parkedAdvice(attemptKey), store.events(runId), db.query("PRAGMA data_version").get()];
		async function check(status: string, label: string, refresh: boolean, summary: string) {
			const before = evidence();
			const progress: Record<string, unknown>[] = [];
			const output = parsed(await tool.execute("watch", { op: "watch", runId }, undefined, (u: unknown) => progress.push(parsed(u)), tui.ctx));
			const view = watchRun(store, runId);
			const detail = `run=${status} | blocker=unknown | summary=${summary}`;
			assert.equal(view.status, status);
			assert.equal(view.agents.length, 1);
			const row = view.agents[0]!;
			assert.deepEqual([row.operationId, row.processState, row.refresh, row.detail], [operationId, label, refresh, detail]);
			assert.deepEqual(output.agents, view.agents);
			assert.deepEqual(progress.at(-1)?.agents, [{ agentName: "worker-parked", node: "thinker_split", processState: label, detail, lastActivity: null }]);
			assert.deepEqual(tui.input("r"), { consume: true });
			for (const text of [renderWatch(view), renderFollow(view).join("\n"), tui.last()!.join("\n")]) {
				assert.ok(text.includes(`worker-parked | thinker_split | ${label} |`), text);
				assert.ok(text.includes(detail), text);
			}
			const state = renderStatus(store, runId);
			assert.ok(state.includes(`${operationId} | process=${label} |`) && state.includes(detail), state);
			assert.deepEqual(evidence(), before, "display must not collect, decide, retry or write to SQLite");
		}
		await check("active", "Running", true, "none");
		// Simulate a sibling parking the graph while this worker is still outstanding.
		db.query("UPDATE runs SET status='awaiting_user' WHERE id=?").run(runId);
		db.query("UPDATE state SET status='awaiting_user' WHERE run_id=?").run(runId);
		writeFileSync(join(attemptDir, "worker-result.json"), "{}");
		await check("awaiting_user", "Finished — awaiting capture", true, "none");
		assert.equal(store.runtimeAttempt(attemptKey).outcome, null);
		if (result === "candidate") {
			const answer = store.retainRuntimeContent(Buffer.from("retained answer"));
			store.settleRuntimeAttempt({ attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "research", answer, sources: [] }, observation: { sessionId: identity.sessionName, requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null } });
			assert.equal(store.getOperation(operationId).status, "running");
			await check("awaiting_user", "Saved — awaiting decision", false, "pending");
		} else {
			store.settleRuntimeAttempt({ attemptKey, outcome: { kind: "failed", exitCode: 1, error: "fixture failure" } });
			assert.notEqual(store.getOperation(operationId).status, "running");
			await check('awaiting_user', 'Failed', false, `pending | worker exit code 1 | cause unknown; inspect the retained outcome | attempt=${attemptKey}`);
		}
	});
}

for (const op of ['status', 'watch', 'collect']) {
	test(`FR8 ${op} converted tool result preserves the pre-diagnostic input`, async t => {
		const dir = mkdtempSync(join(tmpdir(), 'diagnostic-tool-')); dirs.push(dir);
		const originalEnv = { ...process.env };
		t.after(() => { process.env = originalEnv; });
		const tool = await harness(dir);
		const store = new GraphStore({ dbPath: join(dir, 'graph.db') });
		t.after(() => store.close());
		const { runId, operationId } = newRun(store, `diagnostic-${op}`);
		const { attemptKey } = registerWorker(store, dir, runId, operationId, 'worker-test');
		store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'failed', exitCode: 1, error: 'fixture failure' } });
		const input = async () => {
			const result = await tool.execute(op, { op, runId, ...(op === 'collect' ? { operationId } : {}) }, undefined, () => {}, fakeTui().ctx);
			return convertToLlm([{ role: 'toolResult', toolCallId: op, toolName: 'delegate_graph', isError: false, timestamp: 1,
				content: result.content, details: result.details }]);
		};
		const identity = { runId, operationId, attemptKey };
		const name = `failure-${operationId}.json`;
		store.retainRunEvidence(runId, name, JSON.stringify(identity));
		const baseline = await input();
		assert.match(JSON.stringify(baseline), /cause unknown; inspect the retained outcome; private evidence:/);
		writeFileSync(join(dir, 'evidence', runId, name), JSON.stringify({ ...identity, vmFailure: 'verification.guest-rejected',
			vmDiagnostic: { version: 1, guest: null, secondary: 'journal.ambiguous-launch' } }));
		assert.match(renderStatus(store, runId), /secondary: recovery refused/);
		assert.deepEqual(await input(), baseline);
		writeFileSync(join(dir, 'evidence', runId, name), JSON.stringify({ ...identity, vmFailure: 'verification.guest-rejected', proposalDiagnostic: mixedProposal(attemptKey) }));
		assert.match(renderStatus(store, runId), /Earlier history/);
		assert.deepEqual(await input(), baseline);
		const invalid = { ...identity, vmFailure: 'proposal.invalid' };
		const path = join(dir, 'evidence', runId, name);
		writeFileSync(path, JSON.stringify(invalid));
		const coarse = JSON.stringify(await input());
		writeFileSync(path, JSON.stringify({ ...invalid, proposalDiagnostic: mixedProposal(attemptKey) }));
		assert.match(renderStatus(store, runId), /Invalid provider proposal[\s\S]*Call 4/);
		assert.equal(JSON.stringify(await input()), coarse);
	});
}

test("agent list opens on registered dispatch only", async t => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-open-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	try {
		const privateRunDir = join(dir, "runs", "delegate-graph-herdr-private-run"); mkdirSync(privateRunDir, { recursive: true });
		delete process.env.HERDR_ENV;
		process.env.PI_WAVE_VM_IMAGES = dir;
		let startBehaviour: "register" | "preflight" = "preflight";
		let planned: ReturnType<typeof createHeadlessAcpxAttemptIdentity> | null = null;
		const tool = await harnessWith(dir, async (_command, args) => {
			if (args.includes("init")) return { code: 0, stdout: `${privateRunDir}\n`, stderr: "", killed: false };
			if (args.includes("start")) {
				if (startBehaviour === "preflight") return { code: 1, stdout: "", stderr: "worker preflight: fixture has no credential\n", killed: false };
				const identity = planned!;
				const attemptDir = join(privateRunDir, "acpx", "worker-1"); mkdirSync(join(attemptDir, "runtime-output"), { recursive: true });
				const cancel = join(attemptDir, "cancel-acpx.sh"); writeFileSync(cancel, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
				return { code: 0, stdout: JSON.stringify({ agent: "worker-1", "acpx-session": identity.sessionName, "acp-agent": "pi", "acpx-attempt-key": identity.attemptKey, "agentfs-session": identity.sessionName, "agentfs-db": join(attemptDir, "vm.db"), "acpx-cancel-script": cancel }), stderr: "", killed: false };
			}
			throw new Error(`unexpected execution: ${args.join(" ")}`);
		});
		const tui = fakeTui("tui", dir);
		const init = parsed(await tool.execute("init", { op: "init", story: "list", graph: "research", task: "Investigate", modelPolicy: { kind: "model", model: "fixture/local", reason: "fixture" } }, undefined, () => {}, tui.ctx));
		assert.equal(init.error, undefined, JSON.stringify(init));
		const runId: string = init.state.runId; const operation = init.next.operations[0];
		assert.deepEqual(tui.widgets, [], "graph initialization opens nothing");

		const blocked = parsed(await tool.execute("dispatch", { op: "dispatch", runId, operationId: operation.id, transport: "headless" }, undefined, () => {}, tui.ctx));
		assert.equal(blocked.dispatched, false, JSON.stringify(blocked)); assert.equal(blocked.blocked, "preflight");
		assert.deepEqual(tui.widgets, [], "a failed dispatch opens nothing");
		assert.equal(agentListState().entries.length, 0);

		startBehaviour = "register";
		const retried = blocked.operation; // the fenced replacement operation after the preflight block
		const deadline = Date.parse(retried.retry_not_before);
		t.mock.timers.enable({ apis: ["Date"], now: deadline - 1 });
		const early = parsed(await tool.execute("dispatch", { op: "dispatch", runId, operationId: retried.id, transport: "headless" }, undefined, () => {}, tui.ctx));
		assert.match(early.error, /retry not ready/);
		t.mock.timers.tick(1);
		planned = createHeadlessAcpxAttemptIdentity({ runId, operationId: retried.id, role: "thinker", modelAttempt: retried.model_attempt, transientAttempt: retried.transient_attempts, selectedModel: "fixture/local", agent: "pi" });
		const events: string[] = [];
		const dispatched = parsed(await tool.execute("dispatch", { op: "dispatch", runId, operationId: retried.id, transport: "headless" }, undefined, (u: unknown) => events.push(parsed(u).kind as string), tui.ctx));
		assert.equal(dispatched.error, undefined, JSON.stringify(dispatched));
		t.mock.timers.reset();
		assert.ok(events.includes("runtime_attempt_registered"));
		assert.equal(agentListState().open, true);
		assert.deepEqual(agentListState().entries.map((e) => [e.number, e.attemptKey]), [[1, planned.attemptKey]]);
		assert.match(tui.last()![0]!, /^agents \(1\) \| keys: Enter opens the running worker or focuses the list, up\/down move, number then Enter opens by number, s shows or hides settled, r refresh, q close, Esc cancels the run's workers$/);
		// The compact row prioritizes the missing milestone over the separate stream status.
		const key = planned.attemptKey;
		await until(() => liveViewFor(key)?.note === LIVE_VIEW_UNAVAILABLE);
		assert.equal(liveViewFor(key)?.note, LIVE_VIEW_UNAVAILABLE);
		assert.match(tui.last()![1]!, /^1\. (?:telemetry unavailable|not_yet_reported) \| worker-1 \| thinker_split \| Running \| local/);
		assert.doesNotMatch(tui.last()![1]!, /runtime-output|\.ndjson/);
	} finally { process.env = originalEnv; }
});

test("a dedicated viewer leaves the inline list available on demand", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-viewer-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const { runId, operationId } = newRun(store, "viewer");
	const { attemptKey } = registerWorker(store, dir, runId, operationId, "worker-viewer", { transport: "headless" });
	noteRegisteredAttempt(store, tui.ctx, { attemptKey, runId, operationId }, 60, actions, false);
	assert.equal(agentListState().open, false);
	assert.equal(agentListState().entries[0]?.attemptKey, attemptKey);
	assert.equal(reopenAgentList(store, tui.ctx, 60, actions), true);
	assert.equal(agentListState().open, true);
});

test("US-007: watch formats the shared projection summary with work detail for a headless worker", () => {
	const dir = mkdtempSync(join(tmpdir(), "watch-work-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const { runId, operationId } = newRun(store, "watch-work");
	const operation = store.getOperation(operationId);
	const name = "worker-work";
	const runDir = join(dir, "runs", "delegate-graph-herdr-watch-work");
	const attemptDir = join(runDir, "acpx", name); mkdirSync(attemptDir, { recursive: true });
	const cancelScript = join(attemptDir, "cancel-acpx.sh"); writeFileSync(cancelScript, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: roleOf(operation.node), modelAttempt: operation.model_attempt, transientAttempt: operation.transient_attempts, selectedModel: "openai-codex/gpt-5.6-sol", agent: "codex" });
	const agentId = store.registerAgent({ runId, runDirectory: runDir, name, node: operation.node, role: roleOf(operation.node), transport: "headless", selectedModel: "openai-codex/gpt-5.6-sol", modelAttempt: operation.model_attempt, acpAgent: "codex", acpxRecordId: identity.sessionName, acpxSessionId: identity.sessionName, acpxState: "alive", acpxAttemptKey: identity.attemptKey, agentFsSessionId: identity.agentFsSession, agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: cancelScript, currentTask: operation.task });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest, agentId });
	const attemptKey = identity.attemptKey;
	const attempt = createHash("sha256").update(attemptKey).digest("hex");
	const NOW = Date.now();
	const realNow = Date.now;
	Date.now = () => NOW;
	try {
		writeFileSync(join(attemptDir, "vm-progress.json"), JSON.stringify({ attempt, sequence: 4, phase: "provider", at: NOW - 5000, calls: 2, snapshot: "indexed", reads: 8, repeats: 1, correction: true, reason: "syntax" }), { mode: 0o600 });
		writeFileSync(join(attemptDir, "vm-work.json"), JSON.stringify({ version: 1, attempt, sequence: 4, inspection: "v2", lastWork: { at: NOW - 3000, kind: "content_changed" }, active: null, tools: { workspaceEdit: { started: 2, ok: 2, blocked: 0, failed: 0, replayed: 0 } }, remaining: { readBytes: null, repositoryBytes: null, checks: 3, milliseconds: null, providerCalls: 5, outputTokens: null }, repeat: { kind: "none", consecutive: 0, since: null }, adaptive: null }), { mode: 0o600 });
		const agent = store.agents(runId).find(a => a.acpx_attempt_key === attemptKey);
		const view = projectWorkerProgress(progressFactsFor(agent, store.runtimeAttempt(attemptKey), false), NOW);
		assert.ok(view.work, "the work detail joined");
		assert.match(view.summary, /work 3s ago/);
		assert.equal(watchRun(store, runId).agents[0].lastActivity, view.summary, "watch formats the shared projection summary");
	} finally { Date.now = realNow; store.close(); }
});

test("registered attempts append without renumbering or replacing selection", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-append-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const a = newRun(store, "first"); const b = newRun(store, "second");
	const first = registerWorker(store, dir, a.runId, a.operationId, "worker-a");
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: first.attemptKey, runId: a.runId, operationId: a.operationId }, 60, actions);
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: first.attemptKey, runId: a.runId, operationId: a.operationId }, 60, actions);
	assert.equal(agentListState().entries.length, 1, "a duplicate acknowledgement adds no row");
	select(tui, 1);
	assert.equal(agentListState().selected, 1);
	assert.match(tui.last()![0]!, /^agent 1: worker-a \|/);
	const second = registerWorker(store, dir, b.runId, b.operationId, "worker-b");
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: second.attemptKey, runId: b.runId, operationId: b.operationId }, 60, actions);
	assert.deepEqual(agentListState().entries.map((e) => [e.number, e.runId]), [[1, a.runId], [2, b.runId]], "another run's worker appends with the next number");
	assert.equal(agentListState().selected, 1, "a new worker does not replace the selected details");
	assert.match(tui.last()![0]!, /^agent 1: worker-a \|/);
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.match(tui.last()![1]!, /^1\. worker-a \|/); assert.match(tui.last()![2]!, /^2\. worker-b \|/);
	store.close();
});

test("automatic agent list is TUI only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-headless-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const run = newRun(store, "headless");
	const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-h");
	const headless = fakeTui("headless");
	noteRegisteredAttempt(store, headless.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
	assert.deepEqual(headless.widgets, []); assert.equal(headless.unsubscribed, 0); assert.equal(agentListState().open, false); assert.equal(agentListState().entries.length, 0);
	assert.throws(() => headless.input("1"), /no terminal input handler/);
	store.close();
});

test("number selection shows attempt-bound live and retained details", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-detail-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const run = newRun(store, "detail");
	setPaneReaderForTests(stubPaneReader);
	const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-d", { transport: "herdr" });
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
	select(tui, 1);
	let view = tui.last()!;
	assert.match(view[0]!, /^agent 1: worker-d \| keys: q back to list, r refresh, Esc cancels the run's workers$/);
	assert.match(view[1]!, new RegExp(`^run ${run.runId} \\(active\\) \\| operation ${run.operationId}$`));
	assert.match(view[2]!, /^node thinker_split \| role thinker \| transport herdr \| model openai-codex\/gpt-5\.6-sol$/);
	assert.match(view[3]!, /^process Running \| acceptance unavailable$/);
	assert.equal(view[4], "run=active | blocker=unknown | summary=none");
	assert.match(view[5]!, /^task: /);
	assert.ok(view.includes("  (the worker's pane could not be read)"), view.join("\n"));
	assert.ok(view.includes("  (no answer yet: the worker is still running)"), view.join("\n"));
	// The capture file exists and carries different text; the detail view must show the pane, not the file.
	writeFileSync(join(worker.attemptDir, "runtime-output", "worker.stdout.ndjson"), `${streamLine("FILE ONLY: never displayed")}\n`, { mode: 0o600 });
	panes.set(worker.paneId!, "Reading the corpus\nDrafting the answer\n");
	assert.deepEqual(tui.input("r"), { consume: true });
	view = tui.last()!;
	assert.ok(view.some((line) => line.includes("Reading the corpus")) && view.some((line) => line.includes("Drafting the answer")), view.join("\n"));
	assert.equal(view.join("\n").includes("FILE ONLY"), false, "the capture file is never a display source");
	rmSync(join(worker.attemptDir, "runtime-output", "worker.stdout.ndjson"));
	assert.deepEqual(tui.input("r"), { consume: true });
	assert.ok(tui.last()!.some((line) => line.includes("Drafting the answer")), "deleting the capture file changes nothing the operator sees");
	const answer = store.retainRuntimeContent(Buffer.from("The corpus says: forty-two.\nSecond line.\n"));
	store.settleRuntimeAttempt({ attemptKey: worker.attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "research", answer, sources: [] }, observation: { sessionId: worker.identity.sessionName, requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null } });
	assert.deepEqual(tui.input("r"), { consume: true });
	view = tui.last()!;
	assert.match(view[3]!, /^process Saved — awaiting decision \| acceptance pending$/);
	assert.ok(view.includes("  The corpus says: forty-two.") && view.includes("  Second line."), view.join("\n"));
	const detail = attemptDetail(store, agentListState().entries[0]!);
	assert.equal(detail.answer, "The corpus says: forty-two.\nSecond line.\n");
	assert.equal(detail.answerNote, null);
	store.close();
});

test("a retained answer larger than the preview limit still renders as a bounded prefix", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-long-answer-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const run = newRun(store, "long-answer");
	setPaneReaderForTests(stubPaneReader);
	const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-long", { transport: "herdr" });
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
	panes.set(worker.paneId!, "Still streaming\n");
	// 4 KiB of ASCII, then a multi-byte character straddling the 4096-byte boundary, then far more text.
	const body = `${"x".repeat(4095)}\u00e9${"y\n".repeat(8000)}VERDICT: PASS\n`;
	const answer = store.retainRuntimeContent(Buffer.from(body));
	store.settleRuntimeAttempt({ attemptKey: worker.attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "research", answer, sources: [] }, observation: { sessionId: worker.identity.sessionName, requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null } });
	select(tui, 1);
	const view = tui.last()!;
	assert.match(view[0]!, /^agent 1: worker-long \| keys: /, "the detail view renders instead of the details-unavailable fallback");
	assert.ok(view.some((line) => line.includes("Still streaming")), view.join("\n"));
	assert.ok(view.includes(`  (showing the first 4096 of ${answer.bytes} bytes)`), view.join("\n"));
	const detail = attemptDetail(store, agentListState().entries[0]!);
	assert.equal(detail.answer, "x".repeat(4095), "a multi-byte character cut at the limit is dropped, not rendered as a replacement character");
	store.close();
});

test("settled and superseded entries retain their own details", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-superseded-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const run = newRun(store, "superseded");
	const first = registerWorker(store, dir, run.runId, run.operationId, "worker-1");
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: first.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
	store.settleRuntimeAttempt({ attemptKey: first.attemptKey, outcome: { kind: "failed", exitCode: 1, error: "fixture failure" } });
	assert.deepEqual(tui.input("r"), { consume: true });
	assert.match(tui.last()![1]!, /^1\. worker-1 \| thinker_split \| Failed \| .*worker exit code 1 \| cause unknown.*attempt=/, "an unresolved failure stays visible");
	const parked = store.retryRuntimeAttempt({ runId: run.runId, operationId: run.operationId });
	const retry = parked.state.status === "active" ? parked : store.retryRuntimeAttempt({ runId: run.runId, operationId: run.operationId, approved: true });
	const second = registerWorker(store, dir, run.runId, retry.operation.id, "worker-2", { transientAttempt: retry.operation.transient_attempts });
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: second.attemptKey, runId: run.runId, operationId: retry.operation.id }, 60, actions);
	assert.deepEqual(agentListState().entries.map((e) => e.number), [1, 2]);
	assert.equal(tui.last()![2], "settled (1): 1 | s shows them", "supersession folds the failure into the summary");
	assert.deepEqual(tui.input("s"), { consume: true });
	assert.match(tui.last()![1]!, /^1\. worker-1 \| thinker_split \| Superseded \|/);
	assert.match(tui.last()![2]!, /^2\. worker-2 \| thinker_split \| Running \|/);
	select(tui, 1);
	const view = tui.last()!;
	assert.match(view[0]!, /^agent 1: worker-1 \|/);
	assert.match(view[3]!, /^process Superseded \| acceptance unavailable$/);
	assert.ok(view.includes("  (no retained answer for this attempt)"), view.join("\n"));
	assert.equal(view.join("\n").includes("worker-2"), false, "the superseded entry never borrows the replacement's identity");
	store.close();
});

test("missing Herdr agent cannot prevent detail inspection or mutate a run", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-herdr-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	try {
		const executed: string[][] = [];
		await harnessWith(dir, async (command, args) => { executed.push([command, ...args]); return { code: 1, stdout: "", stderr: "agent_not_found", killed: false }; });
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		const tui = fakeTui();
		const run = newRun(store, "herdr");
		const worker = registerWorker(store, dir, run.runId, run.operationId, "dg_run-5052_thinker_d9c14f15", { transport: "herdr" });
		const before = snapshot(store, run.runId);
		noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
		select(tui, 1);
		const view = tui.last()!;
		assert.match(view[0]!, /^agent 1: dg_run-5052_thinker_d9c14f15 \|/);
		assert.match(view[2]!, /transport herdr/);
		assert.deepEqual(executed, [], "selection runs no Herdr focus or cancel command");
		assert.equal(tui.notices.some((n) => /agent_not_found/.test(n)), false);
		assert.equal(snapshot(store, run.runId), before, "selection mutates nothing");
		store.close();
	} finally { process.env = originalEnv; }
});

test("multi-digit selection addresses the displayed attempt", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-digits-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	for (let index = 1; index <= 12; index += 1) {
		const run = newRun(store, `many-${index}`);
		const worker = registerWorker(store, dir, run.runId, run.operationId, `worker-${index}`);
		noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
	}
	assert.equal(tui.last()!.length, 13);
	assert.match(tui.last()![12]!, /^12\. worker-12 \|/);
	assert.deepEqual(tui.input("1"), { consume: true });
	assert.match(tui.last()!.at(-1)!, /^selecting: 1_ \(Enter opens, Esc clears\)$/, "the pending digit is shown");
	assert.deepEqual(tui.input("2"), { consume: true });
	assert.match(tui.last()!.at(-1)!, /^selecting: 12_/);
	assert.deepEqual(tui.input(ENTER), { consume: true });
	assert.equal(agentListState().selected, 12);
	assert.match(tui.last()![0]!, /^agent 12: worker-12 \|/);
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.deepEqual(tui.input("1"), { consume: true });
	assert.deepEqual(tui.input(ESCAPE), { consume: true }, "Escape clears a pending entry first");
	assert.equal(agentListState().pending, ""); assert.equal(agentListState().open, true);
	assert.deepEqual(tui.input("9"), { consume: true }); assert.deepEqual(tui.input("9"), { consume: true }); assert.deepEqual(tui.input(ENTER), { consume: true });
	assert.match(tui.notices.at(-1)!, /^no agent 99 in the list$/);
	assert.equal(tui.input("x"), undefined, "other keys pass through");
	// A message being composed keeps every key: the list opened unprompted and must not mangle typed commands.
	tui.editorText = "/graph log run_5917";
	for (const data of ["5", "r", "q", ENTER, ESCAPE]) assert.equal(tui.input(data), undefined, `${JSON.stringify(data)} reaches the editor while it holds text`);
	assert.equal(agentListState().open, true); assert.equal(agentListState().pending, "");
	tui.editorText = "";
	assert.deepEqual(tui.input("q"), { consume: true });
	store.close();
});

test("agent list navigation and closing are read-only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-close-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const run = newRun(store, "close");
	const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-c");
	const before = snapshot(store, run.runId);
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
	assert.equal(agentListState().timerActive, true);
	select(tui, 1);
	assert.deepEqual(tui.input("r"), { consume: true }); assert.match(tui.last()![0]!, /^agent 1:/);
	assert.deepEqual(tui.input("q"), { consume: true }); assert.match(tui.last()![0]!, /^agents \(1\)/, "q returns from detail to the list");
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.equal(tui.last(), undefined, "closing removes the widget"); assert.equal(tui.unsubscribed, 1); assert.equal(agentListState().open, false); assert.equal(agentListState().timerActive, false);
	assert.match(tui.notices.at(-1)!, /closed by operator/);
	const drawn = tui.widgets.length;
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(tui.widgets.length, drawn, "no redraw after close");
	assert.equal(agentListState().entries.length, 1, "entries and numbers survive a close");
	const other = newRun(store, "close-2");
	const later = registerWorker(store, dir, other.runId, other.operationId, "worker-c2");
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: later.attemptKey, runId: other.runId, operationId: other.operationId }, 60, actions);
	assert.equal(agentListState().open, true, "a later successful worker start reopens the list");
	assert.match(tui.last()![2]!, /^2\. worker-c2 \|/);
	assert.equal(snapshot(store, run.runId), before);
	store.close();
});

test("follow command aliases preserve one-shot status", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-alias-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	process.env.PI_GRAPH_WATCH_INTERVAL_MS = "60";
	try {
		const tool = await harnessWith(dir, async () => { throw new Error("no delegate execution expected"); });
		const graph = commands.get("graph")!;
		const init = parsed(await tool.execute("init", { op: "init", story: "alias", graph: "research", task: "Investigate", modelPolicy: { kind: "model", model: "openai-codex/gpt-5.6-sol", reason: "fixture" } }, undefined, () => {}, {} as ExtensionContext));
		const runId: string = init.state.runId;
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		const widgets: (string[] | undefined)[] = []; const notices: string[] = []; let unsubscribed = 0;
		const ctx = { mode: "tui", ui: { notify: (m: string) => notices.push(m), setWidget: (_k: string, c: string[] | undefined) => widgets.push(c), onTerminalInput: () => () => { unsubscribed += 1; } } } as unknown as ExtensionContext;
		await graph.handler(`status ${runId}`, ctx);
		assert.equal(notices.at(-1), renderStatus(store, runId)); assert.deepEqual(widgets, [], "bare status stays a one-shot notification");
		const progress: Record<string, unknown>[] = [];
		const status = (await tool.execute("status", { op: "status", runId }, undefined, (u: unknown) => progress.push(parsed(u)), ctx)) as { content: { text: string }[] };
		assert.ok(status.content[0]!.text.includes(runId)); assert.deepEqual(widgets, [], "op=status keeps its one-shot contract"); assert.equal(progress.at(-1)?.kind, "status");
		await graph.handler(`status --follow ${runId}`, ctx);
		assert.match(widgets.at(-1)![0]!, new RegExp(`^watch ${runId} \\|`), "status --follow <runId> opens the follow view");
		await graph.handler(`status ${runId} --follow`, ctx);
		assert.match(widgets.at(-1)![0]!, new RegExp(`^watch ${runId} \\|`), "status <runId> --follow opens the follow view");
		assert.equal(unsubscribed, 1, "the second follow replaced the first");
		await graph.handler(`watch ${runId} --follow`, ctx);
		assert.match(widgets.at(-1)![0]!, new RegExp(`^watch ${runId} \\|`));
		store.close();
	} finally { process.env = originalEnv; }
});

test("agent list refresh resources follow view lifetime", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-timer-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	try {
		await harnessWith(dir, async () => { throw new Error("no delegate execution expected"); });
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		const tui = fakeTui();
		const run = newRun(store, "timer");
		const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-t");
		noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 40, actions);
		const drawn = tui.widgets.length;
		await new Promise((resolve) => setTimeout(resolve, 130));
		assert.ok(tui.widgets.length > drawn, "the list redraws while a tracked worker runs");
		store.settleRuntimeAttempt({ attemptKey: worker.attemptKey, outcome: { kind: "exited", exitCode: 0 } });
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(agentListState().timerActive, false, "automatic redraw stops when nothing tracked is running");
		const idle = tui.widgets.length;
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(tui.widgets.length, idle);
		select(tui, 1);
		assert.match(tui.last()![3]!, /^process Failed \| acceptance unavailable$/, "exit without a candidate is a failure, still manually accessible");
		const shutdown = lifecycle.get("session_shutdown");
		assert.ok(shutdown, "the extension closes its views on session shutdown");
		shutdown!({}, tui.ctx);
		assert.equal(agentListState().open, false); assert.equal(tui.unsubscribed, 1); assert.equal(tui.last(), undefined);
		store.close();
	} finally { process.env = originalEnv; }
});


// ---------------------------------------------------------------------------------------------------------
// Escape cancels the run's workers after confirmation (see product.md, cancellation).
// ---------------------------------------------------------------------------------------------------------

/** A structured-cancel executor double: the cancel script of a registered worker answers as acpx-cancel.ts would. */
function cancelExecutor(known: Map<string, Registered>, behaviour: (worker: Registered) => "ok" | "fail"): { exec: Exec; calls: string[] } {
	const calls: string[] = [];
	const exec: Exec = async (command) => {
		const worker = known.get(command);
		if (!worker) throw new Error(`unexpected execution: ${command}`);
		calls.push(command);
		if (behaviour(worker) === "fail") return { code: 1, stdout: "", stderr: "acpx cancel timed out", killed: false };
		return { code: 0, stdout: `${JSON.stringify({ action: "cancel_attempt", sessionName: worker.identity.sessionName, recordId: worker.identity.sessionName, attemptKey: worker.attemptKey, cancelled: true, structuredCancelled: true, closed: true, noSession: true })}\n`, stderr: "", killed: false };
	};
	return { exec, calls };
}

for (const via of ["tool", "ui"]) for (const fixture of ["parallel", "blocked"]) test(`${via} cancels the ${fixture} run without touching a neighbour`, async () => {
	const dir = mkdtempSync(join(tmpdir(), "cancel-parity-")); dirs.push(dir);
	const saved = { ...process.env };
	const { tryCollectionLock } = await import("../lib/collection-lock.ts");
	const unlocked: string[] = [];
	const known = new Map<string, Registered>(); const cancel = cancelExecutor(known, worker => {
		const release = tryCollectionLock(join(dir, "graph.db"), worker.attemptKey);
		release?.();
		if (release) unlocked.push(worker.attemptKey);
		return "ok";
	});
	const tabs: { tab_id: string; label: string }[] = []; const closed: string[] = [];
	const exec: Exec = async (cmd, args) => {
		if (cmd !== "herdr") return cancel.exec(cmd, args);
		if (args[1] === "close") closed.push(args[2]);
		return { code: 0, stdout: JSON.stringify({ tabs }), stderr: "", killed: false };
	};
	try {
		const tool = await harnessWith(dir, exec);
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		try {
			const other = newRun(store, "keep"); registerWorker(store, dir, other.runId, other.operationId, "keep");
			const keep = snapshot(store, other.runId);
			const { runId } = store.initRun("stop", "build", "Implement", store.policy(other.runId));
			const plan = store.next(runId).operations[0]; const planner = registerWorker(store, dir, runId, plan.id, "planner");
			const answer = store.retainRuntimeContent(Buffer.from("plan"));
			store.settleRuntimeAttempt({ attemptKey: planner.attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "research", answer, sources: [] } });
			store.decideRuntimeCandidate({ attemptKey: planner.attemptKey, decision: "accepted", reason: "fixture", verdict: "PASS", payload: { slices: ["a", "b", "c"].map(id => ({ id, name: id, task: id, ownedPaths: [id] })) } });
			const ops = store.next(runId).operations;
			if (fixture === "parallel") {
				for (const [i, op] of ops.slice(0, 2).entries()) {
					const name = `worker-${i}`;
					const worker = registerWorker(store, dir, runId, op.id, name, { transport: i === 0 ? "herdr" : "headless" });
					known.set(join(worker.attemptDir, "cancel-acpx.sh"), worker);
				}
				tabs.push({ tab_id: "w1:t9", label: `${runId}-worker` }, { tab_id: "w1:t8", label: `${other.runId}-keep` });
			} else {
				const db = new Database(join(dir, "graph.db"));
				try {
					db.query("UPDATE operations SET node='review', status='completed',verdict='FAIL' WHERE run_id=? AND status='pending'").run(runId);
					db.query("UPDATE state SET current_node='review',status='blocked' WHERE run_id=?").run(runId);
					db.query("UPDATE runs SET status='blocked' WHERE id=?").run(runId);
				} finally { db.close(); }
			}
			if (via === "tool") {
				const r = parsed(await tool.execute("cancel", { op: "cancel", runId, operationId: ops[0].id, reason: "fixture stop" }, undefined, () => {}, {} as ExtensionContext));
				assert.equal(r.status, "cancelled", r.error);
			} else {
				const tui = fakeTui();
				const pi = { exec } as unknown as ExtensionAPI;
				noteRegisteredAttempt(store, tui.ctx, { attemptKey: planner.attemptKey, runId, operationId: plan.id }, 60, { cancelRun: id => cancelRunWorkers(store, pi, id) });
				tui.input(ESCAPE); tui.input(ENTER); await until(() => tui.notices.some(m => m.includes(`${runId} cancelled:`)));
			}
			assert.equal(store.getRun(runId).status, "cancelled"); assert.equal(store.getState(runId).status, "cancelled");
			assert.deepEqual(store.operations(runId, true).map(o => [o.status, o.verdict]), ops.map(() => fixture === "parallel" ? ["cancelled", null] : ["completed", "FAIL"]));
			assert.ok(store.agents(runId).every(a => a.status !== "running")); assert.equal(snapshot(store, other.runId), keep);
			assert.deepEqual(closed, fixture === "parallel" ? ["w1:t9"] : []); assert.equal(cancel.calls.length, known.size);
			assert.deepEqual(unlocked, [], "automatic collection must not close a session during cancellation");
			const event = store.events(runId).filter(e => e.type === "run_cancelled"); assert.equal(event.length, 1);
			const payload = JSON.parse(event[0].payload_json); assert.ok(payload.reason); assert.deepEqual(payload.operations.sort(), fixture === "parallel" ? ops.map(o => o.id).sort() : []);
			const repeat = parsed(await tool.execute("cancel", { op: "cancel", runId }, undefined, () => {}, {} as ExtensionContext));
			assert.equal(repeat.status, "cancelled"); assert.equal(store.events(runId).filter(e => e.type === "run_cancelled").length, 1);
		} finally { resetAgentListForTests(); store.close(); }
	} finally { process.env = saved; }
});

test("Escape asks before cancelling and q or a second Escape aborts without touching anything", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-cancel-ask-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const run = newRun(store, "ask");
	const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-ask");
	const before = snapshot(store, run.runId);
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
	assert.match(tui.last()![0]!, /Esc cancels the run's workers$/, "the key legend names the cancel key");
	assert.deepEqual(tui.input(ESCAPE), { consume: true });
	assert.deepEqual(agentListState().confirming, { runId: run.runId, names: ["worker-ask"] });
	assert.equal(tui.last()!.at(-1), `cancel run ${run.runId}? 1 running worker: worker-ask | Enter confirms, q or Esc aborts`);
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.equal(agentListState().confirming, null); assert.equal(agentListState().open, true, "q on the prompt aborts the prompt, not the view");
	assert.match(tui.notices.at(-1)!, /cancellation of run .* aborted; nothing was cancelled/);
	assert.deepEqual(tui.input(ESCAPE), { consume: true }); assert.deepEqual(tui.input(ESCAPE), { consume: true });
	assert.equal(agentListState().confirming, null, "a second Escape aborts too");
	assert.deepEqual(cancelRequests, [], "nothing was requested");
	assert.equal(snapshot(store, run.runId), before);
	// Escape inside details asks for that worker's run; digits typed before it are cleared first.
	select(tui, 1);
	assert.deepEqual(tui.input(ESCAPE), { consume: true });
	assert.match(tui.last()![0]!, /^agent 1: worker-ask \|/, "the prompt is shown on top of the details, not instead of them");
	assert.equal(tui.last()!.at(-1), `cancel run ${run.runId}? 1 running worker: worker-ask | Enter confirms, q or Esc aborts`);
	assert.deepEqual(tui.input("q"), { consume: true }); assert.equal(agentListState().selected, 1, "aborting keeps the details open");
	store.close();
});

test("Escape then Enter cancels every running worker of the run in view and only that run", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-cancel-run-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	try {
		const known = new Map<string, Registered>();
		const executor = cancelExecutor(known, () => "ok");
		await harnessWith(dir, executor.exec);
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		const { default: extensionModule } = await import(`../index.ts?cancel-run=${Date.now()}`);
		void extensionModule;
		const tui = fakeTui();
		const a = newRun(store, "keep"); const b = newRun(store, "stop");
		const keep = registerWorker(store, dir, a.runId, a.operationId, "worker-keep"); known.set(join(keep.attemptDir, "cancel-acpx.sh"), keep);
		const stop = registerWorker(store, dir, b.runId, b.operationId, "worker-stop"); known.set(join(stop.attemptDir, "cancel-acpx.sh"), stop);
		const fakePi = { exec: async (command: string, args: string[]) => { const r = await executor.exec(command, args); return { code: r.code, stdout: r.stdout, stderr: r.stderr, killed: false }; } } as unknown as ExtensionAPI;
		const real: AgentListActions = { cancelRun: (runId) => cancelRunWorkers(store, fakePi, runId) };
		noteRegisteredAttempt(store, tui.ctx, { attemptKey: keep.attemptKey, runId: a.runId, operationId: a.operationId }, 60, real);
		noteRegisteredAttempt(store, tui.ctx, { attemptKey: stop.attemptKey, runId: b.runId, operationId: b.operationId }, 60, real);
		// Nothing selected: the most recently registered run is the one in view.
		assert.deepEqual(tui.input(ESCAPE), { consume: true });
		assert.equal(agentListState().confirming?.runId, b.runId);
		assert.deepEqual(tui.input(ENTER), { consume: true });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(executor.calls, [join(stop.attemptDir, "cancel-acpx.sh")], "only the run in view had its worker's cancel script executed");
		assert.match(tui.notices.at(-1)!, new RegExp(`^run ${b.runId} cancelled: cancelled 1 worker \\(worker-stop\\)$`));
		assert.equal(store.getState(b.runId).status, "cancelled");
		assert.equal(store.getOperation(b.operationId).status, "cancelled");
		assert.deepEqual(store.runtimeAttempt(stop.attemptKey).outcome, { kind: "cancelled", signal: null });
		assert.equal(store.getState(a.runId).status, "active"); assert.equal(store.getOperation(a.operationId).status, "running");
		assert.equal(store.runtimeAttempt(keep.attemptKey).outcome, null);
		assert.equal(agentListState().confirming, null);
		assert.match(tui.last()![1]!, /^1\. worker-keep \| thinker_split \| Running \|/);
		assert.equal(tui.last()![2], "settled (1): 2 | s shows them", "the cancelled worker folds into the settled summary with its number intact");
		assert.deepEqual(tui.input("s"), { consume: true });
		assert.match(tui.last()![2]!, /^2\. worker-stop \| thinker_split \| Cancelled \|/, "the cancelled worker keeps its number");
		assert.deepEqual(tui.input("s"), { consume: true });
		assert.deepEqual(tui.input(ESCAPE), { consume: true });
		assert.match(tui.notices.at(-1)!, new RegExp(`^run ${b.runId} has no running workers to cancel$`), "a cancelled run has nothing left to cancel");
		// Selecting the other run's worker targets that run.
		select(tui, 1);
		assert.deepEqual(tui.input(ESCAPE), { consume: true });
		assert.equal(agentListState().confirming?.runId, a.runId);
		assert.deepEqual(tui.input("q"), { consume: true });
		assert.equal(store.getState(a.runId).status, "active");
		store.close();
	} finally { process.env = originalEnv; }
});

test("a worker that cannot be confirmed stopped is named, and the run is still recorded cancelled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-cancel-fail-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const known = new Map<string, Registered>();
	const executor = cancelExecutor(known, () => "fail");
	const tui = fakeTui();
	const run = newRun(store, "stubborn");
	const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-stubborn"); known.set(join(worker.attemptDir, "cancel-acpx.sh"), worker);
	const fakePi = { exec: async (command: string, args: string[]) => { const r = await executor.exec(command, args); return { code: r.code, stdout: r.stdout, stderr: r.stderr, killed: false }; } } as unknown as ExtensionAPI;
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, { cancelRun: (runId) => cancelRunWorkers(store, fakePi, runId) });
	assert.deepEqual(tui.input(ESCAPE), { consume: true }); assert.deepEqual(tui.input(ENTER), { consume: true });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.match(tui.notices.at(-1)!, /^run .* cancelled: cancelled 0 workers; 1 could not be confirmed stopped: worker-stubborn \(acpx cancel timed out\)$/);
	assert.equal(store.getState(run.runId).status, "cancelled");
	assert.equal(store.getOperation(run.operationId).status, "cancelled");
	assert.match(String(store.getOperation(run.operationId).last_error), /worker-stubborn could not be confirmed stopped/);
	assert.equal(store.runtimeAttempt(worker.attemptKey).outcome, null, "an unconfirmed stop does not fabricate a cancelled outcome");
	store.close();
});

test("the follow view cancels its run through the same confirmation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "follow-cancel-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	process.env.PI_GRAPH_WATCH_INTERVAL_MS = "60";
	try {
		const known = new Map<string, Registered>();
		const executor = cancelExecutor(known, () => "ok");
		const tool = await harnessWith(dir, executor.exec);
		const graph = commands.get("graph")!;
		const init = parsed(await tool.execute("init", { op: "init", story: "follow-cancel", graph: "research", task: "Investigate", modelPolicy: { kind: "model", model: "openai-codex/gpt-5.6-sol", reason: "fixture" } }, undefined, () => {}, {} as ExtensionContext));
		const runId: string = init.state.runId; const operationId: string = init.next.operations[0].id;
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		const worker = registerWorker(store, dir, runId, operationId, "worker-f"); known.set(join(worker.attemptDir, "cancel-acpx.sh"), worker);
		const widgets: (string[] | undefined)[] = []; const notices: string[] = []; let handler: ((data: string) => unknown) | null = null;
		const ctx = { mode: "tui", ui: { getEditorText: () => "", notify: (m: string) => notices.push(m), setWidget: (_k: string, c: string[] | undefined) => widgets.push(c), onTerminalInput: (h: (data: string) => unknown) => { handler = h; return () => {}; } } } as unknown as ExtensionContext;
		await graph.handler(`watch ${runId} --follow`, ctx);
		assert.match(widgets.at(-1)![0]!, /Esc cancels the run's workers$/);
		assert.deepEqual(handler!(ESCAPE), { consume: true });
		assert.equal(widgets.at(-1)!.at(-1), `cancel run ${runId}? 1 running worker: worker-f | Enter confirms, q or Esc aborts`);
		assert.deepEqual(handler!("q"), { consume: true });
		assert.match(notices.at(-1)!, /aborted; nothing was cancelled/); assert.deepEqual(executor.calls, []);
		assert.deepEqual(handler!(ESCAPE), { consume: true }); assert.deepEqual(handler!(ENTER), { consume: true });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(executor.calls, [join(worker.attemptDir, "cancel-acpx.sh")]);
		assert.match(notices.at(-1)!, new RegExp(`^run ${runId} cancelled: cancelled 1 worker \\(worker-f\\)$`));
		assert.equal(store.getState(runId).status, "cancelled");
		assert.match(widgets.at(-1)![1]!, /^\(run is cancelled; nothing is running\)$/, "the overview redraws to the cancelled run");
		assert.deepEqual(handler!("q"), { consume: true });
		store.close();
	} finally { process.env = originalEnv; }
});

test("settled rows collapse into a summary and stay selectable by number", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-collapse-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const runs = [newRun(store, "c1"), newRun(store, "c2"), newRun(store, "c3")];
	const workers = runs.map((run, index) => registerWorker(store, dir, run.runId, run.operationId, `worker-${index + 1}`));
	workers.forEach((worker, index) => noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: runs[index]!.runId, operationId: runs[index]!.operationId }, 60, actions));
	assert.equal(tui.last()!.length, 4, "three running rows, no summary");
	store.settleRuntimeAttempt({ attemptKey: workers[0]!.attemptKey, outcome: { kind: "cancelled", signal: null } });
	store.settleRuntimeAttempt({ attemptKey: workers[2]!.attemptKey, outcome: { kind: "cancelled", signal: null } });
	assert.deepEqual(tui.input("r"), { consume: true });
	assert.equal(tui.last()!.length, 3, "one running row plus one summary line");
	assert.equal(tui.last()![2], "settled (2): 1, 3 | s shows them", "settled workers fold into one line naming their numbers");
	assert.match(tui.last()![1]!, /^2\. worker-2 \| thinker_split \| Running \|/, "the running worker keeps its own number");
	select(tui, 3);
	assert.match(tui.last()![0]!, /^agent 3: worker-3 \|/, "a collapsed number still opens its details");
	assert.match(tui.last()![3]!, /^process Cancelled \| acceptance unavailable$/);
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.deepEqual(tui.input("s"), { consume: true });
	assert.equal(agentListState().showSettled, true);
	assert.match(tui.last()![1]!, /^1\. worker-1 \| thinker_split \| Cancelled \|/);
	assert.match(tui.last()![2]!, /^2\. worker-2 \| thinker_split \| Running \|/);
	assert.match(tui.last()![3]!, /^3\. worker-3 \| thinker_split \| Cancelled \|/, "shown settled rows keep their original order and numbers");
	assert.equal(tui.last()!.some((line) => line.startsWith("settled (")), false, "no summary while settled rows are shown");
	assert.deepEqual(tui.input("s"), { consume: true });
	assert.equal(tui.last()!.at(-1), "settled (2): 1, 3 | s shows them");
	store.close();
});

const UP = "\u001b[A";
const DOWN = "\u001b[B";

test("Enter alone opens the only running worker, and reports when none is running", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-enter-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const runs = [newRun(store, "e1"), newRun(store, "e2")];
	const workers = runs.map((run, index) => registerWorker(store, dir, run.runId, run.operationId, `worker-${index + 1}`));
	workers.forEach((worker, index) => noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: runs[index]!.runId, operationId: runs[index]!.operationId }, 60, actions));
	store.settleRuntimeAttempt({ attemptKey: workers[0]!.attemptKey, outcome: { kind: "exited", exitCode: 0 } });
	assert.deepEqual(tui.input(ENTER), { consume: true });
	assert.match(tui.last()![0]!, /^agent 2: worker-2 \|/, "the sole running worker opens without a number, whatever its number is");
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.equal(agentListState().cursor, null, "opening the sole worker leaves the list unfocused");
	store.settleRuntimeAttempt({ attemptKey: workers[1]!.attemptKey, outcome: { kind: "exited", exitCode: 0 } });
	assert.deepEqual(tui.input(ENTER), { consume: true });
	assert.match(tui.notices.at(-1)!, /^no running worker to open; type a settled worker's number/);
	assert.equal(agentListState().selected, null);
	store.close();
});

test("Enter with several running workers focuses the list and the arrows choose", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-arrows-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const runs = [newRun(store, "a1"), newRun(store, "a2"), newRun(store, "a3")];
	const workers = runs.map((run, index) => registerWorker(store, dir, run.runId, run.operationId, `worker-${index + 1}`));
	workers.forEach((worker, index) => noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: runs[index]!.runId, operationId: runs[index]!.operationId }, 60, actions));
	assert.equal(tui.input(UP), undefined, "arrows reach the editor while the list is not focused");
	assert.deepEqual(tui.input(ENTER), { consume: true });
	assert.deepEqual(agentListState().cursor, { kind: "row", number: 1 });
	assert.match(tui.last()![0]!, /\| focused: up\/down move, Enter opens, q unfocuses, Esc cancels the run's workers$/, "focus is visible in the header");
	assert.match(tui.last()![1]!, /^\u203a 1\. worker-1 \|/, "the cursor marks the first running row");
	assert.match(tui.last()![2]!, /^  2\. worker-2 \|/);
	assert.deepEqual(tui.input(DOWN), { consume: true });
	assert.match(tui.last()![2]!, /^\u203a 2\. worker-2 \|/);
	assert.deepEqual(tui.input(UP), { consume: true }); assert.deepEqual(tui.input(UP), { consume: true });
	assert.match(tui.last()![1]!, /^\u203a 1\. worker-1 \|/, "the cursor stops at the top");
	assert.deepEqual(tui.input(DOWN), { consume: true });
	assert.deepEqual(tui.input(ENTER), { consume: true });
	assert.match(tui.last()![0]!, /^agent 2: worker-2 \|/, "Enter opens the row under the cursor");
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.deepEqual(agentListState().cursor, { kind: "row", number: 2 }, "leaving details keeps the cursor where it was");
	assert.match(tui.last()![2]!, /^\u203a 2\. worker-2 \|/);
	// The cursor follows the worker: a row above it folding away does not move it.
	store.settleRuntimeAttempt({ attemptKey: workers[0]!.attemptKey, outcome: { kind: "cancelled", signal: null } });
	assert.deepEqual(tui.input("r"), { consume: true });
	assert.match(tui.last()![1]!, /^\u203a 2\. worker-2 \|/, "worker 2 is now the first visible row and still under the cursor");
	assert.match(tui.last()![3]!, /^  settled \(1\): 1 \| s shows them$/);
	assert.deepEqual(tui.input(DOWN), { consume: true }); assert.deepEqual(tui.input(DOWN), { consume: true });
	assert.deepEqual(agentListState().cursor, { kind: "summary" });
	assert.match(tui.last()![3]!, /^\u203a settled \(1\): 1 \| s shows them$/, "the summary line is a cursor stop");
	assert.deepEqual(tui.input(ENTER), { consume: true });
	assert.equal(agentListState().showSettled, true, "Enter on the summary unfolds the settled rows");
	assert.deepEqual(agentListState().cursor, { kind: "row", number: 1 });
	assert.match(tui.last()![1]!, /^\u203a 1\. worker-1 \| thinker_split \| Cancelled \|/);
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.equal(agentListState().cursor, null, "q unfocuses");
	assert.match(tui.last()![0]!, /\| keys: Enter opens the running worker or focuses the list/);
	assert.deepEqual(tui.input("q"), { consume: true });
	assert.equal(agentListState().open, false, "the next q closes");
	store.close();
});

test("the follow view opens the sole running worker on Enter and walks several with the arrows", async () => {
	const dir = mkdtempSync(join(tmpdir(), "follow-arrows-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	process.env.PI_GRAPH_WATCH_INTERVAL_MS = "60";
	try {
		const tool = await harnessWith(dir, async () => { throw new Error("no delegate execution expected"); });
		const graph = commands.get("graph")!;
		const init = parsed(await tool.execute("init", { op: "init", story: "follow-arrows", graph: "research", task: "Investigate", modelPolicy: { kind: "model", model: "openai-codex/gpt-5.6-sol", reason: "fixture" } }, undefined, () => {}, {} as ExtensionContext));
		const runId: string = init.state.runId; const operationId: string = init.next.operations[0].id;
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		registerWorker(store, dir, runId, operationId, "worker-only");
		const widgets: (string[] | undefined)[] = []; const notices: string[] = []; let handler: ((data: string) => unknown) | null = null;
		const ctx = { mode: "tui", ui: { getEditorText: () => "", notify: (m: string) => notices.push(m), setWidget: (_k: string, c: string[] | undefined) => widgets.push(c), onTerminalInput: (h: (data: string) => unknown) => { handler = h; return () => {}; } } } as unknown as ExtensionContext;
		await graph.handler(`watch ${runId} --follow`, ctx);
		assert.match(widgets.at(-1)![0]!, /keys: Enter opens the running worker or focuses the list/);
		assert.equal(handler!(DOWN), undefined, "arrows pass through while unfocused");
		assert.deepEqual(handler!(ENTER), { consume: true });
		assert.match(widgets.at(-1)![0]!, /^agent 1: worker-only \|/, "Enter alone opens the only running worker");
		assert.deepEqual(handler!("q"), { consume: true });
		assert.match(widgets.at(-1)![0]!, new RegExp(`^watch ${runId} \\|`));
		assert.deepEqual(handler!("q"), { consume: true });
		store.close();
	} finally { process.env = originalEnv; }
});

test("key release events are never actions in the list or the follow view", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-release-")); dirs.push(dir);
	const originalEnv = { ...process.env };
	process.env.PI_GRAPH_WATCH_INTERVAL_MS = "60";
	try {
		const tool = await harnessWith(dir, async () => { throw new Error("no delegate execution expected"); });
		const graph = commands.get("graph")!;
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		const tui = fakeTui();
		const run = newRun(store, "release");
		const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-rel");
		noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
		// Kitty keyboard protocol: CSI <code>;<mods>:3 u is a release of that key.
		const ESC_RELEASE = "\u001b[27;1:3u"; const ENTER_RELEASE = "\u001b[13;1:3u"; const Q_RELEASE = "\u001b[113;1:3u"; const DOWN_RELEASE = "\u001b[1;1:3B";
		assert.deepEqual(tui.input(ESCAPE), { consume: true });
		assert.ok(agentListState().confirming, "Escape press asks to cancel");
		assert.equal(tui.input(ESC_RELEASE), undefined, "the Escape release is ignored");
		assert.ok(agentListState().confirming, "the prompt survives the release");
		assert.equal(tui.input(Q_RELEASE), undefined); assert.ok(agentListState().confirming);
		assert.equal(tui.input(ENTER_RELEASE), undefined); assert.ok(agentListState().confirming, "an Enter release does not confirm either");
		assert.deepEqual(cancelRequests, []);
		assert.deepEqual(tui.input("q"), { consume: true }); assert.equal(agentListState().confirming, null);
		assert.equal(tui.input(DOWN_RELEASE), undefined);
		assert.equal(agentListState().open, true);

		const init = parsed(await tool.execute("init", { op: "init", story: "release-follow", graph: "research", task: "Investigate", modelPolicy: { kind: "model", model: "openai-codex/gpt-5.6-sol", reason: "fixture" } }, undefined, () => {}, {} as ExtensionContext));
		registerWorker(store, dir, init.state.runId, init.next.operations[0].id, "worker-f");
		const widgets: (string[] | undefined)[] = []; let handler: ((data: string) => unknown) | null = null; let unsubscribed = 0;
		const ctx = { mode: "tui", ui: { getEditorText: () => "", notify: () => {}, setWidget: (_k: string, c: string[] | undefined) => widgets.push(c), onTerminalInput: (h: (data: string) => unknown) => { handler = h; return () => { unsubscribed += 1; }; } } } as unknown as ExtensionContext;
		await graph.handler(`watch ${init.state.runId} --follow`, ctx);
		assert.deepEqual(handler!(ESCAPE), { consume: true });
		assert.equal(handler!(ESC_RELEASE), undefined);
		assert.ok(widgets.at(-1)!.at(-1)!.startsWith("cancel run "), "the follow view's prompt survives the release too");
		assert.equal(handler!(Q_RELEASE), undefined);
		assert.equal(unsubscribed, 0, "a q release does not close the follow view");
		assert.deepEqual(handler!("q"), { consume: true }); assert.deepEqual(handler!("q"), { consume: true });
		store.close();
	} finally { process.env = originalEnv; }
});

test("a cancellation in flight cannot be aborted, confirmed twice, or closed over, and key repeats do not act", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-inflight-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	const tui = fakeTui();
	const run = newRun(store, "inflight");
	const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-slow");
	let finish: ((report: CancelRunReport) => void) | null = null;
	let requests = 0;
	const slow: AgentListActions = { cancelRun: (runId) => { requests += 1; return new Promise((resolve) => { finish = (report) => resolve(report); void runId; }); } };
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, slow);
	const ESC_REPEAT = "\u001b[27;1:2u";
	assert.deepEqual(tui.input(ESCAPE), { consume: true });
	assert.deepEqual(tui.input(ESC_REPEAT), { consume: true });
	assert.ok(agentListState().confirming, "a held Escape does not abort the prompt it opened");
	assert.deepEqual(tui.input(ENTER), { consume: true });
	assert.equal(requests, 1);
	assert.match(tui.last()!.at(-1)!, new RegExp(`^cancelling run ${run.runId}: 1 running worker: worker-slow \\| please wait$`), "the prompt shows the cancellation in flight");
	assert.deepEqual(tui.input(ESCAPE), { consume: true });
	assert.match(tui.notices.at(-1)!, /is in progress; wait for its report$/, "Escape during the cancellation does not claim an abort");
	assert.equal(tui.notices.some((n) => /aborted; nothing was cancelled/.test(n)), false);
	assert.deepEqual(tui.input("q"), { consume: true }); assert.equal(agentListState().open, true, "q during the cancellation does not close the list");
	assert.deepEqual(tui.input(ENTER), { consume: true }); assert.equal(requests, 1, "Enter during the cancellation does not start a second one");
	finish!({ runId: run.runId, cancelled: ["worker-slow"], failed: [], status: "cancelled" });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.match(tui.notices.at(-1)!, /^run .* cancelled: cancelled 1 worker \(worker-slow\)$/);
	assert.equal(agentListState().confirming, null);
	store.close();
});

test("a worker that publishes no stream says so, and no display path reads the worker's stream file", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-list-no-terminal-")); dirs.push(dir);
	const store = new GraphStore({ dbPath: join(dir, "graph.db") });
	setPaneReaderForTests(stubPaneReader);
	const tui = fakeTui();
	const run = newRun(store, "no-terminal");
	const worker = registerWorker(store, dir, run.runId, run.operationId, "worker-headless");
	assert.equal(worker.paneId, null, "a headless worker registers no pane");
	noteRegisteredAttempt(store, tui.ctx, { attemptKey: worker.attemptKey, runId: run.runId, operationId: run.operationId }, 60, actions);
	// A stream file full of renderable events: the view must never read it, whatever it cannot show.
	writeFileSync(join(worker.attemptDir, "runtime-output", "worker.stdout.ndjson"), `${streamLine("FILE ONLY: never displayed")}\n`, { mode: 0o600 });
	await refreshAgentListLiveViews(store);
	select(tui, 1);
	const view = tui.last()!;
	assert.ok(view.includes(`  ${LIVE_VIEW_UNAVAILABLE}`), view.join("\n"));
	assert.ok(view.includes("  (no answer yet: the worker is still running)"), view.join("\n"));
	assert.equal(view.join("\n").includes("FILE ONLY"), false, "the stream file is never displayed");
	assert.deepEqual(paneReads, [], "a worker with no pane is not read as a terminal");
	assert.equal(watchRun(store, run.runId).agents[0]!.paneId, null, "the watch view reports the absent terminal too");
	assert.match(renderWatch(watchRun(store, run.runId)), /no live output yet/, "and the watch view says the same rather than showing a file");
	store.close();
});

test("no display path contains a reader of the worker's stream file", () => {
	const root = join(import.meta.dirname, "..");
	for (const name of ["agent-list.ts", "index.ts"]) {
		const source = readFileSync(join(root, name), "utf8");
		assert.equal(source.includes("worker.stdout.ndjson"), false, `${name} must not name the worker's stream file`);
		assert.equal(/\breadTail\b/.test(source), false, `${name} must not carry a stream-file tail reader`);
	}
	// The live source is the pane, through the one reader both display paths share.
	for (const name of ["agent-list.ts", "index.ts"]) {
		assert.match(readFileSync(join(root, name), "utf8"), /paneLines\(/, `${name} reads the pane`);
	}
});
