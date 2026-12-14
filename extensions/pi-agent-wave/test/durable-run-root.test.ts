import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "../sqlite.ts";
import { DEFAULT_DB_PATH, GraphStore } from "../store.ts";

const SCRIPTS = new URL("../scripts", import.meta.url).pathname;
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(prefix: string): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	roots.push(root);
	return root;
}

function python(body: string, env: NodeJS.ProcessEnv = process.env): string {
	const result = spawnSync("python3", ["-c", `import sys, json\nsys.path.insert(0, ${JSON.stringify(SCRIPTS)})\nimport delegate_core as core\n${body}`], { encoding: "utf8", env: { ...env, PYTHONDONTWRITEBYTECODE: "1" } });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}

describe("durable run root", () => {
	test("init creates the run directory under <graph home>/runs with private modes, never under /tmp", () => {
		const graphHome = join(scratch("run-root-init-"), "graph");
		const env = { ...process.env, DELEGATE_GRAPH_DB: join(graphHome, "graph.db") };
		const init = spawnSync(process.execPath, ["--experimental-strip-types", join(SCRIPTS, "delegate.ts"), "--transport", "headless", "--", "init", "run-root-init"], { encoding: "utf8", env });
		assert.equal(init.status, 0, init.stderr);
		const runDir = realpathSync(init.stdout.trim());
		assert.equal(dirname(runDir), realpathSync(join(graphHome, "runs")));
		assert.equal(statSync(runDir).mode & 0o777, 0o700);
		assert.equal(statSync(join(graphHome, "runs")).mode & 0o777, 0o700);
		assert.ok(existsSync(join(runDir, "state.json")));
	});

	test("the launcher's default graph database is the store's DEFAULT_DB_PATH, and the run root sits beside it", () => {
		const { DELEGATE_GRAPH_DB: _unset, ...withoutOverride } = process.env;
		assert.equal(python("print(core.graph_db_path())", withoutOverride), DEFAULT_DB_PATH);
		assert.equal(python("print(core.run_root())", withoutOverride), join(dirname(DEFAULT_DB_PATH), "runs"));
		const override = join(scratch("run-root-env-"), "graph.db");
		assert.equal(python("print(core.run_root())", { ...process.env, DELEGATE_GRAPH_DB: override }), join(dirname(override), "runs"));
	});

	test("a run directory's name reduces the run and operation UUIDs to 8 characters, keeping the full label in state", () => {
		const graphHome = join(scratch("run-root-name-"), "graph");
		const env = { ...process.env, DELEGATE_GRAPH_DB: join(graphHome, "graph.db") };
		const label = "run_d34d01f4-a5f7-48d3-945c-8e2548e80a35-op_ed00d5ce-8a52-48e2-abea-4d7d00842fdf";
		const init = spawnSync(process.execPath, ["--experimental-strip-types", join(SCRIPTS, "delegate.ts"), "--transport", "headless", "--", "init", label], { encoding: "utf8", env });
		assert.equal(init.status, 0, init.stderr);
		const runDir = init.stdout.trim();
		const name = runDir.split("/").at(-1) ?? "";
		assert.match(name, /^delegate-graph-herdr-run-d34d01f4-op-ed00d5ce\.[^/]+$/);
		assert.ok(name.length <= 55, `the run directory name is ${name.length} characters: ${name}`);
		assert.equal(JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")).run_label, label, "the full label stays in state");
		assert.equal(python(`core.require_run_dir(${JSON.stringify(runDir)}); print("accepted")`, env), "accepted");
	});

	test("require_run_dir accepts the run root and, for one release, /tmp; it refuses anything else", () => {
		const graphHome = join(scratch("run-root-require-"), "graph");
		const env = { ...process.env, DELEGATE_GRAPH_DB: join(graphHome, "graph.db") };
		const durable = join(graphHome, "runs", "delegate-graph-herdr-durable.abc");
		const legacy = mkdtempSync(join("/tmp", "delegate-graph-herdr-legacy-test."));
		roots.push(legacy);
		const elsewhere = join(scratch("run-root-elsewhere-"), "delegate-graph-herdr-elsewhere.abc");
		for (const dir of [durable, legacy, elsewhere]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "state.json"), "{}"); }
		const verdict = (dir: string) => python(`
try:
    core.require_run_dir(${JSON.stringify(dir)}); print("accepted")
except core.DelegateError as error:
    print("refused")`, env);
		assert.equal(verdict(durable), "accepted");
		assert.equal(verdict(legacy), "accepted");
		assert.equal(verdict(elsewhere), "refused");
	});

	test("prune reclaims a run directory under the run root", () => {
		const graphHome = join(scratch("run-root-prune-"), "graph");
		mkdirSync(graphHome, { mode: 0o700 });
		const dbPath = join(graphHome, "graph.db");
		const store = new GraphStore({ dbPath });
		try {
			const runDirectory = join(graphHome, "runs", "delegate-graph-herdr-run-pruned-op-1.abc");
			const attempt = join(runDirectory, "acpx", "dg_pruned_thinker_0001");
			mkdirSync(attempt, { recursive: true, mode: 0o700 });
			writeFileSync(join(attempt, "cancel-acpx.sh"), "#!/bin/sh\n", { mode: 0o700 });
			const db = new Database(dbPath);
			db.query("INSERT INTO runs(id,story,graph_name,task,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run("run_pruned", "story", "build", "Old task", "cancelled", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
			db.query("INSERT INTO agents(id,run_id,name,node,role,transport,status,current_task,created_at,last_activity_at,acp_agent,acpx_record_id,acpx_session_id,acpx_state,acpx_attempt_key,agentfs_session_id,agentfs_db_path,herdr_pane_id,acpx_cancel_script) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
				.run("agent_pruned", "run_pruned", "dg_pruned_thinker_0001", "thinker_plan", "thinker", "headless", "running", "task", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", "pi", "record-1", "session-1", "settled", "run:op:thinker_plan:0:0:model:pi", "agentfs-1", join(attempt, "delta.db"), null, join(attempt, "cancel-acpx.sh"));
			db.close();
			assert.equal(store.prune(1), 1);
			assert.equal(existsSync(runDirectory), false);
		} finally { store.close(); }
	});
});
