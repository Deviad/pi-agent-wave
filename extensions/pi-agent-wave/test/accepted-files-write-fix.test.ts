import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fixtureAnswer } from "./support/review-report.ts";
import { GraphStore } from "../store.ts";
import { RuntimeContentStore } from "../lib/runtime-content.ts";
import { stageVmDelta } from "../lib/runtime-staging.ts";
import { resolveAcpxPlan } from "../scripts/acpx-plan.ts";

const HOST_HOME = homedir();
const VM_IMAGES = process.env.WAVE_TEST_IMAGE_DIR ?? join(HOST_HOME, ".cache", "pi-agent-wave");
const NO_SPAWN_SCRIPT = fileURLToPath(new URL("./support/no-spawn-headless-python.py", import.meta.url));
const SNAPSHOT_SCRIPT = fileURLToPath(new URL("../scripts/vm_snapshot.py", import.meta.url));
const MODEL = "nosuchproviderxyz/write-fix-fixture";
const OWNED = "frontend/src/documents/api";
const ADDED = `${OWNED}/documents.ts`;
const MATTERS = `${OWNED}/matters.ts`;
const REVIEW_FINDING = "Confirmed High: documents.ts must export formatDocument(name) and matters.ts must call formatDocument instead of formatMatter";

interface NoSpawnRecord {
	pid: number;
	runDir: string;
	attemptKey: string;
	node: string;
	readOnly: boolean;
	vmApplied: { path: string; revision: string; text: string }[] | null;
}

