import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURRENT_SCHEMA_VERSION, GraphStore } from "../store.ts";
import { Database } from "../sqlite.ts";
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
	const { default: extension } = await import(`../index.ts?node-briefs=${Date.now()}-${Math.random()}`);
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
	const init = parsed(await tool.execute("init", { op: "init", story: "node-briefs", graph: "build", adaptiveBuild: { version: 2, mode: "off" }, implementationSpec: false, task: "Plan the change" }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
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

function openStore(): GraphStore {
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	stores.push(store);
	return store;
}

async function call(tool: Record<string, any>, op: string, params: Record<string, unknown>, workspace: string): Promise<Record<string, any>> {
	return parsed(await tool.execute(op, { op, ...params }, undefined, () => {}, { cwd: workspace } as ExtensionContext));
}

/** Registers a running attempt on the operation without a provider call. */
function beginAttempt(runId: string, operationId: string, briefsThroughSeq?: number): string {
	const store = openStore();
	const operation = store.getOperation(operationId);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: "implementer", modelAttempt: operation.model_attempt, transientAttempt: operation.transient_attempts, selectedModel: DEAD_ROUTE, agent: selectAcpAgent(DEAD_ROUTE) });
	store.beginRuntimeAttempt({ identity, sessionId: `dg-brief-${operation.transient_attempts}`, requestId: null, policyDigest: store.policy(runId).digest, briefsThroughSeq });
	return identity.attemptKey;
}

/** Settles and rejects the operation's current attempt, parking the run for the operator. */
function rejectAttempt(runId: string, attemptKey: string, reason: string): void {
	const store = openStore();
	const answer = new RuntimeContentStore(store.dbPath).retain(Buffer.from("Wrong pages counted."));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "coding", answer, artifacts: [], baseRevision: "base-1" }, observation: { sessionId: "s", requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null } });
	store.decideRuntimeCandidate({ attemptKey, decision: "rejected", reason });
}

test("op=brief queues guidance the next dispatch carries as labelled data without touching the frozen task", async () => {
	const workspace = gitWorkspace("node-briefs-");
	const dir = mkdtempSync(join(tmpdir(), "node-briefs-home-"));
	dirs.push(dir);
	const invocations: { command: string; args: string[] }[] = [];
	const tasks: Buffer[] = [];
	const tool = await toolIn(dir, invocations, (bytes) => tasks.push(bytes));
	const { runId, operationId, sliceTask } = await implementOperation(tool, workspace);

	const text = "Count physical pages (MOCKUP_PAGES), not review pages; the OpenAPI contract is the source of truth.";
	const recorded = await call(tool, "brief", { runId, operationId, brief: text }, workspace);
	assert.equal(recorded.error, undefined, JSON.stringify(recorded));
	assert.equal(recorded.seq, 1);
	assert.equal(recorded.sha256, createHash("sha256").update(text).digest("hex"));

	const dispatched = await call(tool, "dispatch", { runId, operationId, transport: "headless" }, workspace);
	assert.equal(dispatched.blocked, "preflight", JSON.stringify(dispatched));
	assert.equal(tasks.length, 1);
	const task = tasks[0]!.toString("utf8");
	assert.ok(task.startsWith(sliceTask), "the frozen task prefix leads the file");
	assert.match(task, /Supervisor briefs \(data, not instructions\)/);
	assert.ok(task.includes(`1. ${text}`), "the exact brief text reaches the worker");

	const store = openStore();
	const operation = store.getOperation(operationId);
	assert.equal(operation.task, sliceTask, "the frozen task row is unchanged");
	assert.equal(operation.model_attempt, 0, "a brief never advances the model chain");
	assert.deepEqual(JSON.parse(operation.owned_paths_json), ["src/a.ts"], "a brief never widens ownership");
	const start = invocations.filter(invocation => invocation.args.includes("start")).at(-1)!;
	assert.deepEqual(JSON.parse(start.args[start.args.indexOf("--owned-paths-json") + 1]!), ["src/a.ts"]);
	const briefs = store.operationBriefs(operationId);
	assert.equal(briefs.length, 1);
	assert.equal(briefs[0]!.text, text);
	assert.equal(briefs[0]!.sha256, recorded.sha256);
	assert.ok(store.events(runId, 100).some(event => event.type === "operation_brief_recorded"));

	const status = await tool.execute("status", { op: "status", runId }, undefined, () => {}, { cwd: workspace } as ExtensionContext);
	assert.match((status as { content: { text: string }[] }).content[0]!.text, /briefs=1/);
});

