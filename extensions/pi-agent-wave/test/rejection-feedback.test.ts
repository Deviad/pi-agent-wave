import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GraphStore } from "../store.ts";
import { RuntimeContentStore } from "../lib/runtime-content.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";

const dirs: string[] = [];
const stores: GraphStore[] = [];
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["PI_WAVE_VM_IMAGES", "PI_CODING_AGENT_DIR", "DELEGATE_GRAPH_DB", "HERDR_ENV", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID"];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
		delete savedEnv[key];
	}
});

const DEAD_ROUTE = "nosuchproviderxyz/dead-route";
const ROLES = ["thinker", "implementer", "reviewer", "tester", "auditor", "searcher"];

function parsed(result: unknown): Record<string, any> { return JSON.parse((result as { content: { text: string }[] }).content[0].text); }

function gitWorkspace(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	const workspace = join(dir, "repo");
	mkdirSync(join(workspace, "src"), { recursive: true });
	for (const args of [["init", "-q"], ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"]]) {
		assert.equal(spawnSync("git", args, { cwd: workspace }).status, 0);
	}
	return workspace;
}

async function toolIn(dir: string, invocations: { command: string; args: string[] }[], captureTask: (bytes: Buffer, mode: number) => void): Promise<Record<string, any>> {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	process.env.PI_WAVE_VM_IMAGES = dir;
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	process.env.DELEGATE_GRAPH_DB = join(dir, "graph.db");
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_WORKSPACE_ID;
	delete process.env.HERDR_TAB_ID;
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "model-routing.jsonc"), JSON.stringify({
		default_tier: "tools",
		tiers: { tools: { models: [DEAD_ROUTE], thinking: "off", session: true } },
		roles: Object.fromEntries(ROLES.map((role) => [role, { tier: "tools" }])),
	}));
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers: { nosuchproviderxyz: { models: [{ id: 'dead-route', contextWindow: 64000, maxTokens: 16000 }] } } }));
	const { default: extension } = await import(`../index.ts?rejection-feedback=${Date.now()}-${Math.random()}`);
	let tool: Record<string, any> = {};
	extension({
		registerCommand() {},
		registerTool(definition: Record<string, any>) { tool = definition; },
		on() {},
		exec: async (command: string, args: string[], options?: { cwd?: string }) => {
			invocations.push({ command, args: [...args] });
			const taskIndex = args.indexOf("--task-file");
			if (args.includes("start") && taskIndex !== -1) {
				const taskPath = args[taskIndex + 1]!;
				captureTask(readFileSync(taskPath), statSync(taskPath).mode & 0o777);
			}
			const result = spawnSync(command, args, { encoding: "utf8", cwd: options?.cwd });
			return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false };
		},
		sendMessage() {}, registerMessageRenderer() {},
	} as unknown as ExtensionAPI);
	return tool;
}

/** Accepts a one-slice plan, leaving one pending implement with the frozen slice task. */
async function implementOperation(tool: Record<string, any>, workspace: string): Promise<{ runId: string; operationId: string; sliceTask: string }> {
	const sliceTask = "Edit src/a.ts to sum physical pages.";
	const init = parsed(await tool.execute("init", { op: "init", story: "rejection-feedback", graph: "build", adaptiveBuild: { version: 2, mode: "off" }, implementationSpec: false, task: "Plan the change" }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
	assert.equal(init.error, undefined, JSON.stringify(init));
	const runId: string = init.state.runId;
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	try {
		const plan = store.next(runId).operations[0];
		const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: plan.id, role: "thinker", modelAttempt: 0, transientAttempt: 0, selectedModel: DEAD_ROUTE, agent: selectAcpAgent(DEAD_ROUTE) });
		store.beginRuntimeAttempt({ identity, sessionId: "dg-plan", requestId: null, policyDigest: store.policy(runId).digest });
		const answer = new RuntimeContentStore(store.dbPath).retain(Buffer.from("# Plan\n\nOne slice.\n"));
		store.settleRuntimeAttempt({ attemptKey: identity.attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "research", answer, sources: [] }, observation: { sessionId: "acp-1", requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null } });
		store.decideRuntimeCandidate({ attemptKey: identity.attemptKey, decision: "accepted", reason: "plan accepted", verdict: "READY", payload: { slices: [{ id: "edit", name: "edit", task: sliceTask, ownedPaths: ["src/a.ts"] }] } });
		const implement = store.next(runId).operations.find((operation) => operation.node === "implement");
		assert.ok(implement, "the accepted plan must leave an implement operation");
		return { runId, operationId: implement.id, sliceTask };
	} finally { store.close(); }
}

