import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finalizeRunDirectory } from "../index.ts";
import { GraphStore } from "../store.ts";
import { Database } from "../sqlite.ts";
import { assertRunDirectory, removeNamedChild, removeRunDirectory, runDirectoryOfCancelScript, RunDirectoryError, RUN_DIRECTORY_PREFIX } from "../lib/run-directory.ts";

/**
 * Regression tests for 2026-12-04: a run directory derived from a database row was removed recursively
 * without being checked, and the row named `/Users`. Every scratch tree here is built several levels deep
 * with a bystander file beside it, so a removal that climbs out is caught by the bystander disappearing
 * and can never reach anything outside the scratch tree.
 */

const scratchRoots: string[] = [];
afterEach(() => { for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

interface Tree { readonly top: string; readonly people: string; readonly home: string; readonly graphHome: string; readonly dbPath: string; readonly runRoot: string; readonly bystanders: readonly string[] }

/** `<top>/people/me` plays the home directory and `<top>/people/shared` the neighbour that was lost with it. */
function tree(): Tree {
	const top = realpathSync(mkdtempSync(join(tmpdir(), "run-directory-")));
	scratchRoots.push(top);
	const people = join(top, "people");
	const home = join(people, "me");
	const graphHome = join(home, "graph");
	const runRoot = join(graphHome, "runs");
	mkdirSync(runRoot, { recursive: true, mode: 0o700 });
	mkdirSync(join(people, "shared"), { recursive: true });
	const bystanders = [join(top, "top-file"), join(people, "shared", "document"), join(home, "dotfile"), join(graphHome, "graph-file"), join(runRoot, "not-a-run")];
	for (const file of bystanders) writeFileSync(file, "keep\n");
	return { top, people, home, graphHome, dbPath: join(graphHome, "graph.db"), runRoot, bystanders };
}

function runDirectory(t: Tree, label = "run-a-op-1.abc"): string {
	const directory = join(t.runRoot, `${RUN_DIRECTORY_PREFIX}${label}`);
	mkdirSync(join(directory, "acpx", "worker-1"), { recursive: true, mode: 0o700 });
	writeFileSync(join(directory, "state.json"), "{}\n");
	writeFileSync(join(directory, "acpx", "worker-1", "cancel-acpx.sh"), "#!/bin/sh\n", { mode: 0o700 });
	return directory;
}

function assertBystanders(t: Tree): void {
	for (const file of t.bystanders) assert.equal(existsSync(file), true, `${file} must survive`);
}

describe("run directory ownership", () => {
	test('unarchived adaptive journals survive recursive cleanup', () => {
		const t = tree();
		const directory = runDirectory(t);
		const journal = join(directory, 'acpx', 'worker', 'adaptive');
		mkdirSync(journal, { recursive: true });
		assert.throws(() => removeRunDirectory(t.dbPath, directory), /adaptive/);
		assert.ok(existsSync(journal));
		rmSync(journal, { recursive: true });
		writeFileSync(`${journal}-retaining`, 'pending sync');
		assert.throws(() => removeRunDirectory(t.dbPath, directory), /adaptive/);
	});

	test("a directory the launcher created inside the run root is accepted and removed", () => {
		const t = tree();
		const directory = runDirectory(t);
		assert.equal(assertRunDirectory(t.dbPath, directory), directory);
		assert.equal(removeRunDirectory(t.dbPath, directory), true);
		assert.equal(existsSync(directory), false);
		assert.equal(removeRunDirectory(t.dbPath, directory), false, "an already-removed run directory converges");
		assertBystanders(t);
	});

	test("every ancestor and neighbour of a run directory is refused and left intact", () => {
		const t = tree();
		const directory = runDirectory(t);
		// Paths inside the scratch tree are also handed to the removal itself. Paths outside it are only ever
		// checked, never handed to a function that removes: this test must stay harmless if the check regresses.
		const inside = [
			t.top, t.people, t.home, t.graphHome, t.runRoot,
			join(t.people, "shared"), join(t.runRoot, "not-a-run"), join(t.runRoot, RUN_DIRECTORY_PREFIX),
			join(directory, "acpx"), join(directory, "acpx", "worker-1"),
			join(t.home, `${RUN_DIRECTORY_PREFIX}outside-the-run-root`),
			join(directory, "..", ".."), `${directory}/../../..`,
		];
		const checkedOnly = ["/", dirname(t.top), `${directory}/../../../../..`, "", "   ", "relative/delegate-graph-herdr-x", `${directory}\n/`];
		for (const path of [...inside, ...checkedOnly]) assert.throws(() => assertRunDirectory(t.dbPath, path), RunDirectoryError, `assert must refuse ${JSON.stringify(path)}`);
		for (const path of inside) assert.throws(() => removeRunDirectory(t.dbPath, path), RunDirectoryError, `remove must refuse ${JSON.stringify(path)}`);
		for (const value of [undefined, null, 7, {}]) assert.throws(() => assertRunDirectory(t.dbPath, value), RunDirectoryError);
		assert.equal(existsSync(directory), true);
		assertBystanders(t);
	});

	test("a run directory that is a symbolic link is refused instead of followed", () => {
		const t = tree();
		const link = join(t.runRoot, `${RUN_DIRECTORY_PREFIX}link`);
		symlinkSync(t.people, link);
		assert.throws(() => removeRunDirectory(t.dbPath, link), RunDirectoryError);
		assertBystanders(t);
	});

	test("a run root reached through a symbolic link still owns its run directories", () => {
		const t = tree();
		const directory = runDirectory(t);
		const alias = join(t.top, "alias");
		symlinkSync(t.graphHome, alias);
		assert.equal(removeRunDirectory(join(alias, "graph.db"), join(alias, "runs", `${RUN_DIRECTORY_PREFIX}run-a-op-1.abc`)), true);
		assert.equal(existsSync(directory), false);
		assertBystanders(t);
	});

	test("a cancel script names a run directory only at <run>/acpx/<worker>/", () => {
		const t = tree();
		const directory = runDirectory(t);
		assert.equal(runDirectoryOfCancelScript(t.dbPath, join(directory, "acpx", "worker-1", "cancel-acpx.sh")), directory);
		// The shape that removed /Users: a script one level below a scratch directory inside the home.
		const scratch = join(t.home, "test-AbC123");
		mkdirSync(scratch);
		for (const script of [
			join(scratch, "cancel-1.sh"),
			join(directory, "cancel-acpx.sh"),
			join(directory, "acpx", "cancel-acpx.sh"),
			join(directory, "other", "worker-1", "cancel-acpx.sh"),
			join(t.home, "acpx", "worker-1", "cancel-acpx.sh"),
			"/tmp/cancel-1.sh", "cancel-acpx.sh", "",
		]) assert.throws(() => runDirectoryOfCancelScript(t.dbPath, script), RunDirectoryError, `must refuse ${JSON.stringify(script)}`);
		assert.throws(() => runDirectoryOfCancelScript(t.dbPath, null), RunDirectoryError);
		assertBystanders(t);
	});

	test("linked graph subdirectories cannot redirect run cleanup or evidence pruning", () => {
		const t = tree();
		const other = join(t.people, "shared");
		const name = `${RUN_DIRECTORY_PREFIX}unrelated`;
		mkdirSync(join(other, name));
		const alias = join(t.home, "second-graph");
		mkdirSync(alias);
		symlinkSync(other, join(alias, "runs"));
		assert.throws(() => removeRunDirectory(join(alias, "graph.db"), join(alias, "runs", name)), RunDirectoryError);
		assert.ok(existsSync(join(other, name)));
		for (const kind of ["evidence", "failures"]) {
			symlinkSync(other, join(alias, kind));
			assert.throws(() => removeNamedChild(join(alias, kind), name), RunDirectoryError);
			assert.ok(existsSync(join(other, name)));
		}
		assertBystanders(t);
	});

	test("a named child is removed only when the name is a single path component", () => {
		const t = tree();
		const evidence = join(t.graphHome, "evidence");
		mkdirSync(join(evidence, "run_one"), { recursive: true });
		for (const name of ["", ".", "..", "../..", "run_one/..", "a/b", join(t.people, "shared")]) assert.equal(removeNamedChild(evidence, name), false, `must refuse ${JSON.stringify(name)}`);
		assert.equal(existsSync(join(evidence, "run_one")), true);
		assert.equal(removeNamedChild(evidence, "run_one"), true);
		assert.equal(existsSync(join(evidence, "run_one")), false);
		assert.equal(existsSync(evidence), true);
		assertBystanders(t);
	});
});

describe("removal paths that start from a database row", () => {
	test("finalizing a directory outside the run root removes and copies nothing", () => {
		const t = tree();
		const store = new GraphStore({ dbPath: t.dbPath });
		try {
			// Scratch paths only, for the reason given above.
			for (const path of [t.people, t.home, t.graphHome, t.runRoot]) {
				const result: Record<string, unknown> = { settlementEvidencePath: join(path, "top-file") };
				assert.throws(() => finalizeRunDirectory(store, "run_x", path, result), RunDirectoryError);
				assert.equal(result.settlementEvidencePath, join(path, "top-file"), "a refused finalization rewrites nothing");
			}
			assertBystanders(t);
		} finally { store.close(); }
	});

	test("prune removes the run directory of a well-formed row and nothing for a malformed one", () => {
		const t = tree();
		const store = new GraphStore({ dbPath: t.dbPath });
		try {
			const owned = runDirectory(t, "run-pruned-op-1.abc");
			const scratch = join(t.home, "test-AbC123");
			mkdirSync(scratch);
			const db = new Database(t.dbPath);
			const insertRun = db.query("INSERT INTO runs(id,story,graph_name,task,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)");
			const insertAgent = db.query("INSERT INTO agents(id,run_id,name,node,role,transport,status,current_task,created_at,last_activity_at,acp_agent,acpx_record_id,acpx_session_id,acpx_state,acpx_attempt_key,agentfs_session_id,agentfs_db_path,herdr_pane_id,acpx_cancel_script) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
			const old = "2020-01-01T00:00:00.000Z";
			const rows: [string, string][] = [
				["run_good", join(owned, "acpx", "worker-1", "cancel-acpx.sh")],
				// One level below a scratch directory in the home: three levels up is the parent of the home.
				// Both malformed rows resolve inside the scratch tree, so a regression costs only scratch files.
				["run_shallow", join(scratch, "cancel-1.sh")],
				["run_home_acpx", join(t.home, "acpx", "worker-1", "cancel-acpx.sh")],
			];
			for (const [index, [runId, script]] of rows.entries()) {
				insertRun.run(runId, "story", "build", "Old task", "cancelled", old, old);
				insertAgent.run(`agent_${index}`, runId, `worker_${index}`, "thinker_plan", "thinker", "headless", "running", "task", old, old, "pi", `record-${index}`, `session-${index}`, "settled", `${runId}:op:thinker_plan:0:0:model:pi`, `agentfs-${index}`, join(dirname(script), "delta.db"), null, script);
			}
			db.close();
			assert.equal(store.prune(1), rows.length, "every old row is pruned from the database");
			assert.equal(existsSync(owned), false, "the well-formed row's run directory is removed");
			assert.equal(existsSync(scratch), true, "a malformed row removes no directory");
			assertBystanders(t);
		} finally { store.close(); }
	});
});

describe("a worker's recorded run directory (schema v17)", () => {
	test("the recorded directory is the answer, and is checked on every read", async () => {
		const { runDirectoryOfAgent } = await import("../lib/run-directory.ts");
		const t = tree();
		const directory = join(t.runRoot, `${RUN_DIRECTORY_PREFIX}recorded.abc`);
		mkdirSync(join(directory, "acpx", "worker-1"), { recursive: true });
		const script = join(directory, "acpx", "worker-1", "cancel-acpx.sh");
		assert.equal(runDirectoryOfAgent(t.dbPath, { run_directory: directory, acpx_cancel_script: script }), directory);
		assert.equal(runDirectoryOfAgent(t.dbPath, { run_directory: directory, acpx_cancel_script: null }), directory);
		// A row from before v17 has no record and falls back to the checked cancel-script location.
		assert.equal(runDirectoryOfAgent(t.dbPath, { run_directory: null, acpx_cancel_script: script }), directory);
		assert.equal(runDirectoryOfAgent(t.dbPath, { acpx_cancel_script: script }), directory);
	});

	test("a recorded path that is not a run directory, or that disagrees with the cancel script, is refused", async () => {
		const { runDirectoryOfAgent } = await import("../lib/run-directory.ts");
		const t = tree();
		const directory = join(t.runRoot, `${RUN_DIRECTORY_PREFIX}recorded.abc`);
		const other = join(t.runRoot, `${RUN_DIRECTORY_PREFIX}other.def`);
		mkdirSync(join(directory, "acpx", "worker-1"), { recursive: true });
		mkdirSync(join(other, "acpx", "worker-1"), { recursive: true });
		const script = join(directory, "acpx", "worker-1", "cancel-acpx.sh");
		for (const recorded of [t.top, t.runRoot, dirname(t.top), join(t.top, "elsewhere", `${RUN_DIRECTORY_PREFIX}x`), "relative/path", ""]) {
			assert.throws(() => runDirectoryOfAgent(t.dbPath, { run_directory: recorded, acpx_cancel_script: script }), RunDirectoryError, `must refuse ${JSON.stringify(recorded)}`);
		}
		assert.throws(() => runDirectoryOfAgent(t.dbPath, { run_directory: other, acpx_cancel_script: script }), RunDirectoryError);
		// A valid record does not rescue a cancel script with the wrong layout.
		assert.throws(() => runDirectoryOfAgent(t.dbPath, { run_directory: directory, acpx_cancel_script: join(t.top, "cancel-1.sh") }), RunDirectoryError);
		assert.throws(() => runDirectoryOfAgent(t.dbPath, { run_directory: null, acpx_cancel_script: null }), RunDirectoryError);
	});
});

describe("the store records and uses the run directory (schema v17)", () => {
	const identity = (script: string, n: number) => ({ acpAgent: "pi" as const, acpxRecordId: `record-${n}`, acpxSessionId: `session-${n}`, acpxState: "alive" as const, acpxAttemptKey: `attempt-${n}`, agentFsSessionId: `agentfs-${n}`, agentFsDbPath: join(dirname(script), "delta.db"), acpxCancelScript: script });

	test("registration records a checked run directory and refuses any other path without registering", () => {
		const t = tree();
		const store = new GraphStore({ dbPath: t.dbPath });
		try {
			const run = store.initRun("recorded", "research", "Read workspace");
			const owned = runDirectory(t, "run-recorded-op-1.abc");
			const script = join(owned, "acpx", "worker-1", "cancel-acpx.sh");
			const base = { runId: run.runId, node: "thinker_split" as const, role: "thinker", transport: "headless" as const, currentTask: "task" };
			const agentId = store.registerAgent({ ...base, name: "worker-ok", ...identity(script, 1), runDirectory: owned });
			assert.equal(store.agents(run.runId).find((agent) => agent.id === agentId)?.run_directory, owned);
			// Scratch paths only: each refused path resolves inside this test's tree.
			for (const [n, refused] of [t.people, t.home, t.graphHome, t.runRoot, runDirectory(t, "run-other-op-2.def")].entries()) {
				assert.throws(() => store.registerAgent({ ...base, name: `worker-bad-${n}`, ...identity(script, 10 + n), runDirectory: refused }), RunDirectoryError, `must refuse ${refused}`);
			}
			assert.equal(store.agents(run.runId).length, 1, "a refused registration leaves no row");
			assertBystanders(t);
		} finally { store.close(); }
	});

	test("prune goes by the recorded directory, and a row whose record and cancel script disagree removes nothing", () => {
		const t = tree();
		const store = new GraphStore({ dbPath: t.dbPath });
		try {
			const recorded = runDirectory(t, "run-recorded-op-1.abc");
			const disagreeing = runDirectory(t, "run-disagree-op-1.abc");
			const elsewhere = runDirectory(t, "run-elsewhere-op-1.abc");
			const db = new Database(t.dbPath);
			const insertRun = db.query("INSERT INTO runs(id,story,graph_name,task,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)");
			const insertAgent = db.query("INSERT INTO agents(id,run_id,name,node,role,transport,status,current_task,created_at,last_activity_at,acp_agent,acpx_record_id,acpx_session_id,acpx_state,acpx_attempt_key,agentfs_session_id,agentfs_db_path,herdr_pane_id,acpx_cancel_script,run_directory) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
			const old = "2020-01-01T00:00:00.000Z";
			const pending = runDirectory(t, 'run-pending-op-1.abc');
			const worker = join(pending, 'acpx', 'worker-1');
			mkdirSync(worker, { recursive: true });
			const marker = join(worker, 'adaptive-retaining');
			writeFileSync(marker, 'pending sync');
			const archive = join(t.graphHome, 'evidence', 'run_pending', 'adaptive-binding', 'adaptive');
			mkdirSync(archive, { recursive: true });
			const rows: [string, string, string][] = [
				['run_pending', join(worker, 'cancel-acpx.sh'), pending],
				["run_recorded", join(recorded, "acpx", "worker-1", "cancel-acpx.sh"), recorded],
				["run_disagree", join(elsewhere, "acpx", "worker-1", "cancel-acpx.sh"), disagreeing],
				// A recorded path that is not a run directory: the home of this scratch tree.
				["run_home", join(recorded, "acpx", "worker-1", "cancel-acpx.sh"), t.home],
			];
			for (const [index, [runId, script, directory]] of rows.entries()) {
				insertRun.run(runId, "story", "build", "Old task", "cancelled", old, old);
				insertAgent.run(`agent_${index}`, runId, `worker_${index}`, "thinker_plan", "thinker", "headless", "running", "task", old, old, "pi", `record-${index}`, `session-${index}`, "settled", `${runId}:op:thinker_plan:0:0:model:pi`, `agentfs-${index}`, join(dirname(script), "delta.db"), null, script, directory);
			}
			db.close();
			assert.equal(store.prune(1), rows.length - 1);
			assert.equal(store.agents('run_pending').length, 1);
			assert.ok(existsSync(marker) && existsSync(archive));
			rmSync(marker);
			assert.equal(store.prune(1), 1);
			assert.ok(!existsSync(pending) && !existsSync(archive));
			assert.equal(existsSync(recorded), false, "the recorded run directory is removed");
			assert.equal(existsSync(disagreeing), true, "a record its cancel script contradicts removes nothing");
			assert.equal(existsSync(elsewhere), true);
			assertBystanders(t);
		} finally { store.close(); }
	});

	test("a v16 store migrates to v17 with its rows intact and an empty record", () => {
		const t = tree();
		const first = new GraphStore({ dbPath: t.dbPath });
		const run = first.initRun("old", "research", "Read workspace");
		const agentId = first.registerAgent({ runId: run.runId, name: "old-worker", node: "thinker_split", role: "thinker", transport: "headless", currentTask: "task" });
		first.close();
		const old = new Database(t.dbPath);
		old.exec("ALTER TABLE agents DROP COLUMN run_directory; DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (16)");
		old.close();
		const store = new GraphStore({ dbPath: t.dbPath });
		try {
			const agent = store.agents(run.runId).find((item) => item.id === agentId);
			assert.equal(agent?.name, "old-worker");
			assert.equal(agent?.run_directory, null);
		} finally { store.close(); }
	});
});
