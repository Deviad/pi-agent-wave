import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GraphStore, roleForNode } from "../store.ts";
import { Database } from "../sqlite.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function makeStore(root: string): GraphStore {
	return new GraphStore({ dbPath: join(root, "graph.db") });
}

function policy() {
	const model = "nosuchproviderxyz/dead-route";
	return { input: { kind: "model" as const, model, reason: "test" }, routes: ["thinker", "implementer", "reviewer", "tester", "auditor"].map((role) => ({ role, tier: "exact", chain: [model], thinking: "off", session: true, capabilityFloor: "planning", selectionSource: "model", promoted: false, promotionReason: null })) };
}

function seedHeadlessAttempt(store: GraphStore, root: string, runId: string, operationId: string, name: string) {
	const operation = store.getOperation(operationId);
	const role = roleForNode(operation.node);
	const model = "nosuchproviderxyz/dead-route";
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role, modelAttempt: operation.model_attempt, transientAttempt: operation.transient_attempts, selectedModel: model, agent: selectAcpAgent(model) });
	const dir = join(root, "attempts", name);
	mkdirSync(dir, { recursive: true });
	const cancelScript = join(dir, "cancel-acpx.sh");
	writeFileSync(cancelScript, `#!/bin/sh\nprintf '%s\\n' '{"action":"cancel_attempt","sessionName":"s","recordId":"s","attemptKey":"${identity.attemptKey}","cancelled":true,"structuredCancelled":true,"closed":true,"noSession":true}'\n`);
	chmodSync(cancelScript, 0o700);
	const agentId = store.registerAgent({ runId, name, node: operation.node, role, transport: "headless", policyDigest: store.policy(runId).digest, selectedModel: model, modelAttempt: 0, currentTask: operation.task, acpAgent: identity.agent, acpxRecordId: "s", acpxSessionId: "s", acpxState: "alive", acpxAttemptKey: identity.attemptKey, agentFsSessionId: "s", agentFsDbPath: join(dir, "delta.db"), acpxCancelScript: cancelScript });
	const attempt = store.beginRuntimeAttempt({ identity, sessionId: "s", requestId: null, policyDigest: store.policy(runId).digest, agentId });
	return { attempt, agentId, cancelScript, dir };
}