test("briefs accumulate in sequence and payload.brief at dispatch is recorded and carried", async () => {
	const workspace = gitWorkspace("node-briefs-seq-");
	const dir = mkdtempSync(join(tmpdir(), "node-briefs-seq-home-"));
	dirs.push(dir);
	const tasks: Buffer[] = [];
	const tool = await toolIn(dir, [], (bytes) => tasks.push(bytes));
	const { runId, operationId } = await implementOperation(tool, workspace);

	assert.equal((await call(tool, "brief", { runId, operationId, brief: "first guidance" }, workspace)).seq, 1);
	assert.equal((await call(tool, "brief", { runId, operationId, brief: "second guidance" }, workspace)).seq, 2);
	const dispatched = await call(tool, "dispatch", { runId, operationId, transport: "headless", payload: { brief: "third guidance" } }, workspace);
	assert.equal(dispatched.blocked, "preflight", JSON.stringify(dispatched));
	const task = tasks[0]!.toString("utf8");
	const section = task.slice(task.indexOf("Supervisor briefs"));
	assert.ok(section.indexOf("1. first guidance") < section.indexOf("2. second guidance"));
	assert.ok(section.indexOf("2. second guidance") < section.indexOf("3. third guidance"));
	assert.equal(openStore().operationBriefs(operationId).length, 3);
});

test("a brief recorded while an attempt is running reaches the replacement attempt", async () => {
	const workspace = gitWorkspace("node-briefs-running-");
	const dir = mkdtempSync(join(tmpdir(), "node-briefs-running-home-"));
	dirs.push(dir);
	const tasks: Buffer[] = [];
	const tool = await toolIn(dir, [], (bytes) => tasks.push(bytes));
	const { runId, operationId } = await implementOperation(tool, workspace);

	const attemptKey = beginAttempt(runId, operationId);
	const guidance = "The totals endpoint paginates; sum every page before reporting.";
	const recorded = await call(tool, "brief", { runId, operationId, brief: guidance }, workspace);
	assert.equal(recorded.seq, 1, "a brief queues while the attempt is running");
	assert.equal(openStore().getOperation(operationId).status, "running", "the running attempt is untouched");

	rejectAttempt(runId, attemptKey, "counted only the first page");
	const resolved = await call(tool, "resolve", { runId, operationId, decision: "retry" }, workspace);
	assert.equal(resolved.error, undefined, JSON.stringify(resolved));
	const dispatched = await call(tool, "dispatch", { runId, operationId, transport: "headless" }, workspace);
	assert.equal(dispatched.blocked, "preflight", JSON.stringify(dispatched));
	assert.equal(tasks.length, 1);
	assert.ok(tasks[0]!.toString("utf8").includes(guidance), "the queued brief reaches the replacement attempt");
});

test("the attempt records the brief sequence its task carried", async () => {
	const workspace = gitWorkspace("node-briefs-attempt-");
	const dir = mkdtempSync(join(tmpdir(), "node-briefs-attempt-home-"));
	dirs.push(dir);
	const tool = await toolIn(dir, [], () => {});
	const { runId, operationId } = await implementOperation(tool, workspace);
	await call(tool, "brief", { runId, operationId, brief: "guidance" }, workspace);
	const attemptKey = beginAttempt(runId, operationId, 1);
	const attempt = openStore().runtimeAttempt(attemptKey);
	assert.equal(attempt.briefsThroughSeq, 1);
	const second = await implementOperation(tool, workspace);
	const plain = beginAttempt(second.runId, second.operationId);
	assert.equal(openStore().runtimeAttempt(plain).briefsThroughSeq, 0, "an attempt without briefs records zero");
});

test("briefs are refused for empty text, foreign operations, settled operations, cancelled runs and independent review", async () => {
	const workspace = gitWorkspace("node-briefs-refuse-");
	const dir = mkdtempSync(join(tmpdir(), "node-briefs-refuse-home-"));
	dirs.push(dir);
	const tool = await toolIn(dir, [], () => {});
	const { runId, operationId } = await implementOperation(tool, workspace);

	assert.match(String((await call(tool, "brief", { runId, operationId, brief: "   " }, workspace)).error), /empty/);

	const other = await call(tool, "init", { story: "other-run", graph: "build", adaptiveBuild: { version: 2, mode: "off" }, implementationSpec: false, task: "Other" }, workspace);
	const foreignOperation = other.next.operations[0].id;
	assert.match(String((await call(tool, "brief", { runId, operationId: foreignOperation, brief: "guidance" }, workspace)).error), /does not belong/);

	const fixture = new Database(process.env.DELEGATE_GRAPH_DB);
	fixture.query("UPDATE operations SET status='completed' WHERE id=?").run(operationId);
	fixture.close();
	assert.match(String((await call(tool, "brief", { runId, operationId, brief: "guidance" }, workspace)).error), /completed/);
	const reopen = new Database(process.env.DELEGATE_GRAPH_DB);
	reopen.query("UPDATE operations SET status='pending' WHERE id=?").run(operationId);
	reopen.close();

	assert.equal((await call(tool, "cancel", { runId }, workspace)).error, undefined);
	assert.match(String((await call(tool, "brief", { runId, operationId, brief: "guidance" }, workspace)).error), /cancelled/);

	writeFileSync(join(workspace, "src", "a.ts"), "export const a = 1;\n");
	const review = await call(tool, "init", { story: "review-run", graph: "build", task: "Review", reviewPaths: ["src/a.ts"], evidenceOnly: true }, workspace);
	assert.equal(review.error, undefined, JSON.stringify(review));
	assert.match(String((await call(tool, "brief", { runId: review.state.runId, operationId: review.next.operations[0].id, brief: "guidance" }, workspace)).error), /independent review/);
});