function record(value: unknown): Record<string, unknown> {
	assert.ok(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}
function parsed(value: unknown): Record<string, unknown> {
	const content = record(value).content as { text: string }[];
	return record(JSON.parse(content[0].text));
}
function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
function appliedFromStore(store: GraphStore, runId: string, tree: string) {
	return readAppliedViaIntegration(store, runId, tree);
}

async function fixture(t: test.TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "wave-write-fix-")));
	const repo = join(root, "repo");
	mkdirSync(repo);
	const agentHome = join(root, "home");
	const agentDir = join(agentHome, ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	const dbPath = join(root, "graph.db");
	const noSpawnLog = join(root, "no-spawn.jsonl");
	const shimPath = join(root, "python-shim.sh");

	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.name", "Fixture");
	git(repo, "config", "user.email", "fixture@example.invalid");
	mkdirSync(join(repo, OWNED), { recursive: true });
	writeFileSync(join(repo, MATTERS), "export function matter(name: string): string {\n\treturn name;\n}\n");
	writeFileSync(join(repo, `${OWNED}/pinned.ts`), "export const pinned = true;\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "fixture");

	writeFileSync(join(agentDir, "model-routing.jsonc"), JSON.stringify({
		default_tier: "tools",
		tiers: { tools: { models: [MODEL], thinking: "off", session: true } },
		roles: Object.fromEntries(["thinker", "implementer", "reviewer", "tester", "auditor", "searcher"].map((role) => [role, { tier: "tools" }])),
	}));
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({
		providers: {
			nosuchproviderxyz: {
				api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", apiKey: "offline-write-fix-key",
				models: [{ id: "write-fix-fixture", contextWindow: 128000, maxTokens: 16384 }],
			},
		},
	}));
	writeFileSync(shimPath, `#!/bin/sh\nexec python3 -B "${NO_SPAWN_SCRIPT}" "$@"\n`, { mode: 0o755 });
	chmodSync(shimPath, 0o755);

	const saved = { ...process.env };
	process.env.HOME = agentHome;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.DELEGATE_GRAPH_DB = dbPath;
	process.env.PI_WAVE_VM_IMAGES = VM_IMAGES;
	process.env.WAVE_TEST_NO_SPAWN_LOG = noSpawnLog;

	const loaded = await import(`../index.ts?write-fix=${encodeURIComponent(root)}`);
	const { default: extension } = loaded;
	let tool: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
	const startRuns: { code: number; stderr: string; args: string[] }[] = [];
	extension({
		registerCommand() {}, on() {}, sendMessage() {}, registerMessageRenderer() {},
		registerTool(definition) { if (definition.name === "delegate_graph") tool = definition; },
		exec: async (executable: string, args: string[], options?: { cwd?: string }) => {
			if (args.includes("start")) {
				// Run the real scripts/delegate.ts -> headless_delegate.py -> delegate_core.py -> vm_dispatch.configure
				// chain; only the final paid VM process spawn is replaced via PYTHON shim.
				const result = spawnSync(process.execPath, args, {
					cwd: options?.cwd,
					encoding: "utf8",
					env: { ...process.env, PYTHON: shimPath },
					timeout: 180_000,
					maxBuffer: 16 * 1024 * 1024,
				});
				startRuns.push({ code: result.status ?? -1, stderr: result.stderr ?? "", args });
				return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false };
			}
			const result = spawnSync(executable, args, { cwd: options?.cwd, encoding: "utf8", timeout: 120_000 });
			return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false };
		},
	} as ExtensionAPI);
	assert.ok(tool);
	const execute = async (params: Record<string, unknown>) =>
		parsed(await tool!.execute("fixture", params, undefined, () => {}, { cwd: repo, mode: "headless", ui: { notify() {} } } as unknown as ExtensionContext));
	const store = new GraphStore({ dbPath });
	const stubPids = new Set<number>();
	const launches = (): NoSpawnRecord[] => {
		if (!existsSync(noSpawnLog)) return [];
		return readFileSync(noSpawnLog, "utf8").trim().split("\n").filter(Boolean).map((line) => {
			const entry = record(JSON.parse(line));
			stubPids.add(Number(entry.pid));
			return entry as unknown as NoSpawnRecord;
		});
	};

	t.after(() => {
		for (const pid of stubPids) {
			try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
		}
		store.close();
		loaded.stopAutoCollector();
		rmSync(root, { recursive: true, force: true });
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	});

	function launchFor(attemptKey: string): NoSpawnRecord {
		const found = launches().find((entry) => entry.attemptKey === attemptKey);
		assert.ok(found, `expected real no-spawn start record for attempt ${attemptKey}`);
		return found;
	}

	function runSnapshotCli(tree: string, revision: string, payload: unknown) {
		return spawnSync("python3", ["-ISB", SNAPSHOT_SCRIPT, revision, "--owned"], {
			cwd: tree, input: JSON.stringify(payload), encoding: "utf8", timeout: 60_000,
		});
	}

	/** Drives a real projection build through plan -> real implement start -> accepted added file -> real review start -> review FAIL. */
	async function reachReviewFail() {
		const init = await execute({
			op: "init", story: "US-006 part A write fix", graph: "build",
			task: `Add ${ADDED} exporting formatDocument and use it from ${MATTERS}`,
			dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: "off" },
		});
		assert.equal(init.error, undefined, JSON.stringify(init));
		const runId = String(record(init.state).runId);
		assert.equal(store.workspaceModel(runId), "projection");
		const tree = store.buildWorkspace(runId);
		assert.ok(tree);
		const baseline = git(tree, "rev-parse", "HEAD");

		const planOp = store.next(runId).operations[0]!;
		assert.equal(planOp.node, "thinker_plan");
		const planIdentity = resolveAcpxPlan({ runId, operationId: planOp.id, role: "thinker", modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, transport: "headless", herdrAgent: "plan", herdrTabId: "plan", herdrPaneId: "plan" });
		store.beginRuntimeAttempt({ identity: planIdentity, sessionId: planIdentity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
		const slices = [{ id: "one", name: "documents", task: `Add ${ADDED} exporting formatDocument and use it in ${MATTERS}`, ownedPaths: [OWNED] }];
		store.settleRuntimeAttempt({ attemptKey: planIdentity.attemptKey, outcome: { kind: "exited", exitCode: 0 }, observation: { sessionId: planIdentity.sessionName, requestId: "1", sessionOrigin: "created", captureStatus: "complete" }, candidate: { kind: "research", answer: store.retainRuntimeContent(Buffer.from("one slice")), sources: [] } });
		store.decideRuntimeCandidate({ attemptKey: planIdentity.attemptKey, decision: "accepted", reason: "planned", payload: { slices } });

		// First implement: real start through the full VM preparation boundary on the clean baseline.
		const firstOp = store.next(runId).operations[0]!;
		assert.equal(firstOp.node, "implement");
		const first = await execute({ op: "dispatch", runId, operationId: firstOp.id, transport: "headless" });
		assert.equal(first.error, undefined, JSON.stringify(first));
		const firstKey = String(record(first.attempt).attemptKey);
		const firstSession = String(record(first.launch)["acpx-session"]);
		assert.ok(launchFor(firstKey));
		const input = { baseDir: tree, baseRevision: baseline, attemptKey: firstKey, ownedPaths: [OWNED] };
		const staged = stageVmDelta(input, {
			...input,
			edits: {
				[ADDED]: "export function formatDocument(name: string): string {\n\treturn 'doc:' + name;\n}\n",
				[MATTERS]: "import { formatDocument } from './documents';\nexport function matter(name: string): string {\n\treturn formatDocument(name);\n}\n",
			},
		}, new RuntimeContentStore(dbPath));
		store.settleRuntimeAttempt({ attemptKey: firstKey, outcome: { kind: "exited", exitCode: 0 }, observation: { sessionId: firstSession, requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: staged.manifest }, candidate: { kind: "coding", answer: store.retainRuntimeContent(Buffer.from("implemented documents.ts")), artifacts: [staged.manifest, ...staged.files], baseRevision: baseline } });
		const firstCandidateId = String(record(store.runtimeAttempt(firstKey)).candidateId);
		const integ = await execute({ op: "integrate", runId, operationId: firstOp.id, candidateId: firstCandidateId });
		assert.equal(integ.error, undefined, JSON.stringify(integ));
		const firstDecision = await execute({ op: "decide", runId, operationId: firstOp.id, candidateId: firstCandidateId, decision: "accepted", reason: "verified" });
		assert.equal(firstDecision.error, undefined, JSON.stringify(firstDecision));
		assert.ok(existsSync(join(tree, ADDED)), "accepted added file is applied uncommitted in the projection build worktree");

		// Read-only review dispatch through the real start path with the accepted projection.
		const reviewOp = store.next(runId).operations[0]!;
		assert.equal(reviewOp.node, "review");
		const review = await execute({ op: "dispatch", runId, operationId: reviewOp.id, transport: "headless" });
		assert.equal(review.error, undefined, JSON.stringify(review));
		const reviewKey = String(record(review.attempt).attemptKey);
		const reviewSession = String(record(review.launch)["acpx-session"]);
		const reviewLaunch = launchFor(reviewKey);
		assert.equal(reviewLaunch.readOnly, true);
		const reviewAppliedPath = join(reviewLaunch.runDir, "vm-applied.json");
		assert.ok(existsSync(reviewAppliedPath), "read-only review also receives vm-applied.json");
		const reviewAppliedText = readFileSync(reviewAppliedPath, "utf8");
		assert.ok(JSON.parse(reviewAppliedText).some((item: { path: string }) => item.path === ADDED));

		const reviewAnswer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, reviewKey, `${REVIEW_FINDING}\nVERDICT: FAIL`)));
		store.settleRuntimeAttempt({ attemptKey: reviewKey, outcome: { kind: "exited", exitCode: 0 }, observation: { sessionId: reviewSession, requestId: "1", sessionOrigin: "created", captureStatus: "complete" }, candidate: { kind: "research", answer: reviewAnswer, sources: [] } });
		const reviewCandidateId = String(record(store.runtimeAttempt(reviewKey)).candidateId);
		const reviewDecision = await execute({ op: "decide", runId, operationId: reviewOp.id, candidateId: reviewCandidateId, decision: "accepted", reason: "defects", verdict: "FAIL" });
		assert.equal(reviewDecision.error, undefined, JSON.stringify(reviewDecision));

		const fixOp = store.next(runId).operations[0]!;
		assert.equal(fixOp.node, "implement");
		assert.equal(fixOp.read_only, 0);
		return { runId, tree, baseline, fixOpId: fixOp.id, reviewAppliedText };
	}

	return { repo, treeRoot: root, store, execute, reachReviewFail, launchFor, runSnapshotCli, startRuns };
}

