import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { GraphStore } from "../store.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";
import { WAKE_RETRY_FLOOR_MS } from "../lib/auto-collect.ts";

/**
 * The reported defect, on a real Pi 1.8.0 session: a worker-result wake-up queued behind a running turn was
 * a user message, so Escape put its text in the editor and Up-arrow recalled it. A scripted (faux) provider,
 * a temporary agent directory and an in-memory session: no network and no credential.
 */

const dirs: string[] = [];
const disposers: (() => void)[] = [];
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) { if (predicate()) return true; await sleep(25); }
	return predicate();
}
function gate(): { promise: Promise<void>; open: () => void } {
	let open: () => void = () => {};
	const promise = new Promise<void>((resolve) => { open = resolve; });
	return { promise, open };
}
function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((part: { type?: string; text?: string }) => (part.type === "text" ? part.text ?? "" : "")).join("\n");
	return "";
}

interface Harness {
	readonly session: AgentSession;
	readonly faux: ReturnType<typeof createFauxCore>;
	readonly tool: ToolDefinition;
	readonly context: ExtensionContext;
	readonly dir: string;
	readonly runtime: ModelRuntime;
	/** Every `message_start` the session emitted, in order. */
	readonly starts: { role: string; customType?: string; text: string }[];
}

async function harness(options: { credential?: boolean } = {}): Promise<Harness> {
	const dir = mkdtempSync(join(tmpdir(), "wave-delivery-")); dirs.push(dir);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agentDir, { recursive: true }); mkdirSync(cwd, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.DELEGATE_GRAPH_DB = join(dir, "graph.db");
	process.env.PI_AUTO_COLLECT_INTERVAL_MS = "100";
	for (const name of ["HERDR_ENV", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID"]) delete process.env[name];
	writeFileSync(join(agentDir, "model-routing.jsonc"), JSON.stringify({
		default_tier: "tools",
		tiers: { tools: { models: ["openai-codex/gpt-5.6-sol"], thinking: "off", session: true } },
		roles: Object.fromEntries(["thinker", "implementer", "reviewer", "tester", "auditor", "searcher"].map((role) => [role, { tier: "tools" }])),
	}));
	const { default: wave } = await import(`../index.ts?delivery=${Date.now()}-${Math.random()}`);
	const faux = createFauxCore({ provider: "faux", models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	let tool: ToolDefinition | undefined;
	let context: ExtensionContext | undefined;
	const starts: Harness["starts"] = [];
	const factory = (api: ExtensionAPI) => {
		// The real API, with the delegate_graph tool captured so the test can initialize a run through it.
		wave(new Proxy(api, { get(target, key, receiver) {
			if (key === "registerTool") return (definition: ToolDefinition) => { if (definition.name === "delegate_graph") tool = definition; return target.registerTool(definition); };
			return Reflect.get(target, key, receiver);
		} }));
		api.on("session_start", (_event, ctx) => { context = ctx; });
		api.on("message_start", (event) => { const message = event.message as { role: string; customType?: string; content?: unknown }; starts.push({ role: message.role, customType: message.customType, text: text(message.content) }); });
	};
	const loader = new DefaultResourceLoader({ cwd, agentDir, extensionFactories: [factory], noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await loader.reload();
	const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
	runtime.registerProvider("faux", { name: "faux", baseUrl: "http://127.0.0.1:9/unused", ...(options.credential === false ? {} : { apiKey: "test-not-a-key" }), api: faux.api, streamSimple: faux.streamSimple,
		models: [{ id: "faux-1", name: "faux-1", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 128000, maxTokens: 4096 }] });
	const model = runtime.getModel("faux", "faux-1");
	assert.ok(model, "the scripted model is registered");
	const { session } = await createAgentSession({
		cwd, agentDir, model, thinkingLevel: "off", resourceLoader: loader, modelRuntime: runtime, noTools: "all",
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } }),
	});
	await session.bindExtensions({});
	assert.ok(tool && context, "the extension loaded and its session started");
	disposers.push(() => { try { session.dispose(); } catch { /* already disposed */ } });
	return { session, faux, tool, context, dir, starts, runtime };
}

/** A registered worker attempt with a captured answer: what a sweep turns into a wake-up. */
async function capturedAttempt(h: Harness, answer: string): Promise<{ runId: string; attemptKey: string }> {
	const init = JSON.parse(text((await h.tool.execute("init", { op: "init", story: "delivery", graph: "build", task: "Plan the wave" }, undefined, () => {}, h.context)).content));
	assert.equal(init.error, undefined, String(init.error));
	const operation = init.next.operations[0];
	const selectedModel: string = operation.route.chain[0];
	const identity = createHeadlessAcpxAttemptIdentity({ runId: init.state.runId, operationId: operation.id, role: "thinker", modelAttempt: 0, transientAttempt: 0, selectedModel, agent: selectAcpAgent(selectedModel) });
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	try {
		const attemptDir = join(h.dir, "run-private", "acpx", "dg-thinker");
		mkdirSync(attemptDir, { recursive: true });
		const agentId = store.registerAgent({ runId: init.state.runId, name: "dg-thinker", node: "thinker_plan", role: "thinker", transport: "headless", policyDigest: init.next.policy.digest, selectedModel, modelAttempt: 0, currentTask: operation.task, acpAgent: identity.agent, acpxRecordId: "dg-session", acpxSessionId: "dg-session", acpxState: "alive", acpxAttemptKey: identity.attemptKey, agentFsSessionId: "dg-session", agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript: join(attemptDir, "cancel.sh") });
		store.beginRuntimeAttempt({ identity, sessionId: "dg-session", requestId: null, policyDigest: init.next.policy.digest, agentId });
		store.settleRuntimeAttempt({
			attemptKey: identity.attemptKey,
			outcome: { kind: "exited", exitCode: 0 },
			candidate: { kind: "research", answer: store.retainRuntimeContent(Buffer.from(answer)), sources: [] },
			observation: { sessionId: "dg-session", requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null },
		});
	} finally { store.close(); }
	return { runId: init.state.runId, attemptKey: identity.attemptKey };
}

function notifiedAt(attemptKey: string): string | null {
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	try { return store.collectionState(attemptKey).notifiedAt; } finally { store.close(); }
}

/** No message the operator could recall or edit carries a Wave message. */
function assertNoUserCopy(h: Harness, marker: string): void {
	for (const message of h.session.messages) {
		if (message.role === "user") assert.ok(!text(message.content).includes(marker), `a user message carries the wake-up: ${text(message.content).slice(0, 120)}`);
	}
}
function copiesInContext(h: Harness, marker: string): number {
	return h.session.messages.filter((message) => message.role !== "assistant" && text((message as { content?: unknown }).content).includes(marker)).length;
}

const reply = (words: string): AssistantMessage => fauxAssistantMessage(words);

describe("supervisor messages on a real Pi 1.8.0 session", { timeout: 60_000 }, () => {
	test("an idle supervisor is woken by a custom message the model sees once", async () => {
		const h = await harness();
		h.faux.setResponses([reply("reviewing the plan"), reply("spare")]);
		const marker = "PLAN-IDLE-7f3a";
		const run = await capturedAttempt(h, marker);
		assert.equal(await waitFor(() => notifiedAt(run.attemptKey) !== null), true, "delivery recorded after the model answered");
		assert.ok(h.starts.some((start) => start.role === "custom" && start.customType === "delegate-graph" && start.text.includes(run.attemptKey)));
		assertNoUserCopy(h, marker);
		assert.equal(copiesInContext(h, marker), 1, "the model's context holds the wake-up exactly once");
	});

	test("a wake-up queued behind a running turn: Escape returns no text for it, and it comes back by itself", async () => {
		const h = await harness();
		const turn = gate();
		h.faux.setResponses([async () => { await turn.promise; return reply("operator turn"); }, reply("after the wake"), reply("spare")]);
		void h.session.prompt("operator turn");
		assert.equal(await waitFor(() => h.session.isStreaming), true);
		const marker = "PLAN-QUEUED-91bc";
		const run = await capturedAttempt(h, marker);
		// A custom follow-up waits in the agent's own queue; a user follow-up would also be in the session's list.
		assert.equal(await waitFor(() => h.session.agent.hasQueuedMessages()), true, "the wake-up is queued behind the turn");
		assert.deepEqual(h.session.getFollowUpMessages(), [], "the Follow-up: list shows nothing for it");
		// What Escape does: the queue is cleared and its text is what Pi would put back in the editor.
		const cleared = h.session.clearQueue();
		assert.deepEqual(cleared.followUp, [], "no wake-up text would reach the editor");
		assert.deepEqual(cleared.steering, []);
		const aborted = h.session.abort(); turn.open(); await aborted;
		assert.equal(notifiedAt(run.attemptKey), null, "a dropped wake-up is not a delivery");
		assert.equal(await waitFor(() => notifiedAt(run.attemptKey) !== null, WAKE_RETRY_FLOOR_MS + 8000), true, "resubmitted once after the pause and delivered");
		assertNoUserCopy(h, marker);
		assert.equal(copiesInContext(h, marker), 1);
	});

	test("two drops hold the wake-up until the operator's next prompt, which releases it once", async () => {
		const h = await harness();
		const first = gate();
		const second = gate();
		h.faux.setResponses([
			async () => { await first.promise; return reply("first operator turn"); },
			async () => { await second.promise; return reply("second operator turn"); },
			reply("third operator turn"), reply("after the wake"), reply("spare"),
		]);
		const escape = async (turn: { open: () => void }) => {
			assert.equal(await waitFor(() => h.session.agent.hasQueuedMessages()), true, "the wake-up is queued behind the turn");
			assert.deepEqual(h.session.clearQueue().followUp, [], "no wake-up text would reach the editor");
			const aborted = h.session.abort(); turn.open(); await aborted;
			await waitFor(() => !h.session.isStreaming);
		};
		void h.session.prompt("first operator turn");
		assert.equal(await waitFor(() => h.session.isStreaming), true);
		const marker = "PLAN-HELD-2d7e";
		const run = await capturedAttempt(h, marker);
		await escape(first);
		// Busy again before the automatic resubmission, so the second copy queues behind a turn too.
		void h.session.prompt("second operator turn");
		assert.equal(await waitFor(() => h.session.isStreaming), true);
		await escape(second);
		const calls = h.faux.state.callCount;
		await sleep(WAKE_RETRY_FLOOR_MS + 3000);
		assert.equal(h.faux.state.callCount, calls, "held: no automatic model call after the second drop");
		assert.equal(notifiedAt(run.attemptKey), null, "held is not delivered");
		assert.equal(copiesInContext(h, marker), 0, "and not in the transcript");
		await h.session.prompt("third operator turn");
		assert.equal(await waitFor(() => notifiedAt(run.attemptKey) !== null), true, "released as a follow-up to the operator's prompt and delivered");
		assertNoUserCopy(h, marker);
		assert.equal(copiesInContext(h, marker), 1);
	});

	test("a model call that fails is not a delivery; the next successful turn records it without a second copy", async () => {
		// The provider has no credential at all: the wake-up's model call fails before any request is made.
		const h = await harness({ credential: false });
		h.faux.setResponses([reply("operator turn answered"), reply("spare")]);
		const marker = "PLAN-ERROR-c41d";
		const run = await capturedAttempt(h, marker);
		assert.equal(await waitFor(() => h.starts.some((start) => start.role === "custom" && start.text.includes(marker))), true, "the wake-up started");
		await waitFor(() => !h.session.isStreaming);
		await sleep(WAKE_RETRY_FLOOR_MS + 500);
		assert.equal(notifiedAt(run.attemptKey), null, "not recorded after a provider error");
		assert.equal(copiesInContext(h, marker), 1, "and not sent again");
		assert.equal(h.faux.state.callCount, 0, "no model request was possible without a credential");
		await h.runtime.setRuntimeApiKey("faux", "test-not-a-key");
		await h.session.prompt("operator turn");
		assert.equal(await waitFor(() => notifiedAt(run.attemptKey) !== null), true, "recorded at the next successful answer");
		assert.equal(copiesInContext(h, marker), 1);
	});

	test("no wake-up starts while Pi is compacting", async () => {
		const h = await harness();
		// Enough history that there is something to compact.
		const turns = ["first", "second", "third", "fourth"];
		h.faux.setResponses(turns.map((turn) => reply(`${turn} answer ${"words ".repeat(400)}`)));
		for (const turn of turns) await h.session.prompt(`${turn} turn ${"context ".repeat(400)}`);
		const summary = gate();
		h.faux.setResponses([async () => { await summary.promise; return reply("SUMMARY"); }, reply("after the wake"), reply("spare")]);
		const compacted = h.session.compact().catch((error: unknown) => error);
		const compacting = await waitFor(() => h.session.isCompacting, 2000);
		assert.equal(compacting, true, `compaction started: ${compacting ? "" : String(await compacted)}`);
		const calls = h.faux.state.callCount;
		const marker = "PLAN-COMPACT-5e02";
		const run = await capturedAttempt(h, marker);
		await sleep(1500);
		assert.equal(h.starts.some((start) => start.text.includes(marker)), false, "no message_start for the wake-up while compacting");
		assert.equal(h.faux.state.callCount, calls, "and no extra model call");
		assert.equal(notifiedAt(run.attemptKey), null);
		summary.open(); await compacted;
		assert.equal(await waitFor(() => notifiedAt(run.attemptKey) !== null), true, "submitted after the compaction ended");
		assertNoUserCopy(h, marker);
	});
});
