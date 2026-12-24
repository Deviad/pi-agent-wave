import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GraphStore, roleForNode } from "../store.ts";
import { renderStatus, uncollectedFinishedOperations } from "../commands.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";
import { LAUNCH_GRACE_MS } from "../lib/liveness.ts";

function makeFixture() {
	const root = mkdtempSync(join(tmpdir(), "uncollected-status-"));
	const store = new GraphStore({ dbPath: join(root, "graph.db") });
	const policy = {
		input: { kind: "model" as const, model: "nosuchproviderxyz/dead-route", reason: "test" },
		routes: [{ role: "thinker", tier: "exact", chain: ["nosuchproviderxyz/dead-route"], thinking: "off", session: true, capabilityFloor: "planning", selectionSource: "model", promoted: false, promotionReason: null }],
	};
	const runId = store.initRun("u", "research", "research uncollected", policy, undefined, "runtime-v1").runId;
	const op = store.next(runId).operations[0];
	const model = "nosuchproviderxyz/dead-route";
	const role = roleForNode(op.node);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role, modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: selectAcpAgent(model) });
	const dir = join(root, "attempts", "worker-uncollected");
	mkdirSync(dir, { recursive: true });
	const cancelScript = join(dir, "cancel-acpx.sh");
	writeFileSync(cancelScript, "#!/bin/sh\nexit 0\n");
	chmodSync(cancelScript, 0o700);
	const agentId = store.registerAgent({
		runId, name: "worker-uncollected", node: op.node, role, transport: "headless",
		policyDigest: store.policy(runId).digest, selectedModel: model, modelAttempt: 0, currentTask: op.task,
		acpAgent: identity.agent, acpxRecordId: "s", acpxSessionId: "s", acpxState: "alive",
		acpxAttemptKey: identity.attemptKey, agentFsSessionId: "s", agentFsDbPath: join(dir, "delta.db"), acpxCancelScript: cancelScript,
	});
	const attempt = store.beginRuntimeAttempt({ identity, sessionId: "s", requestId: null, policyDigest: store.policy(runId).digest, agentId });
	return { root, store, runId, opId: op.id, node: op.node, agentId, attemptKey: attempt.attemptKey, dir };
}

function setOldLastActivity(fx: ReturnType<typeof makeFixture>) {
	const db = new DatabaseSync(join(fx.root, "graph.db"));
	db.prepare("UPDATE agents SET last_activity_at=? WHERE id=?").run(new Date(Date.now() - LAUNCH_GRACE_MS - 60_000).toISOString(), fx.agentId);
	db.close();
}