test("write fix iteration launches through real VM preparation with the accepted added file projected (US-006 part A shape)", async (t) => {
	const hasImages = existsSync(join(VM_IMAGES, "Image")) && existsSync(join(VM_IMAGES, "noble-server-cloudimg-arm64-root.tar.xz"));
	if (!hasImages) { t.skip(`pinned VM images not present in ${VM_IMAGES}`); return; }
	const fx = await fixture(t);
	const { runId, tree, baseline, fixOpId, reviewAppliedText } = await fx.reachReviewFail();

	// Box 1: write fix iteration dispatches for real, not just in-memory state.
	const fix = await fx.execute({ op: "dispatch", runId, operationId: fixOpId, transport: "headless" });
	assert.equal(fix.error, undefined, JSON.stringify(fix));
	assert.ok(record(fix.attempt).attemptKey);
	const fixKey = String(record(fix.attempt).attemptKey);
	const fixLaunch = fx.launchFor(fixKey);
	assert.equal(fixLaunch.readOnly, false);
	assert.equal(fixLaunch.node, "implement");

	// vm-applied.json exists, carries the added file at the base revision, and is byte-identical to the read-only review's.
	const appliedPath = join(fixLaunch.runDir, "vm-applied.json");
	assert.ok(existsSync(appliedPath), "vm-applied.json written for write fix iteration");
	const appliedText = readFileSync(appliedPath, "utf8");
	assert.equal(appliedText, reviewAppliedText);
	const applied = JSON.parse(appliedText) as { path: string; revision: string }[];
	assert.ok(applied.some((item) => item.path === ADDED && item.revision === baseline));
	assert.ok(applied.some((item) => item.path === MATTERS && item.revision === baseline));

	// Review findings reach the dispatched fix worker's task material.
	const taskText = readFileSync(join(fixLaunch.runDir, "task.md"), "utf8");
	const pagesPath = join(fixLaunch.runDir, "workflow-pages.json");
	const pagesText = existsSync(pagesPath) ? readFileSync(pagesPath, "utf8") : "";
	assert.ok((taskText + pagesText).includes("formatDocument") && (taskText + pagesText).includes("formatMatter"),
		"fix worker task carries the review finding text");

	// Real snapshot CLI: with the exact vm-applied.json projection the snapshot succeeds;
	// with the old behaviour (applied omitted -> []) the accepted added file triggers the pre-fix VM local conflict.
	const ownedPayload = JSON.parse(readFileSync(join(fixLaunch.runDir, "vm-build.json"), "utf8"));
	const withProjection = fx.runSnapshotCli(tree, ownedPayload.revision, { owned: ownedPayload.owned, applied: JSON.parse(appliedText) });
	assert.equal(withProjection.status, 0, withProjection.stderr);
	assert.ok(Object.keys(JSON.parse(withProjection.stdout)).includes(ADDED));
	const withoutProjection = fx.runSnapshotCli(tree, ownedPayload.revision, { owned: ownedPayload.owned, applied: [] });
	assert.notEqual(withoutProjection.status, 0, "without projecting accepted added file, snapshot must refuse the dirty owned path");
	assert.match(withoutProjection.stderr, /VM local conflict|owned|unexpected|extra/i);
});

