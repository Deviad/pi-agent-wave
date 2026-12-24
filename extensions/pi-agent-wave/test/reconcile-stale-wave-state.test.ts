import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { GraphStore, roleForNode } from "../store.ts";
import { viewerLabel } from "../lib/worker-view.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";
import { reconcileStaleWaveState, type ReconcileReport } from "../scripts/reconcile-stale-wave-state.ts";

const scriptPath = fileURLToPath(new URL("../scripts/reconcile-stale-wave-state.ts", import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function hashFile(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function policy() {
	return {
		input: { kind: "model" as const, model: "nosuchproviderxyz/dead-route", reason: "test" },
		routes: [{ role: "thinker", tier: "exact", chain: ["nosuchproviderxyz/dead-route"], thinking: "off", session: true, capabilityFloor: "planning", selectionSource: "model", promoted: false, promotionReason: null }],
	};
}

interface SeededWorker { operationId: string; attemptKey: string; role: string; dir: string }

function seedWorker(store: GraphStore, root: string, runId: string, label: string): SeededWorker {
	const op = store.next(runId).operations[0];
	const model = "nosuchproviderxyz/dead-route";
	const role = roleForNode(op.node);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role, modelAttempt: op.model_attempt, transientAttempt: op.transient_attempts, selectedModel: model, agent: selectAcpAgent(model) });
	const dir = join(root, "attempts", label);
	mkdirSync(dir, { recursive: true });
	const cancelScript = join(dir, "cancel-acpx.sh");
	writeFileSync(cancelScript, "#!/bin/sh\nexit 0\n");
	chmodSync(cancelScript, 0o700);
	const agentId = store.registerAgent({
		runId, name: `worker-${label}`, node: op.node, role, transport: "headless",
		policyDigest: store.policy(runId).digest, selectedModel: model, modelAttempt: 0, currentTask: op.task,
		acpAgent: identity.agent, acpxRecordId: "s", acpxSessionId: "s", acpxState: "alive",
		acpxAttemptKey: identity.attemptKey, agentFsSessionId: "s", agentFsDbPath: join(dir, "delta.db"), acpxCancelScript: cancelScript,
	});
	const attempt = store.beginRuntimeAttempt({ identity, sessionId: "s", requestId: null, policyDigest: store.policy(runId).digest, agentId });
	return { operationId: op.id, attemptKey: attempt.attemptKey, role, dir };
}

function makeWorld() {
	const root = mkdtempSync(join(tmpdir(), "reconcile-world-"));
	dirs.push(root);
	const dbPath = join(root, "graph.db");
	const store = new GraphStore({ dbPath });
	const r = policy();
	const cancelledRun = store.initRun("cancelled", "research", "cancelled run", r, undefined, "runtime-v1").runId;
	const activeRun = store.initRun("active", "research", "active run", r, undefined, "runtime-v1").runId;
	const parkedRun = store.initRun("parked", "research", "parked run", r, undefined, "runtime-v1").runId;
	const parkedSettled = store.initRun("parked-settled", "research", "parked settled", r, undefined, "runtime-v1").runId;

	const wCancelled = seedWorker(store, root, cancelledRun, "cancelled-worker");
	const wActive = seedWorker(store, root, activeRun, "active-worker");
	const wParked = seedWorker(store, root, parkedRun, "parked-worker");
	const wParkedSettled = seedWorker(store, root, parkedSettled, "parked-settled-worker");
	store.settleRuntimeAttempt({ attemptKey: wParkedSettled.attemptKey, outcome: { kind: "exited", exitCode: 0 } });
	store.close();

	// Simulate legacy stuck rows: runs marked cancelled in both tables while operations stay running and notifications unnotified.
	const raw = new DatabaseSync(dbPath);
	for (const id of [cancelledRun, parkedRun, parkedSettled]) {
		raw.prepare("UPDATE runs SET status='cancelled' WHERE id=?").run(id);
		raw.prepare("UPDATE state SET status='cancelled' WHERE run_id=?").run(id);
	}
	raw.prepare("UPDATE runs SET status='awaiting_user' WHERE id=?").run(parkedRun);
	raw.prepare("UPDATE state SET status='awaiting_user' WHERE run_id=?").run(parkedRun);
	raw.prepare("UPDATE runs SET status='awaiting_user' WHERE id=?").run(parkedSettled);
	raw.prepare("UPDATE state SET status='awaiting_user' WHERE run_id=?").run(parkedSettled);
	raw.close();

	writeFileSync(join(wParked.dir, "worker-result.json"), '{"done":true}\n');

	const labelOf = (role: string, key: string) => viewerLabel({ db: dbPath, role, key });
	const viewerCancelledId = "tab-view-cancelled";
	const viewerParkedUnsettledId = "tab-view-parked-unsettled";
	const viewerParkedSettledId = "tab-view-parked-settled";
	const viewerActiveId = "tab-view-active";
	const tabs = [
		{ tab_id: viewerCancelledId, label: labelOf(wCancelled.role, wCancelled.attemptKey) },
		{ tab_id: viewerParkedUnsettledId, label: labelOf(wParked.role, wParked.attemptKey) },
		{ tab_id: viewerParkedSettledId, label: labelOf(wParkedSettled.role, wParkedSettled.attemptKey) },
		{ tab_id: viewerActiveId, label: labelOf(wActive.role, wActive.attemptKey) },
		{ tab_id: "tab-decoy-hash", label: "Wave reviewer deadbeefdeadbeef" },
		{ tab_id: "tab-extra-suffix", label: `${labelOf(wCancelled.role, wCancelled.attemptKey)} extra` },
		{ tab_id: "tab-herdr-owned", label: `${cancelledRun}-thinker` },
	];
	const calls: { command: string; args: string[] }[] = [];
	let failCloseId: string | null = null;
	const exec = async (command: string, args: string[]) => {
		calls.push({ command, args });
		if (args[0] === "tab" && args[1] === "list") return { exitCode: 0, stdout: JSON.stringify({ result: { tabs } }), stderr: "" };
		if (args[0] === "tab" && args[1] === "close") {
			if (args[2] === failCloseId) return { exitCode: 1, stdout: "", stderr: "simulated herdr close failure" };
			return { exitCode: 0, stdout: "{}", stderr: "" };
		}
		throw new Error(`unexpected exec: ${command} ${args.join(" ")}`);
	};
	return {
		root, dbPath, exec, calls, tabs,
		cancelledRun, activeRun, parkedRun, parkedSettled,
		wCancelled, wActive, wParked, wParkedSettled,
		viewerCancelledId, viewerParkedUnsettledId, viewerParkedSettledId, viewerActiveId,
		setFailClose(id: string | null) { failCloseId = id; },
	};
}

function queryOne<T>(dbPath: string, sql: string, ...params: string[]): T {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try { return db.prepare(sql).get(...params) as T; } finally { db.close(); }
}

describe("reconcileStaleWaveState", () => {
	for (const target of ["activeRun", "cancelledRun"]) {
		test(`apply on ${target} never opens an unrelated rollback journal`, async () => {
			const w = makeWorld();
			const db = new DatabaseSync(w.dbPath);
			try {
				db.prepare(`INSERT INTO branch_rollbacks VALUES ('unrelated', ?, 'c', ?, 'oid', 'parent', '{}', 'intent', NULL, 'now')`).run(w.activeRun, w.wActive.attemptKey);
				const opened = db.prepare("SELECT 1 FROM sqlite_master WHERE name='runtime_integrations'");
				assert.equal(opened.get(), undefined);
				const report = await reconcileStaleWaveState({ dbPath: w.dbPath, runIds: [w[target]], apply: true, exec: w.exec });
				assert.equal(opened.get(), undefined, "startup recovery would create runtime_integrations for the unrelated intent");
				assert.equal(report.errors.length, target === "activeRun" ? 1 : 0);
			} finally { db.close(); }
		});
	}

	for (const change of ["resume", "reuse", "uncancel"]) {
		test(`apply rechecks a stale plan after ${change}`, async () => {
			const w = makeWorld();
			const runId = change === "uncancel" ? w.cancelledRun : w.parkedSettled;
			let listings = 0;
			const exec = async (command: string, args: string[]) => {
				const result = await w.exec(command, args);
				if (args[1] === "list" && ++listings === 1) {
					if (change === "reuse") {
						const tab = w.tabs.find(tab => tab.tab_id === w.viewerParkedSettledId);
						assert.ok(tab);
						tab.label = "unrelated";
					} else {
						const db = new DatabaseSync(w.dbPath);
						try {
							db.prepare("UPDATE runs SET status='active' WHERE id=?").run(runId);
							db.prepare("UPDATE state SET status='active' WHERE run_id=?").run(runId);
						} finally { db.close(); }
					}
				}
				return result;
			};
			const report = await reconcileStaleWaveState({ dbPath: w.dbPath, apply: true, runIds: [runId], exec });
			assert.deepEqual(w.calls.filter(call => call.args[1] === "close"), []);
			assert.deepEqual(report.tabsClosed, []);
			assert.ok(report.errors.some(error => error.includes(runId)));
			assert.equal(existsSync(join(w.root, "evidence", runId)), false);
			if (change === "uncancel") {
				assert.equal(queryOne<{status: string}>(w.dbPath, "SELECT status FROM operations WHERE run_id=?", runId).status, "running");
				assert.equal(queryOne<{collection_notified_at: string | null}>(w.dbPath, "SELECT collection_notified_at FROM runtime_attempts WHERE run_id=?", runId).collection_notified_at, null);
			}
		});
	}

	test("dry-run leaves DB hash/mtime untouched, writes zero evidence files, calls only tab list, plans exact matches", async () => {
		const w = makeWorld();
		const beforeHash = hashFile(w.dbPath);
		const beforeMtime = statSync(w.dbPath).mtimeMs;

		const report = await reconcileStaleWaveState({ dbPath: w.dbPath, apply: false, exec: w.exec, processes: () => [] });

		assert.equal(report.mode, "dry-run");
		assert.deepEqual(report.errors, []);
		assert.equal(hashFile(w.dbPath), beforeHash, "dry-run must not write any bytes to DB");
		assert.equal(statSync(w.dbPath).mtimeMs, beforeMtime);
		assert.equal(existsSync(join(dirname(w.dbPath), "evidence")), false, "dry-run creates no evidence files");
		assert.ok(w.calls.length > 0);
		for (const call of w.calls) {
			assert.equal(call.command, "herdr");
			assert.deepEqual(call.args, ["tab", "list"]);
		}
		assert.deepEqual(report.runsToReconcile, [w.cancelledRun]);
		assert.equal(report.cancelOperationsPlanned, 1);
		assert.equal(report.collectionNotificationsMarkedPlanned, 1);
		assert.deepEqual(report.tabsClosed.map((t) => t.tabId).sort(), [w.viewerCancelledId, w.viewerParkedSettledId].sort());
		for (const planned of report.tabsClosed) {
			assert.ok(planned.label.startsWith("Wave "));
			assert.equal(planned.label, w.tabs.find((t) => t.tab_id === planned.tabId)?.label);
		}
		// active run unsettled worker (no result file) is reported truthfully with hasResultFile false.
		assert.ok(report.uncollectedResults.some((row) => row.runId === w.activeRun && row.operationId === w.wActive.operationId && row.hasResultFile === false));
		const parkedItem = report.uncollectedResults.find((row) => row.runId === w.parkedRun);
		assert.ok(parkedItem);
		assert.equal(parkedItem.operationId, w.wParked.operationId);
		assert.equal(parkedItem.attemptKey, w.wParked.attemptKey);
		assert.equal(parkedItem.hasResultFile, true);
		assert.ok(!report.uncollectedResults.some((row) => row.attemptKey === w.wParkedSettled.attemptKey));
	});

	test("apply reconciles cancelled leftovers, marks notifications, closes only exact viewer tabs, retains evidence, never touches active/parked state", async () => {
		const w = makeWorld();
		const report = await reconcileStaleWaveState({ dbPath: w.dbPath, apply: true, exec: w.exec, processes: () => [] });
		assert.deepEqual(report.errors, []);
		assert.equal(report.mode, "apply");

		// closed viewer tabs: cancelled run's viewer + settled attempt on non-active run's viewer only.
		const closedIds = report.tabsClosed.map((t) => t.tabId).sort();
		assert.deepEqual(closedIds, [w.viewerCancelledId, w.viewerParkedSettledId].sort());
		assert.ok(!report.tabsClosed.some((t) => t.label === "Wave reviewer deadbeefdeadbeef"));

		const cancelledOps = queryOne<{ n: number }>(w.dbPath, "SELECT COUNT(*) AS n FROM operations WHERE run_id=? AND status='cancelled'", w.cancelledRun);
		assert.equal(cancelledOps.n, 1);
		const completedCount = queryOne<{ n: number }>(w.dbPath, "SELECT COUNT(*) AS n FROM operations WHERE run_id=? AND status='completed'", w.cancelledRun);
		assert.equal(completedCount.n, 0, "script never writes status='completed'");
		assert.equal(queryOne<{ n: number }>(w.dbPath, "SELECT COUNT(*) AS n FROM runtime_attempts WHERE run_id=? AND collection_notified_at IS NULL", w.cancelledRun).n, 0);

		// active and parked runs untouched: operations still running, outcome_json still NULL, notifications still NULL.
		for (const id of [w.activeRun, w.parkedRun]) {
			assert.equal(queryOne<{ status: string }>(w.dbPath, "SELECT status FROM operations WHERE run_id=?", id).status, "running");
			assert.equal(queryOne<{ outcome_json: string | null }>(w.dbPath, "SELECT outcome_json FROM runtime_attempts WHERE run_id=?", id).outcome_json, null);
			assert.equal(queryOne<{ collection_notified_at: string | null }>(w.dbPath, "SELECT collection_notified_at FROM runtime_attempts WHERE run_id=?", id).collection_notified_at, null);
		}

		// evidence JSON retained for touched runs.
		const evidenceDir = join(dirname(w.dbPath), "evidence", w.cancelledRun);
		const files = readdirSync(evidenceDir).filter((name) => name.startsWith("reconcile-stale-wave-state-"));
		assert.equal(files.length, 1);
		const saved = JSON.parse(readFileSync(join(evidenceDir, files[0]!), "utf8"));
		assert.equal(saved.runId, w.cancelledRun);

		// Second apply is idempotent: nothing left to reconcile and no duplicate failures.
		const second = await reconcileStaleWaveState({ dbPath: w.dbPath, apply: true, exec: w.exec, processes: () => [] });
		assert.deepEqual(second.errors, []);
		assert.deepEqual(second.runsToReconcile, []);
		assert.equal(second.cancelOperationsPlanned, 0);
	});

	test("apply with explicitly targeted active run records error, skips that run completely, and maps to exit code 1 in CLI", async () => {
		const w = makeWorld();
		const report = await reconcileStaleWaveState({ dbPath: w.dbPath, apply: true, runIds: [w.activeRun], exec: w.exec, processes: () => [] });
		assert.equal(report.errors.length, 1);
		assert.match(report.errors[0]!, new RegExp(w.activeRun));
		assert.deepEqual(report.tabsClosed, []);
		assert.equal(queryOne<{ status: string }>(w.dbPath, "SELECT status FROM operations WHERE run_id=?", w.activeRun).status, "running");
		// cancelledRun was not in --run list so it was not DB-reconciled either.
		assert.equal(queryOne<{ status: string }>(w.dbPath, "SELECT status FROM operations WHERE run_id=?", w.cancelledRun).status, "running");

		// Mixed explicit --run list: active skipped, cancelled still reconciled.
		const mixed = await reconcileStaleWaveState({ dbPath: w.dbPath, apply: true, runIds: [w.activeRun, w.cancelledRun], exec: w.exec, processes: () => [] });
		assert.equal(mixed.errors.length, 1);
		assert.equal(queryOne<{ status: string }>(w.dbPath, "SELECT status FROM operations WHERE run_id=?", w.cancelledRun).status, "cancelled");
		assert.equal(queryOne<{ status: string }>(w.dbPath, "SELECT status FROM operations WHERE run_id=?", w.activeRun).status, "running");
	});

	test("non-zero herdr tab close exit lands in errors, excludes tab from tabsClosed, and never throws", async () => {
		const w = makeWorld();
		w.setFailClose(w.viewerCancelledId);
		const report = await reconcileStaleWaveState({ dbPath: w.dbPath, apply: true, exec: w.exec, processes: () => [] });
		assert.ok(report.errors.some((err) => err.includes("simulated herdr close failure")));
		assert.ok(!report.tabsClosed.some((t) => t.tabId === w.viewerCancelledId));
		assert.ok(report.tabsClosed.some((t) => t.tabId === w.viewerParkedSettledId));
	});

	test("CLI: default dry-run exit 0 and DB unchanged, --help exit 0, unknown flag exit 2, --apply on active --run exits 1", async () => {
		const w = makeWorld();
		const fakeHerdr = join(w.root, "fake-herdr.sh");
		writeFileSync(fakeHerdr, '#!/bin/sh\nif [ "$1" = "tab" ] && [ "$2" = "list" ]; then\n  printf \'%s\\n\' \'{"result":{"tabs":[]}}\'\nfi\nexit 0\n');
		chmodSync(fakeHerdr, 0o755);

		const runCli = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", scriptPath, "--db", w.dbPath, "--herdr-bin", fakeHerdr, ...args], { encoding: "utf8", timeout: 60_000 });

		const beforeHash = hashFile(w.dbPath);
		const dry = runCli();
		assert.equal(dry.status, 0, dry.stderr);
		const dryReport = JSON.parse(dry.stdout) as ReconcileReport;
		assert.equal(dryReport.mode, "dry-run");
		assert.deepEqual(dryReport.errors, []);
		assert.equal(hashFile(w.dbPath), beforeHash);

		const help = runCli("--help");
		assert.equal(help.status, 0);
		assert.match(help.stdout, /--apply/);
		assert.match(help.stdout, /Runbook/);

		const unknown = runCli("--bogus");
		assert.equal(unknown.status, 2);
		assert.match(unknown.stderr, /unknown flag: --bogus/);

		const activeApply = runCli("--apply", "--run", w.activeRun);
		assert.equal(activeApply.status, 1, activeApply.stderr);
		const activeReport = JSON.parse(activeApply.stdout) as ReconcileReport;
		assert.ok(activeReport.errors.length > 0);
		assert.equal(queryOne<{ status: string }>(w.dbPath, "SELECT status FROM operations WHERE run_id=?", w.activeRun).status, "running");
	});
});