describe("uncollectedFinishedOperations and renderStatus", () => {
	test("(a) parked awaiting_user run with result file and dead worker is listed in uncollected section; guard allows op=collect", () => {
		const fx = makeFixture();
		try {
			writeFileSync(join(fx.dir, "worker-result.json"), '{"outcome":"done"}\n');
			setOldLastActivity(fx);
			const db = new DatabaseSync(join(fx.root, "graph.db"));
			db.prepare("UPDATE runs SET status='awaiting_user' WHERE id=?").run(fx.runId);
			db.prepare("UPDATE state SET status='awaiting_user' WHERE run_id=?").run(fx.runId);
			db.close();
			assert.equal(fx.store.getState(fx.runId).status, "awaiting_user");

			const list = uncollectedFinishedOperations(fx.store, fx.runId, { nowMs: Date.now(), processes: () => [] });
			assert.deepEqual(list.map((i) => ({ operationId: i.operationId, evidence: i.evidence })), [{ operationId: fx.opId, evidence: "result-file-present" }]);
			const text = renderStatus(fx.store, fx.runId, { processes: () => [] });
			assert.ok(text.includes("uncollected worker results (finished; this session does not capture them automatically):"));
			assert.ok(text.includes(`${fx.opId} | node=${fx.node} | agent=worker-uncollected | evidence=result-file-present | next=call delegate_graph with op="collect" runId="${fx.runId}" operationId="${fx.opId}", then review with op="status" and record op="decide"`));
			// index.ts op=collect guard is `(!current.outcome && op.status !== 'running')` -> must be false so collect is not refused.
			const current = fx.store.runtimeAttemptByOperation(fx.opId);
			const opRow = fx.store.getOperation(fx.opId);
			assert.ok(current && !current.outcome);
			assert.equal(opRow.status, "running");
			assert.equal(!current.outcome && opRow.status !== "running", false);
		} finally {
			fx.store.close();
			rmSync(fx.root, { recursive: true, force: true });
		}
	});

	for (const change of ["status='pending'", "agent_id=NULL"]) {
		test(`does not recommend a refused collect after ${change}`, () => {
			const fx = makeFixture();
			const db = new DatabaseSync(fx.store.dbPath);
			try {
				writeFileSync(join(fx.dir, "worker-result.json"), "{}");
				db.prepare(`UPDATE operations SET ${change} WHERE id=?`).run(fx.opId);
				assert.deepEqual(uncollectedFinishedOperations(fx.store, fx.runId), []);
				assert.doesNotMatch(renderStatus(fx.store, fx.runId), /next=call delegate_graph with op="collect"/);
			} finally {
				db.close();
				fx.store.close();
				rmSync(fx.root, { recursive: true, force: true });
			}
		});
	}

	test("worker-process-gone evidence when no result file and process table readable and empty", () => {
		const fx = makeFixture();
		try {
			setOldLastActivity(fx);
			const list = uncollectedFinishedOperations(fx.store, fx.runId, { nowMs: Date.now(), processes: () => [] });
			assert.equal(list.length, 1);
			assert.equal(list[0]?.evidence, "worker-process-gone");
		} finally {
			fx.store.close();
			rmSync(fx.root, { recursive: true, force: true });
		}
	});

	test("processes() returning null with no result file is NOT listed (workerLiveness returns unknown)", () => {
		const fx = makeFixture();
		try {
			setOldLastActivity(fx);
			assert.deepEqual(uncollectedFinishedOperations(fx.store, fx.runId, { nowMs: Date.now(), processes: () => null }), []);
			const text = renderStatus(fx.store, fx.runId, { processes: () => null });
			assert.ok(!text.includes("uncollected worker results (finished; this session does not capture them automatically):"));
		} finally {
			fx.store.close();
			rmSync(fx.root, { recursive: true, force: true });
		}
	});

	test("(c) a live worker (recent last_activity_at or matching process row, no result file) is not listed", () => {
		const fx = makeFixture();
		try {
			assert.deepEqual(uncollectedFinishedOperations(fx.store, fx.runId, { nowMs: Date.now(), processes: () => [] }), []);
			setOldLastActivity(fx);
			assert.deepEqual(uncollectedFinishedOperations(fx.store, fx.runId, { nowMs: Date.now(), processes: () => [`node worker ${fx.dir}`] }), []);
		} finally {
			fx.store.close();
			rmSync(fx.root, { recursive: true, force: true });
		}
	});

	test("(b) an attempt that already has an outcome is not in the uncollected section, even with result file present", () => {
		const fx = makeFixture();
		try {
			writeFileSync(join(fx.dir, "worker-result.json"), '{"outcome":"done"}\n');
			fx.store.settleRuntimeAttempt({ attemptKey: fx.attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "research", answer: fx.store.retainRuntimeContent(Buffer.from("answer")), sources: [] } });
			assert.deepEqual(uncollectedFinishedOperations(fx.store, fx.runId, { processes: () => [] }), []);
			const text = renderStatus(fx.store, fx.runId, { processes: () => [] });
			assert.ok(!text.includes("uncollected worker results (finished; this session does not capture them automatically):"));
		} finally {
			fx.store.close();
			rmSync(fx.root, { recursive: true, force: true });
		}
	});
});
