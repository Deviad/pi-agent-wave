import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { agentForModel, inspectRouteCredential, runDoctor } from "../scripts/doctor.mjs";
import { isolatedRouting } from "./support/isolated-routing.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";
import { requireRuntime } from "../require-runtime.ts";

const ROUTE_MODELS = ["openai-codex/gpt-6-astra", "claude-code/claude-opus-5", "alibaba/qwen3.8-flash", "z.ai-sub/glm-5.2", "lmstudio/qwen3.6-27b-mlx"];

describe("doctor ACPX and VM readiness", () => {
	test('Codex expiry check distinguishes refreshable and unusable without renewing', (t) => {
		const home = mkdtempSync(join(tmpdir(), 'codex-store-'));
		const original = process.env.CODEX_HOME;
		t.after(() => {
			if (original === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = original;
			rmSync(home, { recursive: true, force: true });
		});
		process.env.CODEX_HOME = home;
		function inspect(exp: number, refresh?: string) {
			const access = `fixture.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.fixture`;
			writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: access, refresh_token: refresh } }), { mode: 0o600 });
			return inspectRouteCredential('codex', ROUTE_MODELS[0], home);
		}
		assert.equal(inspect(1).usable, false);
		assert.deepEqual(inspect(1, 'fixture'), { usable: true, kind: 'oauth-refresh-required' });
		assert.equal(inspect(Math.floor(Date.now() / 1000) + 3600).kind, 'chatgpt');
	});
	test("Claude requires Pi OAuth, not an API key, and reports pending refresh offline", () => {
		const root = mkdtempSync(join(tmpdir(), "claude-doctor-"));
		try {
			const inspect = () => inspectRouteCredential("claude", ROUTE_MODELS[1], root);
			const store = (entry: object) => writeFileSync(join(root, "auth.json"), JSON.stringify({ "claude-code": entry }), { mode: 0o600 });
			store({ type: "api_key", key: "synthetic" });
			assert.equal(inspect().usable, false);
			const oauth = { type: "oauth", access: "sk-ant-oat" + "x".repeat(50), expires: 1 };
			store(oauth);
			assert.equal(inspect().usable, false);
			store({ ...oauth, refresh: "private" });
			assert.deepEqual(inspect(), { usable: true, kind: "oauth-refresh-required" });
			store({ ...oauth, expires: Date.now() + 60000 });
			assert.deepEqual(inspect(), { usable: true, kind: "oauth" });
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
	test("measurement preflight checks VM images and Pi OAuth without starting a worker", () => {
		const root = mkdtempSync(join(tmpdir(), "measure-preflight-"));
		try {
			const driver = fileURLToPath(new URL("./support/runtime-measure.ts", import.meta.url));
			const probe = () => spawnSync(process.execPath, ["--experimental-strip-types", driver, "--preflight", "--model", ROUTE_MODELS[1]], {
				env: { ...process.env, PI_CODING_AGENT_DIR: root, PI_WAVE_VM_IMAGES: root, PI_CLAUDE_OAUTH_TOKEN_FILE: driver }, encoding: "utf8",
			});
			assert.match(probe().stdout, /Pi claude-code OAuth required/);
			writeFileSync(join(root, "auth.json"), JSON.stringify({ "claude-code": { type: "oauth", access: "sk-ant-oat" + "x".repeat(50), expires: Date.now() + 60000 } }), { mode: 0o600 });
			const result = probe();
			assert.equal(result.status, 1);
			assert.match(result.stdout, /missing VM artifact: Image/);
			assert.match(result.stdout, /"workersStarted":0/);
			assert.doesNotMatch(result.stdout, /OAuth required|PI_CLAUDE_OAUTH_TOKEN_FILE|AgentFS/);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
	test("VM preflight does not execute AgentFS, even if image configuration is invalid", () => {
		const root = mkdtempSync(join(tmpdir(), "vm-preflight-"));
		const saved = { ...process.env };
		try {
			writeFileSync(join(root, "agentfs"), "#!/bin/sh\nexit 88\n", { mode: 0o700 });
			process.env.PATH = `${root}:${saved.PATH}`;
			process.env.PI_WAVE_VM_IMAGES = root;
			assert.doesNotThrow(() => requireRuntime());
			const result = runDoctor(["--agent-dir", root]);
			assert.equal(result.checks.some(entry => entry.check.startsWith("agentfs-")), false);
			assert.equal(result.checks.find(entry => entry.check === "vm-images")?.status, "fail");
			const pin = createHash("sha256").update("fixture").digest("hex");
			process.env.PI_WAVE_VM_GENERATION = pin;
			const base = join(root, "generations", pin);
			mkdirSync(base, { recursive: true });
			for (const name of ["manifest.json", "boot", "Image", "base.cpio"]) writeFileSync(join(base, name), "fixture");
			const status = () => runDoctor(["--agent-dir", root]).checks.find(entry => entry.check === "vm-images")?.status;
			assert.equal(status(), "ok");
			writeFileSync(join(base, "manifest.json"), "changed");
			assert.equal(status(), "fail");
		} finally {
			delete process.env.PI_WAVE_VM_GENERATION;
			delete process.env.PI_WAVE_VM_IMAGES;
			Object.assign(process.env, saved);
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reports exact mandatory runtimes and all three ACP adapters without credentials", () => {
		const result = runDoctor(["--agent-dir", join(process.env.HOME ?? "", ".pi", "agent")]);
		const checks = new Map(result.checks.map((entry) => [entry.check, entry]));
		for (const name of ["acpx-executable", "acpx-version", "acpx-pi-adapter", "acpx-codex-adapter", "acpx-claude-adapter"]) {
			assert.equal(checks.get(name)?.status, "ok", `${name}: ${checks.get(name)?.detail}`);
		}
		assert.equal(checks.get("acpx-version")?.detail, "0.13.2");
		assert.equal(checks.has("agentfs-version"), false);
		assert.ok(checks.has("vm-images"));
		assert.ok(checks.has("vm-platform"));
		assert.equal(checks.get("claude-pi-oauth")?.status, "warn");
		assert.match(checks.get("claude-pi-oauth")?.detail ?? "", /Pi claude-code OAuth/);
		assert.doesNotMatch(JSON.stringify(result.checks), /sk-|Bearer |accessToken|refreshToken/);
	});

	test("the doctor, TypeScript selector, and Python preflight all map a model to the same agent", () => {
		const driver = fileURLToPath(new URL("./support/provider-snapshot-driver.py", import.meta.url));
		const run = spawnSync("python3", [driver, "agent", "agent"], { cwd: process.cwd(), encoding: "utf8", timeout: 60_000 });
		assert.equal(run.status, 0, run.stderr);
		const python = JSON.parse(run.stdout).agents as Record<string, string>;
		for (const model of ROUTE_MODELS) {
			assert.equal(agentForModel(model), selectAcpAgent(model), `doctor.mjs drifted from lib/acpx-select.ts for ${model}`);
			assert.equal(python[model], selectAcpAgent(model), `delegate_core.py drifted from lib/acpx-select.ts for ${model}`);
		}
	});

	test("reports an unusable Codex route with the remedy instead of a silent dispatch failure", () => {
		const emptyCodexHome = mkdtempSync(join(tmpdir(), "doctor-codex-home-"));
		const saved = process.env.CODEX_HOME;
		const dirs: string[] = [];
		process.env.CODEX_HOME = emptyCodexHome;
		try {
			const { agent, routing, models } = isolatedRouting(dirs);
			const result = runDoctor(["--agent-dir", agent, "--routing", routing, "--models", models]);
			const entry = result.checks.find((candidate) => candidate.check === "route-credentials");
			assert.equal(entry?.status, "fail", JSON.stringify(entry));
			assert.match(entry?.detail ?? "", /codex: no credential at .*auth\.json; run codex logout && codex login \(openai-codex\//);
			assert.doesNotMatch(JSON.stringify(result.checks), /sk-|Bearer |accessToken|refreshToken/);
		} finally {
			for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
			if (saved === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = saved;
			rmSync(emptyCodexHome, { recursive: true, force: true });
		}
	});

	test("distinguishes a stored Pi provider entry from one materialized at dispatch", () => {
		assert.deepEqual(inspectRouteCredential("pi", "alibaba/qwen3.8-flash", "/unused-agent-dir"), { usable: true, kind: "materialized-at-dispatch" });
		const agentDir = mkdtempSync(join(tmpdir(), "doctor-agent-dir-"));
		try {
			writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ alibaba: { type: "api_key", key: "k" } }), { mode: 0o600 });
			assert.deepEqual(inspectRouteCredential("pi", "alibaba/qwen3.8-flash", agentDir), { usable: true, kind: "stored" });
			assert.deepEqual(inspectRouteCredential("pi", "z.ai-sub/glm-5.2", agentDir), { usable: true, kind: "materialized-at-dispatch" });
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});
