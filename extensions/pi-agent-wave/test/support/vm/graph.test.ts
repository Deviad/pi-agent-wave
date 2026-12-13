import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GraphStore } from "../../../store.ts";
import { createHeadlessAcpxAttemptIdentity } from "../../../lib/acpx-types.ts";
import { RuntimeContentStore } from "../../../lib/runtime-content.ts";
import { stageRuntimeAgentFs } from "../../../lib/runtime-staging.ts";

const model = "openai-codex/gpt-5.6-sol";
const route = (role: string, capabilityFloor: string) => ({ role, capabilityFloor, tier: "exact" as const, chain: [model], thinking: "high", session: true, selectionSource: "model", promoted: false, promotionReason: null });

test("offline VM edit passes ordinary staging and stops at review", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-graph-"));
	const baseDir = join(root, "repo");
	const dbPath = join(root, "graph.db");
	const env = { ...process.env, HOME: root, AGENTFS_HOME: root, DELEGATE_GRAPH_DB: dbPath, GIT_CONFIG_NOSYSTEM: "1" };
	const run = (exe: string, ...args: string[]) => execFileSync(exe, args, { cwd: root, env, encoding: "utf8", timeout: 180000 }).trim();
	const git = (...args: string[]) => run("git", "-C", baseDir, ...args);
	let store = new GraphStore({ dbPath });
	try {
		mkdirSync(baseDir);
		git("init", "-q");
		const screen = join(baseDir, "screen.py");
		writeFileSync(screen, "old");
		writeFileSync(join(baseDir, "module.py"), "value = 42\n");
		git("add", ".");
		git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
		const baseRevision = git("rev-parse", "HEAD");
		const { runId } = store.initRun("vm", "build", "Offline fixture", {
			input: { kind: "model", model, reason: "offline identity only" },
			routes: [route("thinker", "planning"), route("implementer", "implementation"), route("reviewer", "review")],
		}, undefined, "runtime-v1");
		function begin(node: string, role: string) {
			const [op] = store.next(runId).operations;
			assert.equal(op.node, node);
			const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role, modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: "codex" });
			store.beginRuntimeAttempt({ identity, sessionId: role, requestId: node, policyDigest: store.policy(runId).digest });
			return identity.attemptKey;
		}
		const plan = begin("thinker_plan", "thinker");
		const outcome = { kind: "exited" as const, exitCode: 0 };
		store.settleRuntimeAttempt({ attemptKey: plan, outcome, candidate: { kind: "research", answer: store.retainRuntimeContent(Buffer.from("Edit screen")), sources: [] } });
		const ownedPaths = ["screen.py"];
		store.decideRuntimeCandidate({ attemptKey: plan, decision: "accepted", reason: "fixture plan", payload: { slices: [{ id: "one", name: "edit", task: "Edit screen", ownedPaths }] } });
		const attemptKey = begin("implement", "implementer");
		const edit = run("python3", "-B", join(import.meta.dirname, "graph_worker.py"), attemptKey, baseRevision);
		assert.equal(edit, "ACP edit");
		assert.equal(git("status", "--porcelain"), "");
		assert.equal(git("rev-parse", "HEAD"), baseRevision);
		run("agentfs", "init", "--base", baseDir, "delta");
		const delta = join(root, ".agentfs", "delta.db");
		run("agentfs", "fs", delta, "write", "/screen.py", edit);
		const snapshotPath = join(root, "closed.db");
		run("python3", "-c", "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); t=sqlite3.connect(sys.argv[2]); s.backup(t); t.execute('PRAGMA journal_mode=DELETE'); t.close(); s.close()", delta, snapshotPath);
		const content = new RuntimeContentStore(dbPath);
		const input = { agentFsExecutable: "agentfs", snapshotPath, baseDir, baseRevision, attemptKey, ownedPaths, readOnly: false };
		assert.throws(() => stageRuntimeAgentFs({ ...input, ownedPaths: ["module.py"] }, content), /unowned changes/);
		const staged = stageRuntimeAgentFs(input, content);
		assert.deepEqual(staged.changes.map(change => change.path), ownedPaths);
		store.settleRuntimeAttempt({ attemptKey, outcome, observation: { sessionId: "implementer", requestId: "implement", sessionOrigin: "expected", captureStatus: "empty", manifest: staged.manifest }, candidate: { kind: "coding", answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
		store.close();
		store = new GraphStore({ dbPath });
		const decision = { attemptKey, decision: "accepted" as const, reason: "verified fixture edit" };
		assert.throws(() => store.decideRuntimeCandidate(decision), /integration/);
		store.prepareRuntimeIntegration(attemptKey, staged.manifest);
		assert.equal(readFileSync(screen, "utf8"), "old");
		assert.equal(store.applyRuntimeIntegration(attemptKey, staged.manifest, "apply").state, "applied");
		assert.equal(readFileSync(screen, "utf8"), edit);
		assert.equal(git("status", "--porcelain"), "M screen.py");
		store.decideRuntimeCandidate(decision);
		assert.deepEqual(store.next(runId).operations.map(op => op.node), ["review"]);
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});
