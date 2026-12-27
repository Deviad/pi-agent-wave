import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../sqlite.ts";
import { CURRENT_SCHEMA_VERSION, GraphStore } from "../store.ts";

const directories: string[] = [];

function legacyTableSnapshot(db: Database, table: "runs" | "operations" | "agents" | "events") {
	const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name);
	const rows = db.query<Record<string, unknown>, []>(`SELECT ${columns.join(",")} FROM ${table} ORDER BY rowid`).all();
	return { columns, rows };
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): { directory: string; dbPath: string; store: GraphStore } {
	const directory = mkdtempSync(join(tmpdir(), "acpx-store-v4-"));
	directories.push(directory);
	const dbPath = join(directory, "graph.db");
	return { directory, dbPath, store: new GraphStore({ dbPath }) };
}

test('v25: additive automatic bindings preserve unmarked definitions; no backfill on restart', () => {
	const {store, dbPath} = fixture();
	const {runId} = store.initRun('legacy', 'build', 'Plan');
	store.close();
	const db = new Database(dbPath);
	try {
		db.exec(`DROP TABLE IF EXISTS automatic_operations; DROP TABLE IF EXISTS automatic_runs;
			DELETE FROM schema_version WHERE version>25;`);
		const snapshot = () => JSON.stringify([db.query('SELECT * FROM runs').all(), db.query('SELECT * FROM graphs').all(),
			db.query('SELECT * FROM operations').all()]);
		const before = snapshot();
		const reopened = new GraphStore({dbPath});
		try {
			assert.equal(db.query('SELECT MAX(version) AS v FROM schema_version').get()?.v, 26);
			assert.equal(reopened.automaticView(runId), undefined);
			assert.equal(db.query('SELECT * FROM automatic_runs').get(), undefined);
			assert.equal(db.query('SELECT * FROM automatic_operations').get(), undefined);
			assert.equal(snapshot(), before);
			assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), []);
		} finally { reopened.close(); }
	} finally { db.close(); }
});

test("v24 advice migration rolls back atomically and concurrent reopens preserve historical results and decisions", async () => {
	const { store, dbPath } = fixture();
	const { runId } = store.initRun("historical", "build", "Plan");
	const operation = store.next(runId).operations[0];
	store.close();
	const db = new Database(dbPath);
	try {
		db.exec(`DROP TABLE IF EXISTS parked_advice; DROP TABLE IF EXISTS parked_capture_notices;
			DELETE FROM schema_version WHERE version>24;
			CREATE TRIGGER interrupt_advice BEFORE INSERT ON schema_version WHEN NEW.version=25
			BEGIN SELECT RAISE(ABORT,'interrupted advice migration'); END;`);
		db.query(`INSERT INTO runtime_attempts(attempt_key,run_id,operation_id,identity_json,outcome_json,candidate_json,candidate_id,
			started_at,finished_at,observation_json,collection_notified_at,collection_attempts,collection_first_seen_at)
			VALUES ('old',?,?,'{}','{"kind":"exited","exitCode":0}','{}','candidate','start','finish','{"sessionId":"old"}','notified',2,'seen')`).run(runId, operation.id);
		db.exec("INSERT INTO runtime_decisions(attempt_key,candidate_id,decision,reason,decided_at) VALUES ('old','candidate','rejected','historical','then')");
		const snapshot = () => JSON.stringify([db.query("SELECT * FROM runtime_attempts").all(), db.query("SELECT * FROM runtime_decisions").all()]);
		const before = snapshot();
		assert.throws(() => new GraphStore({ dbPath }), /interrupted advice migration/);
		assert.equal(db.query("SELECT name FROM sqlite_master WHERE name LIKE 'parked_%'").get(), undefined);
		assert.equal(db.query("SELECT MAX(version) AS v FROM schema_version").get()?.v, 24);
		db.exec("DROP TRIGGER interrupt_advice");
		const script = `import { GraphStore } from '${new URL("../store.ts", import.meta.url).href}';
			new GraphStore({dbPath: process.argv[1]}).close();`;
		await Promise.all([1, 2].map(() => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, dbPath])));
		new GraphStore({ dbPath }).close();
		assert.equal(db.query("SELECT MAX(version) AS v FROM schema_version").get()?.v, CURRENT_SCHEMA_VERSION);
		assert.equal(db.query("SELECT * FROM parked_advice").get(), undefined);
		assert.equal(snapshot(), before);
		assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
	} finally { db.close(); }
});