test("real snapshot and dispatch refuse unrelated files, stale applied revisions and a moved worktree HEAD", async (t) => {
	const hasImages = existsSync(join(VM_IMAGES, "Image")) && existsSync(join(VM_IMAGES, "noble-server-cloudimg-arm64-root.tar.xz"));
	if (!hasImages) { t.skip(`pinned VM images not present in ${VM_IMAGES}`); return; }
	const fx = await fixture(t);
	const { runId, tree, baseline, fixOpId } = await fx.reachReviewFail();

	// Box 2 end-to-end through tool.execute -> index.ts -> delegate.ts -> delegate_core.py -> vm_snapshot.py.
	const foreign = join(tree, OWNED, "foreign.ts");
	writeFileSync(foreign, "unrelated local work\n");
	const refused = await fx.execute({ op: "dispatch", runId, operationId: fixOpId, transport: "headless" });
	assert.equal(refused.dispatched, false, JSON.stringify(refused));
	assert.equal(refused.blocked, "precondition");
	assert.match(String(refused.reason), /VM local conflict|foreign|preparation refused/i);
	assert.equal(record(refused.state).status, "awaiting_user", "unconfirmed VM preparation parks fail-closed");
	rmSync(foreign);

	const { RuntimeIntegration } = await import("../lib/runtime-integration.ts");
	const journal = new RuntimeIntegration(fx.store.dbPath);
	const applied = journal.acceptedVmFiles(runId, tree);
	journal.close();
	assert.ok(applied.some((item: { path: string }) => item.path === ADDED));
	const cleanAfterRemoval = fx.runSnapshotCli(tree, baseline, { owned: [OWNED], applied });
	assert.equal(cleanAfterRemoval.status, 0, cleanAfterRemoval.stderr);

	// Box 3: an accepted file recorded against a different revision does not project and conflicts.
	const wrongRevision = applied.map((item: { path: string; revision: string }) =>
		item.path === ADDED ? { ...item, revision: "0000000000000000000000000000000000000000" } : item);
	const staleResult = fx.runSnapshotCli(tree, baseline, { owned: [OWNED], applied: wrongRevision });
	assert.notEqual(staleResult.status, 0);
	assert.match(staleResult.stderr, /VM local conflict|documents\.ts/i);

	// Box 5: moving the build worktree HEAD off the pinned baseline is refused by real check_head.
	const current = git(tree, "rev-parse", "HEAD");
	assert.equal(current, baseline);
	git(tree, "add", ADDED, MATTERS);
	git(tree, "commit", "-qm", "move detached HEAD");
	assert.notEqual(git(tree, "rev-parse", "HEAD"), baseline);
	const movedHead = fx.runSnapshotCli(tree, baseline, { owned: [OWNED], applied });
	assert.notEqual(movedHead.status, 0);
	git(tree, "reset", "--hard", baseline);
	assert.equal(git(tree, "rev-parse", "HEAD"), baseline);
});