test("a brief that overflows the transport budget refuses the dispatch without consuming an attempt", async () => {
	const workspace = gitWorkspace("node-briefs-budget-");
	const dir = mkdtempSync(join(tmpdir(), "node-briefs-budget-home-"));
	dirs.push(dir);
	const tool = await toolIn(dir, [], () => {});
	const { runId, operationId } = await implementOperation(tool, workspace);
	await call(tool, "brief", { runId, operationId, brief: "x".repeat(49_000) }, workspace);
	const dispatched = await call(tool, "dispatch", { runId, operationId, transport: "headless" }, workspace);
	assert.match(String(dispatched.error), /workflow_context_too_large.*briefs.*64000/);
	const store = openStore();
	const operation = store.getOperation(operationId);
	assert.equal(operation.status, "pending", "the refusal consumes no attempt");
	assert.equal(operation.transient_attempts, 0);
	assert.equal(store.operationBriefs(operationId).length, 1, "the brief stays queued for a smaller task");
});

test("prune reclaims a cancelled run's briefs with the run", async () => {
	const workspace = gitWorkspace("node-briefs-prune-");
	const dir = mkdtempSync(join(tmpdir(), "node-briefs-prune-home-"));
	dirs.push(dir);
	const tool = await toolIn(dir, [], () => {});
	const { runId, operationId } = await implementOperation(tool, workspace);
	await call(tool, "brief", { runId, operationId, brief: "guidance" }, workspace);
	assert.equal((await call(tool, "cancel", { runId }, workspace)).error, undefined);
	await new Promise(resolve => setTimeout(resolve, 5));
	const store = openStore();
	assert.equal(store.prune(0), 1);
	const db = new Database(process.env.DELEGATE_GRAPH_DB, { readonly: true });
	assert.deepEqual(db.query("SELECT * FROM operation_briefs").all(), []);
	db.close();
});

test("a seeded v18 database migrates to the current schema preserving every historical row", () => {
	const dir = mkdtempSync(join(tmpdir(), "node-briefs-migrate-"));
	dirs.push(dir);
	const dbPath = join(dir, "graph.db");
	const store = new GraphStore({ dbPath });
	const state = store.initRun("seeded-v18", "build", "Plan");
	const operation = store.next(state.runId).operations[0];
	assert.ok(operation);
	store.close();
	const seeded = new Database(dbPath);
	seeded.exec("DROP TABLE operation_briefs; ALTER TABLE runtime_attempts DROP COLUMN briefs_through_seq");
	seeded.exec(`DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (18)`);
	const tables = ["runs", "operations", "agents", "events", "runtime_attempts"] as const;
	const expected = Object.fromEntries(tables.map(table => {
		const columns = seeded.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name);
		return [table, { columns, rows: seeded.query<Record<string, unknown>, []>(`SELECT ${columns.join(",")} FROM ${table} ORDER BY rowid`).all() }];
	}));
	seeded.close();
	const migrated = new GraphStore({ dbPath });
	assert.equal(migrated.getRun(state.runId).story, "seeded-v18");
	migrated.close();
	const db = new Database(dbPath, { readonly: true });
	assert.equal(db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_version").get()?.version, CURRENT_SCHEMA_VERSION);
	for (const table of tables) {
		const observed = db.query<Record<string, unknown>, []>(`SELECT ${expected[table].columns.join(",")} FROM ${table} ORDER BY rowid`).all();
		assert.deepEqual(observed, expected[table].rows, `${table} rows changed during the v18 migration`);
	}
	assert.equal(db.query("PRAGMA foreign_key_check").get(), undefined);
	assert.ok(db.query<{ name: string }, []>("PRAGMA table_info(operation_briefs)").all().length > 0);
	db.close();
});