describe("cancelled and decided run notifications", () => {
	test("pendingCollectionNotifications omits cancelled runs and decided attempts; markRunCollectionNotified is idempotent", () => {
		const root = mkdtempSync(join(tmpdir(), "stale-notif-"));
		dirs.push(root);
		const store = makeStore(root);
		try {
			const runA = store.initRun("a", "build", "Plan A", policy(), undefined, "runtime-v1").runId;
			const runB = store.initRun("b", "build", "Plan B", policy(), undefined, "runtime-v1").runId;
			const opA = store.next(runA).operations[0];
			const opB = store.next(runB).operations[0];
			const a = seedHeadlessAttempt(store, root, runA, opA.id, "worker-a");
			const b = seedHeadlessAttempt(store, root, runB, opB.id, "worker-b");
			store.settleRuntimeAttempt({ attemptKey: a.attempt.attemptKey, outcome: { kind: "failed", exitCode: 1, error: "boom" } });
			store.settleRuntimeAttempt({
				attemptKey: b.attempt.attemptKey,
				outcome: { kind: "exited", exitCode: 0 },
				candidate: { kind: "research", answer: store.retainRuntimeContent(Buffer.from("plan-b")), sources: [] },
			});

			assert.equal(store.pendingCollectionNotifications([runA, runB]).length, 2);

			// Mark a decision row for run B's attempt (raw insert only for this FK-referenced audit table).
			const candidateId = store.runtimeAttempt(b.attempt.attemptKey).candidateId;
			assert.ok(candidateId);
			const raw = new Database(store.dbPath);
			try {
				raw.query("INSERT INTO runtime_decisions (attempt_key, candidate_id, decision, reason, decided_at) VALUES (?,?,?,?,?)")
					.run(b.attempt.attemptKey, candidateId, "rejected", "already decided", new Date().toISOString());
			} finally { raw.close(); }
			const afterDecision = store.pendingCollectionNotifications([runA, runB]);
			assert.deepEqual(afterDecision.map((row) => row.runId), [runA]);

			// Cancel run A directly in runs.state so collection_notified_at is still NULL beforehand.
			const raw2 = new Database(store.dbPath);
			try { raw2.query("UPDATE runs SET status='cancelled' WHERE id=?").run(runA); } finally { raw2.close(); }
			assert.equal(store.getRun(runA).status, "cancelled");
			assert.deepEqual(store.pendingCollectionNotifications([runA, runB]), []);

			// un-mark via fresh run C to test markRunCollectionNotified directly on a non-cancelled run too.
			const runC = store.initRun("c", "build", "Plan C", policy(), undefined, "runtime-v1").runId;
			const opC = store.next(runC).operations[0];
			const c = seedHeadlessAttempt(store, root, runC, opC.id, "worker-c");
			store.settleRuntimeAttempt({ attemptKey: c.attempt.attemptKey, outcome: { kind: "failed", exitCode: 1, error: "boom" } });
			const first = store.markRunCollectionNotified(runC);
			assert.equal(first, 1);
			const ts = store.collectionState(c.attempt.attemptKey).notifiedAt;
			assert.ok(ts);
			const second = store.markRunCollectionNotified(runC);
			assert.equal(second, 0);
			assert.equal(store.collectionState(c.attempt.attemptKey).notifiedAt, ts);
			assert.ok(a.attempt.attemptKey);
		} finally {
			store.close();
		}
	});

	test("reconcileCancelledRunOperations cancels leftover pending/running operations without touching ACPX provenance", () => {
		const root = mkdtempSync(join(tmpdir(), "stale-reconcile-"));
		dirs.push(root);
		const store = makeStore(root);
		try {
			const runId = store.initRun("r", "build", "Plan", policy(), undefined, "runtime-v1").runId;
			const operation = store.next(runId).operations[0];
			const seeded = seedHeadlessAttempt(store, root, runId, operation.id, "worker-reconcile");
			const before = store.runtimeAttempt(seeded.attempt.attemptKey);
			// Simulate old stuck data: run marked cancelled while operation row is still running.
			const raw = new Database(store.dbPath);
			try {
				raw.query("UPDATE runs SET status='cancelled' WHERE id=?").run(runId);
				assert.throws(() => store.reconcileCancelledRunOperations(runId, "inconsistent state"), /cancellation not current/);
				raw.query("UPDATE state SET status='cancelled' WHERE run_id=?").run(runId);
			} finally { raw.close(); }
			const count = store.reconcileCancelledRunOperations(runId, "reconciled by test");
			assert.equal(count, 1);
			const afterOp = store.getOperation(operation.id);
			assert.equal(afterOp.status, "cancelled");
			const afterAgent = store.agents(runId).find((row) => row.id === seeded.agentId);
			assert.equal(afterAgent?.status, "cancelled");
			assert.equal(afterAgent?.acpx_state, before ? "alive" : null);
			assert.equal(afterAgent?.acpx_attempt_key, seeded.attempt.attemptKey);
			assert.ok(store.collectionState(seeded.attempt.attemptKey).notifiedAt);
			assert.equal(store.reconcileCancelledRunOperations(runId, "reconciled by test"), 0);
		} finally {
			store.close();
		}
	});

	test("delegate_graph op=cancel marks run notifications notified and suppresses messenger delivery", async () => {
		const root = mkdtempSync(join(tmpdir(), "stale-cancel-tool-"));
		dirs.push(root);
		const saved = { agentDir: process.env.PI_CODING_AGENT_DIR, db: process.env.DELEGATE_GRAPH_DB };
		try {
			process.env.PI_CODING_AGENT_DIR = join(root, "agent");
			process.env.DELEGATE_GRAPH_DB = join(root, "graph.db");
			mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
			const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
			const runId = store.initRun("tabs", "build", "Plan the change", policy(), undefined, "runtime-v1").runId;
			const operation = store.next(runId).operations[0];
			const seeded = seedHeadlessAttempt(store, root, runId, operation.id, "dg-cancel-worker");
			store.settleRuntimeAttempt({ attemptKey: seeded.attempt.attemptKey, outcome: { kind: "exited", exitCode: 0 } });
			store.close();

			const { default: extension, stopAutoCollector } = await import(`../index.ts?stale-cancel=${Date.now()}`);
			try {
				let tool: Record<string, any> = {};
				extension({
					registerCommand() {}, on() {}, sendMessage() {}, registerMessageRenderer() {},
					registerTool(definition: Record<string, any>) { tool = definition; },
					exec: async (command: string, args: string[]) => {
						const result = spawnSync(command, args, { encoding: "utf8" });
						return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false };
					},
				} as unknown as ExtensionAPI);
				const result = await tool.execute("call", { op: "cancel", runId, reason: "test cancel" }, undefined, () => {}, {} as ExtensionContext);
				const body = JSON.parse(result.content[0].text);
				assert.equal(body.error, undefined, JSON.stringify(body));
				assert.equal(body.status, "cancelled");
				assert.deepEqual(body.failed, []);
				const verify = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
				try {
					assert.equal(verify.collectionState(seeded.attempt.attemptKey).notifiedAt !== null, true);
					assert.deepEqual(verify.pendingCollectionNotifications([runId]), []);
					assert.equal(verify.getOperation(operation.id).status, "cancelled");
				} finally { verify.close(); }
			} finally {
				stopAutoCollector();
			}
		} finally {
			Object.assign(process.env, { PI_CODING_AGENT_DIR: saved.agentDir, DELEGATE_GRAPH_DB: saved.db });
			if (saved.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			if (saved.db === undefined) delete process.env.DELEGATE_GRAPH_DB;
		}
	});
});