describe("GraphStore transport-aware provenance through schema v6", () => {
	test("migrates idempotently and round-trips complete private provenance", () => {
		const { dbPath, store } = fixture();
		const state = store.initRun("acpx-v4", "build", "Plan");
		const operation = store.next(state.runId).operations[0];
		assert.ok(operation);
		const agentId = store.registerAgent({
			runId: state.runId,
			name: "planner-1",
			node: operation.node,
			role: "thinker",
			transport: "herdr",
			herdrAgent: "dg-acpx-planner-1",
			tabId: "tab-1",
			currentTask: operation.task,
			acpAgent: "codex",
			acpxRecordId: "record-1",
			acpxSessionId: "session-1",
			acpxState: "alive",
			acpxAttemptKey: "run:op:0:0",
			agentFsSessionId: "agentfs-attempt-1",
			agentFsDbPath: "/tmp/attempt-1/delta.db",
			herdrPaneId: "pane-1",
			acpxCancelScript: "/tmp/cancel-1.sh",
		});
		const agent = store.agents(state.runId).find((candidate) => candidate.id === agentId);
		assert.equal(agent?.acp_agent, "codex");
		assert.equal(agent?.acpx_record_id, "record-1");
		assert.equal(agent?.acpx_session_id, "session-1");
		assert.equal(agent?.acpx_state, "alive");
		assert.equal(agent?.acpx_attempt_key, "run:op:0:0");
		assert.equal(agent?.agentfs_session_id, "agentfs-attempt-1");
		assert.equal(agent?.agentfs_db_path, "/tmp/attempt-1/delta.db");
		assert.equal(agent?.herdr_pane_id, "pane-1");
		assert.equal(agent?.acpx_cancel_script, "/tmp/cancel-1.sh");
		store.close();

		const reopened = new GraphStore({ dbPath });
		reopened.close();
		const db = new Database(dbPath, { readonly: true });
		const columns = db.query<{ name: string }, []>("PRAGMA table_info(agents)").all().map((row) => row.name);
		const version = db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_version").get()?.version;
		assert.deepEqual(columns.filter((name) => name.startsWith("acp") || name.startsWith("agentfs") || name === "herdr_pane_id"), ["acp_agent", "acpx_record_id", "acpx_session_id", "acpx_state", "acpx_attempt_key", "agentfs_session_id", "agentfs_db_path", "herdr_pane_id", "acpx_cancel_script"]);
		assert.equal(version, CURRENT_SCHEMA_VERSION);
		db.close();
	});

	for (const sourceVersion of [1, 2, 3, 4, 5]) {
		test(`migrates a directly seeded v${sourceVersion} database to v8 preserving rows`, () => {
			const { dbPath, store } = fixture();
			const state = store.initRun(`seeded-v${sourceVersion}`, "build", "Plan");
			const operation = store.next(state.runId).operations[0];
			assert.ok(operation);
			store.registerAgent({ runId: state.runId, name: "legacy-agent", node: operation.node, role: "thinker", transport: "herdr", herdrAgent: "legacy-herdr", tabId: "legacy-tab", herdrPaneId: "legacy-pane", currentTask: operation.task });
			store.close();
			const seeded = new Database(dbPath);
			seeded.exec("DROP TABLE runtime_decisions; DROP TABLE IF EXISTS runtime_adapters; DROP TABLE runtime_attempts; DROP TRIGGER IF EXISTS runs_result_contract_immutable; DROP TRIGGER IF EXISTS runs_result_contract_graph");
			seeded.exec("DROP TRIGGER agents_acpx_identity_insert; DROP TRIGGER agents_acpx_identity_update");
			if (sourceVersion <= 3) for (const column of ["acp_agent", "acpx_record_id", "acpx_session_id", "acpx_state", "acpx_attempt_key", "agentfs_session_id", "agentfs_db_path", "herdr_pane_id", "acpx_cancel_script"]) seeded.exec(`ALTER TABLE agents DROP COLUMN ${column}`);
			if (sourceVersion <= 2) seeded.exec("ALTER TABLE operations DROP COLUMN command_json");
			if (sourceVersion === 1) {
				for (const column of ["policy_json", "policy_digest"]) seeded.exec(`ALTER TABLE runs DROP COLUMN ${column}`);
				for (const column of ["model_attempt", "selected_model", "retry_reason", "fallback_reason"]) seeded.exec(`ALTER TABLE operations DROP COLUMN ${column}`);
				for (const column of ["policy_digest", "selected_model", "model_attempt"]) seeded.exec(`ALTER TABLE agents DROP COLUMN ${column}`);
			}
			if (sourceVersion >= 2) {
				seeded.query("UPDATE operations SET model_attempt=2, selected_model='legacy/model', retry_reason='retry', fallback_reason='fallback'").run();
				seeded.query("UPDATE agents SET policy_digest='legacy-policy', selected_model='legacy/model', model_attempt=2").run();
			}
			if (sourceVersion >= 3) seeded.query("UPDATE operations SET command_json=?").run(JSON.stringify({ executable: "printf", args: ["legacy"], cwd: "/tmp" }));
			seeded.exec(`DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (${sourceVersion})`);
			const expected = Object.fromEntries((["runs", "operations", "agents", "events"] as const).map((table) => [table, legacyTableSnapshot(seeded, table)]));
			seeded.close();
			const migrated = new GraphStore({ dbPath });
			assert.equal(migrated.getRun(state.runId).story, `seeded-v${sourceVersion}`);
			assert.equal("result_contract" in migrated.getRun(state.runId), false);
			assert.equal(migrated.agents(state.runId)[0]?.name, "legacy-agent");
			migrated.close();
			const db = new Database(dbPath, { readonly: true });
			assert.equal(db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_version").get()?.version, CURRENT_SCHEMA_VERSION);
			for (const table of ["runs", "operations", "agents", "events"] as const) {
				const observed = db.query<Record<string, unknown>, []>(`SELECT ${expected[table].columns.join(",")} FROM ${table} ORDER BY rowid`).all();
				assert.deepEqual(observed, expected[table].rows, `${table} legacy state changed during v${sourceVersion} migration`);
			}
			const legacyAgent = db.query<Record<string, unknown>, []>("SELECT acp_agent,acpx_record_id,acpx_session_id,acpx_state,acpx_attempt_key,agentfs_session_id,agentfs_db_path,herdr_pane_id,acpx_cancel_script FROM agents WHERE name='legacy-agent'").get();
			assert.ok(legacyAgent);
			assert.ok(Object.entries(legacyAgent).every(([key, value]) => sourceVersion >= 4 && key === "herdr_pane_id" ? value === "legacy-pane" : value === null));
			assert.equal(db.query("PRAGMA foreign_key_check").get(), undefined);
			assert.ok(db.query<{ name: string }, []>("PRAGMA table_info(agents)").all().some((row) => row.name === "herdr_pane_id"));
			db.close();
		});
	}

	test("repairs an interrupted partial v4 migration idempotently", () => {
		const { dbPath, store } = fixture();
		store.close();
		const interrupted = new Database(dbPath);
		interrupted.exec("DROP TRIGGER agents_acpx_identity_insert; DROP TRIGGER agents_acpx_identity_update");
		interrupted.exec("ALTER TABLE agents DROP COLUMN agentfs_db_path");
		interrupted.exec("DELETE FROM schema_version WHERE version=4; INSERT OR REPLACE INTO schema_version(version) VALUES (3)");
		interrupted.close();
		const repaired = new GraphStore({ dbPath });
		repaired.close();
		const db = new Database(dbPath, { readonly: true });
		const columns = db.query<{ name: string }, []>("PRAGMA table_info(agents)").all().map((row) => row.name);
		assert.ok(columns.includes("agentfs_db_path"));
		assert.equal(db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_version").get()?.version, CURRENT_SCHEMA_VERSION);
		db.close();
	});

	for (const retiredTransport of ["delegate", "opaque-delegate"]) {
		test(`normalizes retired ${retiredTransport} transport vocabulary into a readable legacy Herdr row`, () => {
			const { dbPath, store } = fixture();
			const state = store.initRun(`retired-${retiredTransport}`, "build", "Plan");
			const operation = store.next(state.runId).operations[0];
			assert.ok(operation);
			const agentId = store.registerAgent({ runId: state.runId, name: "retired-agent", node: operation.node, role: "thinker", transport: "herdr", herdrAgent: "retired-herdr", tabId: "retired-tab", herdrPaneId: "retired-pane", currentTask: operation.task });
			store.close();
			const seeded = new Database(dbPath);
			seeded.exec("DROP TRIGGER agents_acpx_identity_insert; DROP TRIGGER agents_acpx_identity_update");
			seeded.query("UPDATE agents SET transport=?, herdr_agent=NULL, tab_id=NULL, herdr_pane_id=NULL WHERE id=?").run(retiredTransport, agentId);
			seeded.exec(`DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (4)`);
			const before = seeded.query<{ transport: string }, []>("SELECT transport FROM agents WHERE id=?").get(agentId);
			const expected = legacyTableSnapshot(seeded, "agents").rows.map((row) => ({ ...row, transport: "<retired>" }));
			seeded.close();
			assert.equal(before?.transport, retiredTransport);

			const migrated = new GraphStore({ dbPath });
			const agent = migrated.agents(state.runId)[0];
			assert.equal(agent?.transport, "herdr");
			assert.equal(agent?.presentation_identity, null);
			assert.equal(agent?.name, "retired-agent");
			migrated.close();

			const db = new Database(dbPath, { readonly: true });
			assert.equal(db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_version").get()?.version, CURRENT_SCHEMA_VERSION);
			const after = db.query<Record<string, unknown>, []>("SELECT * FROM agents ORDER BY rowid").all().map((row) => ({ ...row, transport: "<retired>" }));
			assert.deepEqual(after, expected, `retired ${retiredTransport} row lost data during migration`);
			assert.equal(db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM agents").get()?.count, 1);
			assert.equal(db.query("PRAGMA foreign_key_check").get(), undefined);
			db.close();

			const reopened = new GraphStore({ dbPath });
			assert.equal(reopened.agents(state.runId)[0]?.transport, "herdr");
			reopened.close();
		});
	}

	test("keeps a complete Herdr identity when reclassifying a retired transport label", () => {
		const { dbPath, store } = fixture();
		const state = store.initRun("retired-complete-triple", "build", "Plan");
		const operation = store.next(state.runId).operations[0];
		assert.ok(operation);
		const agentId = store.registerAgent({ runId: state.runId, name: "visible-worker", node: operation.node, role: "thinker", transport: "herdr", herdrAgent: "agent", tabId: "tab", herdrPaneId: "pane-1", currentTask: operation.task });
		store.close();
		const seeded = new Database(dbPath);
		seeded.exec("DROP TRIGGER agents_acpx_identity_insert; DROP TRIGGER agents_acpx_identity_update");
		seeded.query("UPDATE agents SET transport='opaque-delegate' WHERE id=?").run(agentId);
		seeded.exec("DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (4)");
		seeded.close();

		const migrated = new GraphStore({ dbPath });
		assert.deepEqual(migrated.agents(state.runId)[0]?.presentation_identity, { kind: "herdr", agent: "agent", tabId: "tab", paneId: "pane-1" });
		migrated.close();
	});

	test("keeps failing closed when retired vocabulary hides partial ACPX provenance", () => {
		const { dbPath, store } = fixture();
		const state = store.initRun("retired-partial-acpx", "build", "Plan");
		const operation = store.next(state.runId).operations[0];
		assert.ok(operation);
		const agentId = store.registerAgent({
			runId: state.runId,
			name: "corrupt",
			node: operation.node,
			role: "thinker",
			transport: "herdr",
			herdrAgent: "agent",
			tabId: "tab",
			currentTask: operation.task,
			acpAgent: "pi",
			acpxRecordId: "record-1",
			acpxSessionId: "session-1",
			acpxState: "alive",
			acpxAttemptKey: "run:op:0:0",
			agentFsSessionId: "agentfs-attempt-1",
			agentFsDbPath: "/tmp/attempt-1/delta.db",
			herdrPaneId: "pane-1",
			acpxCancelScript: "/tmp/cancel-1.sh",
		});
		store.close();
		const seeded = new Database(dbPath);
		seeded.exec("DROP TRIGGER agents_acpx_identity_insert; DROP TRIGGER agents_acpx_identity_update");
		seeded.query("UPDATE agents SET transport='delegate', herdr_pane_id=NULL WHERE id=?").run(agentId);
		seeded.exec("DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (4)");
		seeded.close();
		assert.throws(() => new GraphStore({ dbPath }), /agents table contains invalid transport presentation identity/);
		const db = new Database(dbPath, { readonly: true });
		assert.equal(db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_version").get()?.version, 4);
		assert.equal(db.query<{ transport: string }, []>("SELECT transport FROM agents WHERE id=?").get(agentId)?.transport, "delegate");
		db.close();
	});

	test("rejects inconsistent partial identity already persisted at the database boundary", () => {
		const { dbPath, store } = fixture();
		const state = store.initRun("partial-persisted", "build", "Plan");
		const operation = store.next(state.runId).operations[0];
		assert.ok(operation);
		const id = store.registerAgent({ runId: state.runId, name: "legacy", node: operation.node, role: "thinker", transport: "herdr", herdrAgent: "agent", tabId: "tab", herdrPaneId: "pane", currentTask: operation.task });
		store.close();
		const db = new Database(dbPath);
		assert.throws(() => db.query("UPDATE agents SET acp_agent='pi' WHERE id=?").run(id), /complete ACPX provenance/);
		db.exec("DROP TRIGGER agents_acpx_identity_insert; DROP TRIGGER agents_acpx_identity_update");
		db.query("UPDATE agents SET acp_agent='pi' WHERE id=?").run(id);
		db.exec("DELETE FROM schema_version WHERE version=4; INSERT OR REPLACE INTO schema_version(version) VALUES (3)");
		db.close();
		assert.throws(() => new GraphStore({ dbPath }), /inconsistent partial ACPX\/AgentFS identity/);
	});

	test("rejects partial or unsupported ACPX identity while preserving legacy registration", () => {
		const { store } = fixture();
		const state = store.initRun("acpx-v4-validation", "build", "Plan");
		const operation = store.next(state.runId).operations[0];
		assert.ok(operation);
		const base = { runId: state.runId, node: operation.node, role: "thinker", transport: "herdr" as const, herdrAgent: "agent", tabId: "tab", herdrPaneId: "pane", currentTask: operation.task };
		assert.throws(() => store.registerAgent({ ...base, name: "partial", acpAgent: "pi" }), /complete ACPX provenance/);
		assert.throws(() => store.registerAgent({ ...base, name: "unsupported", acpAgent: "gemini", acpxRecordId: "r", acpxSessionId: "s", acpxState: "alive", acpxAttemptKey: "a", agentFsSessionId: "fs", agentFsDbPath: "/tmp/fs/delta.db", herdrPaneId: "pane", acpxCancelScript: "/tmp/cancel.sh" }), /unsupported ACPX agent/);
		assert.doesNotThrow(() => store.registerAgent({ ...base, name: "legacy" }));
		store.close();
	});
});
