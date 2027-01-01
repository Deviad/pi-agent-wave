import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { GraphStore, roleForNode } from "../store.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { RuntimeContentStore } from "../lib/runtime-content.ts";
import { parseRuntimeStagingManifest } from "../lib/runtime-staging.ts";
import { classifyFailure } from "../retry.ts";
import type { RuntimeAttempt } from "../lib/runtime-results.ts";

type ToolResult = { content: { type: string; text: string }[] };
type GraphTool = {
	parameters: { properties: { op: { anyOf: { const: string }[] } } };
	execute: (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: (update: unknown) => void, ctx: unknown) => Promise<ToolResult>;
};

const repo = fileURLToPath(new URL("..", import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "wave-recovered-settle-")));
const dbPath = join(root, "graph.db");
const scriptsDir = join(repo, "scripts");
const libDir = join(repo, "lib");

const stubBin = join(root, "bin");
mkdirSync(stubBin, { recursive: true });
writeFileSync(join(stubBin, "acpx"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'acpx 0.13.2'; exit 0; fi\nexit 1\n", { mode: 0o755 });
mkdirSync(join(root, "agent"), { recursive: true });
writeFileSync(join(root, "agent", "model-routing.jsonc"), JSON.stringify({ default_tier: "tools", tiers: { tools: { models: ["openai-codex/gpt-5.6-sol"], thinking: "off", session: true } } }));
writeFileSync(join(root, "agent", "models.json"), JSON.stringify({ providers: {} }));
process.env.DELEGATE_GRAPH_DB = dbPath;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.PATH = `${stubBin}:${process.env.PATH ?? ""}`;
delete process.env.HERDR_ENV;

let tool: GraphTool | undefined;
const { default: registerExtension } = await import(pathToFileURL(join(repo, "index.ts")).href);
(registerExtension as unknown as (pi: Record<string, unknown>) => void)({
	registerCommand() {}, on() {}, registerTool(d: GraphTool) { tool = d; },
	exec: async (command: string, args: string[]) => {
		const r = spawnSync(command, args, { encoding: "utf8", env: process.env, timeout: 90000 });
		return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", killed: r.signal != null };
	},
	sendMessage() {}, registerMessageRenderer() {},
});
assert.ok(tool);
const graphTool: GraphTool = tool;
const ctx = { ui: { notify() {}, setWidget() {} }, hasUI: false };

async function callTool(op: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
	const result = await graphTool.execute(op, { op, ...params }, undefined, () => {}, ctx);
	const text = result.content[0]?.text ?? "{}";
	return JSON.parse(text) as Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> {
	assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function makeGitRepo(name: string, withPkg = false): { dir: string; revision: string } {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: dir });
	if (withPkg) {
		mkdirSync(join(dir, "pkg"), { recursive: true });
		writeFileSync(join(dir, "pkg", "keep.txt"), "before\n");
	}
	writeFileSync(join(dir, "README.md"), "fixture repo\n");
	execFileSync("git", ["add", "."], { cwd: dir });
	execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-qm", "init"], { cwd: dir });
	return { dir: realpathSync(dir), revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim() };
}

interface Scenario {
	runId: string;
	operationId: string;
	node: string;
	baseDir: string;
	baseRevision: string;
	identity: ReturnType<typeof createHeadlessAcpxAttemptIdentity>;
	privateRunDir: string;
	attemptDir: string;
	resource: Record<string, unknown>;
}

function makeScenario(label: string, options: { graph: "research" | "build"; node: string; baseDir: string; baseRevision: string; owned?: string[]; readOnly?: boolean }): Scenario {
	const store = new GraphStore({ dbPath });
	try {
		const policy = {
			input: { kind: "model", model: "openai-codex/gpt-5.6-sol", reason: "partial recovery test" },
			routes: ["thinker", "implementer", "searcher", "reviewer", "tester", "auditor"].map((r) => ({
				role: r, tier: "exact", chain: ["openai-codex/gpt-5.6-sol"], thinking: "high", session: true,
				capabilityFloor: "planning", selectionSource: "model", promoted: false, promotionReason: null,
			})),
		};
		const run = store.initRun(`partial-${label}`, options.graph, "Recovered partial candidate task", policy, undefined, "runtime-v1");
		let operation = store.next(run.runId).operations[0]!;
		if (operation.node !== options.node) {
			const db = new DatabaseSync(dbPath);
			db.prepare("UPDATE operations SET node=? WHERE id=?").run(options.node, operation.id);
			db.prepare("UPDATE state SET current_node=? WHERE run_id=?").run(options.node, run.runId);
			db.close();
			operation = store.getOperation(operation.id);
		}
		const role = roleForNode(operation.node);
		const identity = createHeadlessAcpxAttemptIdentity({
			runId: run.runId, operationId: operation.id, role, modelAttempt: 0, transientAttempt: 0,
			selectedModel: "openai-codex/gpt-5.6-sol", agent: "codex",
		});
		const privateRunDir = join(root, "runs", `delegate-graph-herdr-${run.runId}-${operation.id}-${label}`);
		const attemptDir = join(privateRunDir, "acpx", `worker-${label}`);
		mkdirSync(join(attemptDir, "runtime-output"), { recursive: true });
		const acpxCancelScript = join(attemptDir, "cancel-acpx.sh");
		writeFileSync(acpxCancelScript, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		const agentId = store.registerAgent({
			runId: run.runId, name: `worker-${label}`, node: operation.node, role, transport: "headless", acpAgent: "codex",
			acpxRecordId: identity.sessionName, acpxSessionId: identity.sessionName, acpxState: "alive",
			acpxAttemptKey: identity.attemptKey, agentFsSessionId: identity.agentFsSession,
			agentFsDbPath: join(attemptDir, "delta.db"), acpxCancelScript, runDirectory: privateRunDir, currentTask: operation.task,
		});
		store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(run.runId).digest, agentId });
		const readOnly = options.readOnly ?? options.graph === "research";
		const resource: Record<string, unknown> = {
			agent: `worker-${label}`, execution: "acpx-agentfs", attempt_dir: attemptDir,
			worker_result: join(attemptDir, "worker-result.json"), worker_pid: null,
			base_dir: options.baseDir, base_revision: options.baseRevision, owned_paths: options.owned ?? [], read_only: readOnly,
			node: operation.node, run_dir: privateRunDir, acpx_session: "acp-session-1", acpx_session_name: identity.sessionName,
			acpx_cancel_script: acpxCancelScript, attempt_key: identity.attemptKey, acpx_attempt_key: identity.attemptKey,
			headless_stdout: join(attemptDir, "headless-stdout.log"),
			headless_stderr: join(attemptDir, "headless-stderr.log"),
		};
		return {
			runId: run.runId, operationId: operation.id, node: operation.node,
			baseDir: options.baseDir, baseRevision: options.baseRevision,
			identity, privateRunDir, attemptDir, resource,
		};
	} finally {
		store.close();
	}
}

function persistStateJson(sc: Scenario): void {
	writeFileSync(join(sc.privateRunDir, "state.json"), JSON.stringify({ resources: [sc.resource] }), { mode: 0o600 });
}

/** Launches a fake ACPX worker process that writes real ACP stream chunks inside a prompt, then parent-SIGKILLs it once emitted. */
async function spawnAndKillAcpxWorker(sc: Scenario, chunks: readonly string[]): Promise<number> {
	const streamPath = join(sc.attemptDir, "runtime-output", "worker.stdout.ndjson");
	const readyFile = join(sc.attemptDir, "emitted.ready");
	const stderrPath = join(sc.attemptDir, "fake-worker.stderr");
	const events = [
		{ jsonrpc: "2.0", id: 1, method: "session/new", params: {} },
		{ jsonrpc: "2.0", id: 1, result: { sessionId: "acp-session-1" } },
		{ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "acp-session-1", prompt: [{ type: "text", text: "Do the assigned task." }] } },
		...chunks.map((text) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-session-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } })),
	];
	const payload = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
	const childScript = [
		'const fs = require("node:fs");',
		`const fd = fs.openSync(${JSON.stringify(streamPath)}, "w", 0o600);`,
		`fs.writeSync(fd, ${JSON.stringify(payload)});`,
		"fs.fsyncSync(fd);",
		"fs.closeSync(fd);",
		`fs.writeFileSync(${JSON.stringify(readyFile)}, "ready", { mode: 0o600 });`,
		"setInterval(() => {}, 1000);",
	].join("\n");
	const errFd = openSync(stderrPath, "w", 0o600);
	const child = spawn(process.execPath, ["-e", childScript], { stdio: ["ignore", "ignore", errFd] });
	let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
	const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		child.once("exit", (code, signal) => { exited = { code, signal }; resolve({ code, signal }); });
	});
	try {
		const deadline = Date.now() + 15000;
		while (!existsSync(readyFile)) {
			if (exited) throw new Error(`fake ACPX worker exited early: code=${exited.code} signal=${exited.signal} stderr=${readFileSync(stderrPath, "utf8")} script=${childScript.slice(0, 300)}`);
			if (Date.now() > deadline) throw new Error(`fake ACPX worker did not emit chunks within 15s; stderr=${readFileSync(stderrPath, "utf8")}`);
			await new Promise((r) => setTimeout(r, 25));
		}
		child.kill("SIGKILL");
		const done = await exitPromise;
		assert.equal(done.signal, "SIGKILL");
		assert.ok(child.pid);
		sc.resource.worker_pid = child.pid;
		sc.resource.acpx_session = "acp-session-1";
		persistStateJson(sc);
		return child.pid as number;
	} finally {
		closeSync(errFd);
	}
}