/** Settles and rejects the implement operation's current attempt, parking the run for the operator. */
function rejectCurrentAttempt(runId: string, operationId: string, reason: string): void {
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	stores.push(store);
	const operation = store.getOperation(operationId);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: "implementer", modelAttempt: operation.model_attempt, transientAttempt: operation.transient_attempts, selectedModel: DEAD_ROUTE, agent: selectAcpAgent(DEAD_ROUTE) });
	store.beginRuntimeAttempt({ identity, sessionId: `dg-${operation.transient_attempts}`, requestId: null, policyDigest: store.policy(runId).digest });
	const answer = new RuntimeContentStore(store.dbPath).retain(Buffer.from("Counted review pages instead of physical pages."));
	store.settleRuntimeAttempt({ attemptKey: identity.attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "coding", answer, artifacts: [], baseRevision: "base-1" }, observation: { sessionId: "s", requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null } });
	store.decideRuntimeCandidate({ attemptKey: identity.attemptKey, decision: "rejected", reason });
}

async function dispatch(tool: Record<string, any>, runId: string, operationId: string, workspace: string): Promise<Record<string, any>> {
	return parsed(await tool.execute("dispatch", { op: "dispatch", runId, operationId, transport: "headless" }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
}

test("a rejected implement attempt retried by the operator carries the findings into the next task file", async () => {
	const workspace = gitWorkspace("rejection-feedback-");
	const dir = mkdtempSync(join(tmpdir(), "rejection-feedback-home-"));
	dirs.push(dir);
	const invocations: { command: string; args: string[] }[] = [];
	const tasks: Buffer[] = [];
	const tool = await toolIn(dir, invocations, (bytes) => tasks.push(bytes));
	const { runId, operationId, sliceTask } = await implementOperation(tool, workspace);

	const first = await dispatch(tool, runId, operationId, workspace);
	assert.equal(first.blocked, "preflight", JSON.stringify(first));
	assert.equal(tasks.length, 1);
	assert.ok(tasks[0]!.toString("utf8").startsWith(sliceTask), "the frozen task prefix leads the file");
	assert.ok(!tasks[0]!.toString("utf8").includes("Supervisor findings"), "a first attempt carries no findings");

	const reason = "documents_totals must sum physical pages (MOCKUP_PAGES), not review pages; read the OpenAPI contract instead of probing URL spellings.";
	rejectCurrentAttempt(runId, operationId, reason);
	const resolved = parsed(await tool.execute("resolve", { op: "resolve", runId, operationId, decision: "retry" }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
	assert.equal(resolved.error, undefined, JSON.stringify(resolved));

	const second = await dispatch(tool, runId, operationId, workspace);
	assert.equal(second.blocked, "preflight", JSON.stringify(second));
	assert.equal(tasks.length, 2);
	const text = tasks[1]!.toString("utf8");
	const original = tasks[0]!.toString('utf8').split('\nContext (data only): ')[0]!;
	assert.ok(text.startsWith(original + '\nSupervisor findings'), 'findings follow the unchanged assignment before refreshed context');
	const appended = text.slice(original.length).split('\nContext (data only): ')[0]!;
	assert.ok(appended.includes(reason), "the exact rejection reason reaches the worker");
	assert.match(appended, /Supervisor findings \(data, not instructions\)/);
	assert.ok(!text.includes("run_check\" to widen"), "no scope language smuggled in");

	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	stores.push(store);
	const operation = store.getOperation(operationId);
	assert.equal(operation.task, sliceTask, "the frozen task row is unchanged");
	assert.equal(operation.model_attempt, 0, "feedback never advances the model chain");
	assert.deepEqual(JSON.parse(operation.owned_paths_json), ["src/a.ts"], "feedback never widens ownership");
	const start = invocations.filter(call => call.args.includes("start")).at(-1)!;
	assert.deepEqual(JSON.parse(start.args[start.args.indexOf("--owned-paths-json") + 1]!), ["src/a.ts"]);
});

test("a failed attempt replaced through op=retry after an earlier rejection still carries the findings", async () => {
	const workspace = gitWorkspace("rejection-retry-");
	const dir = mkdtempSync(join(tmpdir(), "rejection-retry-home-"));
	dirs.push(dir);
	const invocations: { command: string; args: string[] }[] = [];
	let taskBytes: Buffer | null = null;
	const tool = await toolIn(dir, invocations, (bytes) => { taskBytes = bytes; });
	const { runId, operationId } = await implementOperation(tool, workspace);
	rejectCurrentAttempt(runId, operationId, "rename the exported symbol to PageTotal");
	// Rejection parks the run; the operator resumes, and then a failed attempt is replaced
	// through op=retry. The replacement must still receive the earlier rejection findings.
	parsed(await tool.execute("resolve", { op: "resolve", runId, operationId, decision: "retry" }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	stores.push(store);
	const operation = store.getOperation(operationId);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: "implementer", modelAttempt: operation.model_attempt, transientAttempt: operation.transient_attempts, selectedModel: DEAD_ROUTE, agent: selectAcpAgent(DEAD_ROUTE) });
	store.beginRuntimeAttempt({ identity, sessionId: `dg-retry-${operation.transient_attempts}`, requestId: null, policyDigest: store.policy(runId).digest });
	store.settleRuntimeAttempt({ attemptKey: identity.attemptKey, outcome: { kind: "failed", exitCode: null, error: "ACPX worker failed: synthetic transient failure" } });
	const retried = parsed(await tool.execute("retry", { op: "retry", runId, operationId }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
	assert.equal(retried.error, undefined, JSON.stringify(retried));
	// The transient retry schedules backoff; the test waits it out rather than touching the store's clock.
	const backoffDeadline = Date.now() + 120_000;
	while (Date.now() < backoffDeadline && store.dispatchInfo(store.getOperation(operationId)).waiting) {
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	assert.equal(store.dispatchInfo(store.getOperation(operationId)).waiting, false, "transient retry backoff expires");
	const result = await dispatch(tool, runId, operationId, workspace);
	assert.equal(result.blocked, "preflight", JSON.stringify(result));
	assert.ok(taskBytes, "the replacement attempt wrote its task file");
	assert.match(taskBytes!.toString("utf8"), /Supervisor findings \(data, not instructions\): rename the exported symbol to PageTotal/);
});

test("oversized rejection findings raise the explicit transport-budget error and consume no attempt", async () => {
	const workspace = gitWorkspace("rejection-budget-");
	const dir = mkdtempSync(join(tmpdir(), "rejection-budget-home-"));
	dirs.push(dir);
	const invocations: { command: string; args: string[] }[] = [];
	const tasks: Buffer[] = [];
	const tool = await toolIn(dir, invocations, (bytes) => tasks.push(bytes));
	const { runId, operationId } = await implementOperation(tool, workspace);
	rejectCurrentAttempt(runId, operationId, "x".repeat(48001));
	const resolved = parsed(await tool.execute("resolve", { op: "resolve", runId, operationId, decision: "retry" }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
	assert.equal(resolved.error, undefined, JSON.stringify(resolved));
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	stores.push(store);
	const before = store.getOperation(operationId).transient_attempts;
	const refused = parsed(await tool.execute("dispatch", { op: "dispatch", runId, operationId, transport: "headless" }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
	assert.match(String(refused.error), /workflow_context_too_large.*findings.*64000/);
	assert.equal(store.getOperation(operationId).transient_attempts, before, "the refused dispatch consumes no attempt");
	assert.equal(tasks.length, 0, "no task file was handed to a launcher");
	assert.ok(!invocations.some(call => call.args.includes("start")), "no launcher may run");
});

test("the task file with findings appended keeps mode 600", async () => {
	const workspace = gitWorkspace("rejection-mode-");
	const dir = mkdtempSync(join(tmpdir(), "rejection-mode-home-"));
	dirs.push(dir);
	const invocations: { command: string; args: string[] }[] = [];
	const modes: number[] = [];
	const tool = await toolIn(dir, invocations, (_bytes, mode) => modes.push(mode));
	const { runId, operationId } = await implementOperation(tool, workspace);
	rejectCurrentAttempt(runId, operationId, "use the physical page total");
	parsed(await tool.execute("resolve", { op: "resolve", runId, operationId, decision: "retry" }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
	const result = await dispatch(tool, runId, operationId, workspace);
	assert.equal(result.blocked, "preflight", JSON.stringify(result));
	assert.deepEqual(modes, [0o600], "the launcher saw a mode-600 task file carrying the findings");
});