function runtimeAttemptRow(operationId: string): { finished_at: string | null; candidate_json: string | null } {
	const db = new DatabaseSync(dbPath);
	try {
		const row = db.prepare("SELECT finished_at, candidate_json FROM runtime_attempts WHERE operation_id=? ORDER BY started_at DESC LIMIT 1").get(operationId) as { finished_at: string | null; candidate_json: string | null } | undefined;
		assert.ok(row, "runtime attempt row exists");
		return row;
	} finally {
		db.close();
	}
}

function integrationCount(candidateId: string): number {
	const db = new DatabaseSync(dbPath);
	try {
		const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_integrations'").get();
		if (!table) return 0;
		const row = db.prepare("SELECT count(*) AS n FROM runtime_integrations WHERE json_extract(manifest_json,'$.candidateId')=?").get(candidateId) as { n: number };
		return row.n;
	} finally {
		db.close();
	}
}

function graphCurrentNode(runId: string): string {
	const db = new DatabaseSync(dbPath);
	try {
		const row = db.prepare("SELECT current_node FROM state WHERE run_id=?").get(runId) as { current_node: string };
		return row.current_node;
	} finally {
		db.close();
	}
}

const scratchDirs: string[] = [];
after(async () => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("Box 1, 2 and 6: a SIGKILLed worker mid-answer settles via op=collect with partial candidate, real failed outcome and partial brief; graph unchanged until explicit decide", async () => {
	const repoDir = makeGitRepo("repo-box12");
	const sc = makeScenario("box12", { graph: "research", node: "search", baseDir: repoDir.dir, baseRevision: repoDir.revision, readOnly: true });
	const chunks = ["Partial finding: alpha ", "beta and ", "gamma (cut mid-sentence"];
	const expectedAnswer = chunks.join("");
	await spawnAndKillAcpxWorker(sc, chunks);

	const beforeRow = runtimeAttemptRow(sc.operationId);
	assert.equal(beforeRow.finished_at, null, "attempt not yet settled before collect");
	const watchView = await callTool("watch", { runId: sc.runId });
	assert.ok(watchView && typeof watchView === "object");
	assert.equal(runtimeAttemptRow(sc.operationId).candidate_json, null, "op=watch never recovers or settles a dead worker");

	const collected = await callTool("collect", { runId: sc.runId, operationId: sc.operationId });
	assert.equal(collected.recovered, true, JSON.stringify(collected));
	assert.equal(collected.settled, true);
	assert.equal(collected.candidate, "research");
	assert.equal(collected.recovered, true);
	const attempt = collected.attempt as RuntimeAttempt;
	assert.ok(attempt.candidate);
	assert.ok(attempt.candidate.answer);
	const content = new RuntimeContentStore(dbPath);
	const retained = content.read(attempt.candidate.answer, 16 * 1024 * 1024).toString("utf8");
	assert.equal(retained, expectedAnswer, "retained candidate content matches the exact emitted chunks");
	assert.equal(attempt.observation?.captureStatus, "incomplete");
	assert.equal(attempt.observation?.recovered, true);
	assert.equal(attempt.outcome?.kind, "failed");
	assert.notEqual(attempt.outcome?.kind, "completed");

	assert.equal(collected.currentNode, undefined); // state lives on collected.state
	const stateAfterCollect = record(collected.state);
	const operationAfterCollect = record(collected.operation);
	assert.equal(stateAfterCollect.currentNode, "search", "graph did not advance on recovery");
	assert.equal(stateAfterCollect.status, "active");
	assert.notEqual(operationAfterCollect.status, "completed");

	const note = String(collected.note);
	assert.match(note, /Recovered partial candidate from a dead worker/);
	assert.ok(note.includes(String(record(attempt.outcome).error)), "brief names the real failure reason");
	assert.match(note, /never auto-retried or auto-integrated/);

	// Only an explicit op=decide moves the run after the recovered settlement.
	const decided = await callTool("decide", { runId: sc.runId, operationId: sc.operationId, decision: "rejected", reason: "operator rejects partial finding" });
	const decidedState = record(decided.state);
	assert.equal(decidedState.status, "awaiting_user");
});

test("Box 4: a killed worker that emitted no answer text settles as transient worker-empty-answer with no candidate", async () => {
	const repoDir = makeGitRepo("repo-box4");
	const sc = makeScenario("box4", { graph: "research", node: "search", baseDir: repoDir.dir, baseRevision: repoDir.revision, readOnly: true });
	await spawnAndKillAcpxWorker(sc, []);

	const collected = await callTool("collect", { runId: sc.runId, operationId: sc.operationId });
	assert.equal(collected.recovered, true);
	const attempt = collected.attempt as RuntimeAttempt;
	assert.equal(attempt.candidate, null, "no candidate retained for an empty answer");
	assert.equal(attempt.outcome?.kind, "failed");
	const errorMessage = String(attempt.outcome?.error ?? "");
	assert.deepEqual(classifyFailure(errorMessage), { kind: "transient", reason: "worker-empty-answer" });
	assert.equal(record(collected.state).currentNode, "search");
	assert.equal(record(collected.state).status, "active");
});

test("Box 3: verdict extraction on recovered answers — absent VERDICT parks the verdict node, worker-written VERDICT: GREEN is honored", async () => {
	const repoDir = makeGitRepo("repo-box3");

	// Case A: no VERDICT line — brief steers rejected and run parks instead of advancing.
	const scA = makeScenario("box3a", { graph: "build", node: "test", baseDir: repoDir.dir, baseRevision: repoDir.revision, owned: ["pkg"], readOnly: false });
	await spawnAndKillAcpxWorker(scA, ["Tests executed partially: 3 of 5 suites ran and passed.", " Remaining suites not run."]);
	const collectA = await callTool("collect", { runId: scA.runId, operationId: scA.operationId });
	assert.equal(collectA.recovered, true, JSON.stringify(collectA));
	assert.equal(collectA.verdict, null);
	assert.equal(record(collectA.decide).decision, "rejected");
	assert.equal(record(collectA.decide).verdict, undefined);
	assert.equal(record(collectA.state).currentNode, "test");
	assert.equal(record(collectA.state).status, "active");
	const decideA = await callTool("decide", { runId: scA.runId, operationId: scA.operationId, decision: "rejected", reason: "partial report carries no VERDICT line" });
	assert.equal(record(decideA.state).status, "awaiting_user", "verdict node parks for the operator instead of advancing");
	assert.notEqual(record(decideA.state).currentNode, "audit");

	// Case B: worker itself wrote VERDICT: GREEN — verdict is surfaced and honored only via explicit op=decide.
	const scB = makeScenario("box3b", { graph: "build", node: "test", baseDir: repoDir.dir, baseRevision: repoDir.revision, owned: ["pkg"], readOnly: false });
	await spawnAndKillAcpxWorker(scB, ["All required suites ran cleanly.\n", "VERDICT: GREEN\n"]);
	const collectB = await callTool("collect", { runId: scB.runId, operationId: scB.operationId });
	assert.equal(collectB.recovered, true, JSON.stringify(collectB));
	assert.equal(collectB.verdict, "GREEN", "worker-written VERDICT line is honored as its own statement");
	assert.equal(record(collectB.decide).verdict, "GREEN");
	assert.equal(record(collectB.state).currentNode, "test", "even a positive VERDICT line never advances without explicit op=decide");
	const decideB = await callTool("decide", { runId: scB.runId, operationId: scB.operationId, decision: "accepted", verdict: "GREEN", reason: "worker reported GREEN itself" });
	assert.equal(record(decideB.state).currentNode, "audit");
});

test("Box 5: recovery is reachable only through op=collect; tool verb list unchanged and op=watch read-only", () => {
	assert.ok(graphTool);
	const verbs = graphTool.parameters.properties.op.anyOf.map((entry) => entry.const).sort();
	assert.deepEqual(verbs, ["brief", "cancel", "collect", "correct", "decide", "diagnostics", "dispatch", "init", "integrate", "next", "preview", "record", "resolve", "retry", "status", "watch"]);
});

/** Builds a real stopped VM journal (`request.db`) for `sc` using the production replay writer, launching no VM. */
function buildStoppedVmJournal(sc: Scenario, extraFiles: Record<string, string>, corruptChecksum = false): string {
	const vmDir = join(sc.privateRunDir, "vm");
	mkdirSync(vmDir, { recursive: true });
	const reqPath = join(vmDir, "request.json");
	const spec = {
		attempt: sc.identity.attemptKey, revision: sc.baseRevision, owned: ["pkg"], readOnly: false,
		policy: "default", source: { "pkg/keep.txt": "before\n" }, inputs: {},
	};
	const execReq = { attempt: sc.identity.attemptKey, command: ["echo", "ok"] };
	writeFileSync(reqPath, JSON.stringify(spec));
	writeFileSync(join(vmDir, "request.execution"), JSON.stringify(execReq));
	const tree: Record<string, string | null> = { pkg: null, "pkg/keep.txt": Buffer.from("before\n", "utf8").toString("base64") };
	for (const [name, contentText] of Object.entries(extraFiles)) tree[`pkg/${name}`] = Buffer.from(contentText, "utf8").toString("base64");
	const py = `
import sys, json
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(scriptsDir)})
sys.path.insert(0, ${JSON.stringify(libDir)})
from vm.replay import recover, digest
import sqlite3
db, exec_p, tree_json = sys.argv[1], sys.argv[2], sys.argv[3]
exec_req = json.loads(Path(exec_p).read_text())
tree = json.loads(tree_json)
recover(Path(db), exec_req, lambda: tree, None)
if sys.argv[4] == "corrupt":
    binding = digest("vm-v3-authenticated", json.dumps(exec_req, sort_keys=True))
    with sqlite3.connect(db) as conn:
        conn.execute("UPDATE fixture SET checksum=? WHERE id=1", (digest(binding, "tampered"),))
`;
	const built = spawnSync("python3", ["-B", "-c", py, join(vmDir, "request.db"), join(vmDir, "request.execution"), JSON.stringify(tree), corruptChecksum ? "corrupt" : "ok"], { encoding: "utf8", timeout: 60_000 });
	assert.equal(built.status, 0, built.stderr);
	sc.resource.vm_request = reqPath;
	return reqPath;
}

test("VM coding partial recovery stages from an already-stopped journal inventory without launching a VM, or falls back to answer-only when the journal is corrupt", async () => {
	const repoDir = makeGitRepo("repo-vm-stopped", true);
	const sc = makeScenario("vmstopped", { graph: "build", node: "implement", baseDir: repoDir.dir, baseRevision: repoDir.revision, owned: ["pkg"], readOnly: false });
	buildStoppedVmJournal(sc, { "new.ts": "export const answer = 42;\n", "empty.ts": "" });
	await spawnAndKillAcpxWorker(sc, ["Partial coding progress: wrote pkg/new.ts and pkg/empty.ts so far."]);

	const collected = await callTool("collect", { runId: sc.runId, operationId: sc.operationId });
	assert.equal(collected.recovered, true, JSON.stringify(collected));
	const attempt = collected.attempt as RuntimeAttempt;
	assert.equal(attempt.outcome?.kind, "failed");
	assert.equal(attempt.observation?.captureStatus, "incomplete");
	assert.ok(attempt.observation?.manifest, "staging manifest retained from stopped VM journal without a VM boot");
	const files = (collected.recoveredFiles ?? []) as { path: string; bytes: number; zeroByte: boolean }[];
	const byPath = new Map(files.map((f) => [f.path, f]));
	assert.deepEqual([...byPath.keys()].sort(), ["pkg/empty.ts", "pkg/new.ts"]);
	assert.equal(byPath.get("pkg/new.ts")?.bytes, Buffer.byteLength("export const answer = 42;\n"));
	assert.equal(byPath.get("pkg/empty.ts")?.bytes, 0);
	assert.equal(byPath.get("pkg/empty.ts")?.zeroByte, true);
	assert.deepEqual(collected.zeroByteFiles, ["pkg/empty.ts"], "op=collect surfaces zeroByteFiles list");
	assert.ok(String(collected.note).includes("pkg/empty.ts (0 bytes, size 0)"), String(collected.note));
	assert.match(String(collected.note), /WARNING size-0 files:.*pkg\/empty\.ts/);
	// Host workspace itself was never mutated by staging.
	assert.ok(!existsSync(join(repoDir.dir, "pkg", "new.ts")));
	assert.ok(attempt.candidateId);
	assert.equal(integrationCount(attempt.candidateId), 0, "no integration journal entry created by recovery");

	// Corrupt stopped journal checksum -> delta staging skipped, retained answer still settles as answer-only partial.
	const scBad = makeScenario("vmcorrupt", { graph: "build", node: "implement", baseDir: repoDir.dir, baseRevision: repoDir.revision, owned: ["pkg"], readOnly: false });
	buildStoppedVmJournal(scBad, { "new.ts": "export const x = 1;\n" }, true);
	const badAnswer = "Partial coding progress retained even though the stopped delta is corrupt.";
	await spawnAndKillAcpxWorker(scBad, [badAnswer]);
	const collectedBad = await callTool("collect", { runId: scBad.runId, operationId: scBad.operationId });
	assert.equal(collectedBad.recovered, true, JSON.stringify(collectedBad));
	const attemptBad = collectedBad.attempt as RuntimeAttempt;
	assert.ok(attemptBad.candidate);
	assert.equal(attemptBad.observation?.manifest ?? null, null, "no staging manifest when the VM delta cannot be trusted");
	const content = new RuntimeContentStore(dbPath);
	assert.equal(content.read(attemptBad.candidate.answer!, 16 * 1024 * 1024).toString("utf8"), badAnswer);
	assert.deepEqual((collectedBad.recoveredFiles ?? []) as unknown[], []);
	assert.equal(record(collectedBad.state).currentNode, "implement");
	assert.equal(record(collectedBad.state).status, "active");
});

test("Box 7 (VM journal): recovered coding candidate with real size-0 and nonzero files lists exact byte sizes and never integrates before explicit op=integrate/decide", async () => {
	const repoDir = makeGitRepo("repo-box7-vm", true);
	const sc = makeScenario("box7vm", { graph: "build", node: "implement", baseDir: repoDir.dir, baseRevision: repoDir.revision, owned: ["pkg"], readOnly: false });
	buildStoppedVmJournal(sc, { "always-empty.txt": "", "stable.txt": "Stable partial content\n" });
	const answerText = "Partial coding answer: staged files are in progress.";
	await spawnAndKillAcpxWorker(sc, [answerText]);

	const collected = await callTool("collect", { runId: sc.runId, operationId: sc.operationId });
	assert.equal(collected.recovered, true, JSON.stringify(collected));
	const attempt = collected.attempt as RuntimeAttempt;
	assert.equal(attempt.outcome?.kind, "failed", "real process failure recorded, never completed");
	assert.equal(attempt.observation?.captureStatus, "incomplete");
	assert.equal(attempt.observation?.recovered, true);
	assert.ok(attempt.observation?.manifest, "staging manifest retained");

	const files = (collected.recoveredFiles ?? []) as { path: string; bytes: number; zeroByte: boolean }[];
	const expectedStableBytes = Buffer.byteLength("Stable partial content\n", "utf8");
	const byPath = new Map(files.map((f) => [f.path, f]));
	assert.equal(byPath.get("pkg/always-empty.txt")?.bytes, 0);
	assert.equal(byPath.get("pkg/always-empty.txt")?.zeroByte, true);
	assert.equal(byPath.get("pkg/stable.txt")?.bytes, expectedStableBytes);
	assert.equal(byPath.get("pkg/stable.txt")?.zeroByte, false);
	assert.deepEqual(collected.zeroByteFiles, ["pkg/always-empty.txt"], "Box 7 op=collect surfaces zeroByteFiles list");

	const note = String(collected.note);
	assert.ok(note.includes("pkg/always-empty.txt (0 bytes, size 0)"), `note lists size-0 with byte count: ${note}`);
	assert.ok(note.includes("WARNING size-0 files:") && note.includes("pkg/always-empty.txt"), `note flags size-0 files: ${note}`);
	assert.ok(note.includes(`pkg/stable.txt (${expectedStableBytes} bytes)`), `note lists exact byte size of stable file: ${note}`);

	// Never integrated and graph never advanced until explicit tool calls.
	assert.ok(attempt.candidateId);
	assert.equal(integrationCount(attempt.candidateId), 0, "no integration journal entry exists before an explicit integration decision");
	assert.equal(record(collected.state).currentNode, "implement");
	assert.equal(record(collected.state).status, "active");

	const integrated = await callTool("integrate", { runId: sc.runId, operationId: sc.operationId, candidateId: attempt.candidateId });
	const integration = integrated.integration as { state?: string; candidateId?: string } | undefined;
	assert.ok(integration, `op=integrate returned ${JSON.stringify(integrated)}`);
	assert.equal(integration.state, "applied", `explicit op=integrate stages/applies the retained partial files cleanly: ${JSON.stringify(integrated)}`);
	assert.ok(integrationCount(attempt.candidateId) > 0);
	// Still no decision and no advancement after integrate alone; op=decide is required to move the graph.
	assert.equal(graphCurrentNode(sc.runId), "implement");
	const decided = await callTool("decide", { runId: sc.runId, operationId: sc.operationId, decision: "rejected", reason: "operator chooses not to accept partial fix" });
	assert.equal(record(decided.state).status, "awaiting_user");
});
