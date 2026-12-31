import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { GraphStore } from "../store.ts";
import { Database } from "../sqlite.ts";

function identity(path: string, directory = false): string {
	const stat = statSync(path, { bigint: true });
	if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(`Unexpected fixture entry ${path}`);
	return `${stat.dev}:${stat.ino}`;
}

function makeGeneration(images: string, content: string): string {
	const pin = createHash("sha256").update(content).digest("hex");
	const base = join(images, "generations", pin);
	mkdirSync(base, { recursive: true, mode: 0o700 });
	writeFileSync(join(base, "manifest.json"), content, { mode: 0o400 });
	return pin;
}

test("retiring marker, replaced lease inode and changed manifest fail closed and recover after unmark", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-gen-lease-"));
	const dbPath = join(root, "graph.db");
	const env = { ...process.env };
	const store = new GraphStore({ dbPath });
	try {
		process.env.PI_WAVE_VM_IMAGES = root;
		delete process.env.PI_WAVE_VM_GENERATION;
		const pin = makeGeneration(root, "lease-generation-manifest");
		process.env.PI_WAVE_VM_GENERATION = pin;
		const base = join(root, "generations", pin);
		const manifest = join(base, "manifest.json");
		const id = store.initRun("pinned", "research", "fixture").runId;
		assert.deepEqual(store.vmGeneration(id), { images: root, pin });

		// A retirement guard blocks new pins and revalidates existing leases.
		mkdirSync(join(base, ".retiring"), { mode: 0o700 });
		assert.throws(() => store.initRun("blocked-by-retire", "research", "fixture"), /generation/);
		assert.throws(() => store.vmGeneration(id), /generation/);
		rmSync(join(base, ".retiring"), { recursive: true });
		assert.deepEqual(store.vmGeneration(id), { images: root, pin });

		// Replacing the published manifest inode (same content, new inode) breaks the hard-linked lease.
		const saved = readFileSync(manifest);
		const oldIno = statSync(manifest).ino;
		rmSync(manifest);
		writeFileSync(manifest, saved, { mode: 0o400 });
		assert.notEqual(statSync(manifest).ino, oldIno);
		assert.throws(() => store.vmGeneration(id), /generation/);
		const fresh = store.initRun("fresh-after-replace", "research", "fixture").runId;
		assert.deepEqual(store.vmGeneration(fresh), { images: root, pin });
		assert.throws(() => store.vmGeneration(id), /generation/);

		// Editing manifest bytes in place changes its digest away from the pin and fails every lease.
		chmodSync(manifest, 0o600);
		writeFileSync(manifest, "tampered");
		chmodSync(manifest, 0o400);
		assert.throws(() => store.vmGeneration(fresh), /generation/);
	} finally {
		for (const name of ["PI_WAVE_VM_IMAGES", "PI_WAVE_VM_GENERATION"]) {
			if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
		}
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("graph definition hash tamper is refused and a pinned run keeps policy and topology across upgrade and restart", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-gen-def-"));
	const dbPath = join(root, "graph.db");
	const env = { ...process.env };
	let store = new GraphStore({ dbPath });
	try {
		process.env.PI_WAVE_VM_IMAGES = root;
		const pinA = makeGeneration(root, "generation-A");
		const pinB = makeGeneration(root, "generation-B-upgrade");
		process.env.PI_WAVE_VM_GENERATION = pinA;
		const a = store.initRun("same-task", "research", "identical task").runId;
		process.env.PI_WAVE_VM_GENERATION = pinB;
		const b = store.initRun("same-task", "research", "identical task").runId;

		const db = new Database(dbPath);
		let defA: Record<string, unknown>, defB: Record<string, unknown>;
		try {
			const rowA = db.query<{ definition_json: string }, [string]>("SELECT definition_json FROM graphs WHERE run_id=?").get(a)!;
			const rowB = db.query<{ definition_json: string }, [string]>("SELECT definition_json FROM graphs WHERE run_id=?").get(b)!;
			defA = JSON.parse(rowA.definition_json);
			defB = JSON.parse(rowB.definition_json);
			assert.equal(store.getRun(a).policy_digest, store.getRun(b).policy_digest);
			assert.equal(store.getRun(a).policy_json, store.getRun(b).policy_json);
			db.query("UPDATE graphs SET definition_json=? WHERE run_id=?").run(JSON.stringify({ ...defB, extra: true }), b);
			assert.throws(() => store.vmGeneration(b), /Conflicting VM graph definition/);
		} finally {
			db.close();
		}
		assert.equal(defA.generation && (defA.generation as { pin: string }).pin, pinA);
		const cleanA = { ...defA }, cleanB = { ...defB };
		delete cleanA.generation;
		delete cleanB.generation;
		assert.deepEqual(cleanA, cleanB, "graph definition besides generation is unchanged");

		store.close();
		process.env.PI_WAVE_VM_GENERATION = pinB;
		store = new GraphStore({ dbPath });
		assert.equal(store.vmGeneration(a)?.pin, pinA, "active run stays on pinA across restart and pinB upgrade");
	} finally {
		for (const name of ["PI_WAVE_VM_IMAGES", "PI_WAVE_VM_GENERATION"]) {
			if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
		}
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcileGeneration removes an uncommitted pending lease on store open and keeps a committed one", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-gen-reconcile-"));
	const dbPath = join(root, "graph.db");
	let store = new GraphStore({ dbPath });
	try {
		const pin = makeGeneration(root, "reconcile-manifest");
		const base = join(root, "generations", pin);
		const prevImages = process.env.PI_WAVE_VM_IMAGES;
		const prevGen = process.env.PI_WAVE_VM_GENERATION;
		process.env.PI_WAVE_VM_IMAGES = root;
		process.env.PI_WAVE_VM_GENERATION = pin;
		let committedRun: string;
		try {
			committedRun = store.initRun("committed", "research", "fixture").runId;
		} finally {
			if (prevImages === undefined) delete process.env.PI_WAVE_VM_IMAGES; else process.env.PI_WAVE_VM_IMAGES = prevImages;
			if (prevGen === undefined) delete process.env.PI_WAVE_VM_GENERATION; else process.env.PI_WAVE_VM_GENERATION = prevGen;
		}

		const orphanRun = `run_${randomUUID()}`;
		const evidence = join(dirname(dbPath), "evidence");
		const orphanFolder = join(evidence, orphanRun);
		mkdirSync(orphanFolder, { recursive: true, mode: 0o700 });
		const orphanLease = join(orphanFolder, "vm-manifest.json");
		linkSync(join(base, "manifest.json"), orphanLease);
		const target = `${dbPath}.vm-link-pending`;
		writeFileSync(target, [identity(dbPath), orphanRun, identity(orphanFolder, true), identity(orphanLease)].join(" "), { mode: 0o600 });

		store.close();
		store = new GraphStore({ dbPath });
		assert.equal(existsSync(orphanLease), false, "uncommitted pending lease removed");
		assert.equal(existsSync(target), false, "pending marker cleared");
		assert.deepEqual(store.vmGeneration(committedRun), { images: root, pin });
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("per-run network marker refuses a changed network mode and invalid mode fails closed", async () => {
	const root = mkdtempSync(join(tmpdir(), "wave-vm-net-"));
	const env = { ...process.env };
	try {
		const workspace = join(root, "repo");
		mkdirSync(workspace, { recursive: true });
		spawnSync("git", ["init", "-q", workspace]);
		writeFileSync(join(workspace, "a.txt"), "one\n");
		spawnSync("git", ["-C", workspace, "-c", "user.email=t@example.test", "-c", "user.name=t", "add", "a.txt"]);
		spawnSync("git", ["-C", workspace, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-qm", "init"]);

		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		process.env.DELEGATE_GRAPH_DB = join(root, "graph.db");
		process.env.PI_WAVE_VM_IMAGES = join(root, "images");
		delete process.env.PI_WAVE_VM_GENERATION;
		delete process.env.PI_WAVE_VM_NETWORK;
		delete process.env.HERDR_ENV;
		delete process.env.HERDR_WORKSPACE_ID;
		delete process.env.HERDR_TAB_ID;
		mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
		const dead = "nosuchproviderxyz/dead-route";
		writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "model-routing.jsonc"), JSON.stringify({
			default_tier: "tools",
			tiers: { tools: { models: [dead], thinking: "off", session: true } },
			roles: Object.fromEntries(["thinker", "implementer", "reviewer", "tester", "auditor", "searcher"].map((role) => [role, { tier: "tools" }])),
		}));
		writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers: { nosuchproviderxyz: { models: [{ id: "dead-route", contextWindow: 32768 }] } } }));
		const { default: extension } = await import(`../index.ts?vm-network=${Date.now()}`);
		let tool: { execute: (...args: unknown[]) => Promise<unknown> } = { execute: async () => ({}) };
		extension({
			registerCommand() {},
			registerTool(definition: typeof tool) { tool = definition; },
			on() {},
			exec: async (command: string, args: string[], options?: { cwd?: string }) => {
				const result = spawnSync(command, args, { encoding: "utf8", cwd: options?.cwd });
				return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", killed: false };
			},
			sendMessage() {}, registerMessageRenderer() {},
		} as unknown as ExtensionAPI);
		const parsed = (result: unknown): Record<string, unknown> => JSON.parse((result as { content: { text: string }[] }).content[0].text);
		const ctx = { cwd: workspace } as ExtensionContext;
		const init = parsed(await tool.execute("init", { op: "init", story: "vm-network", graph: "research", task: "Survey" }, undefined, () => {}, ctx));
		assert.equal(init.error, undefined, JSON.stringify(init));
		const runId = String((init.state as { runId: string }).runId);
		const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
		const operationId = store.next(runId).operations[0]?.id;
		store.close();
		assert.ok(operationId, "research run exposes an initial operation");

		const first = parsed(await tool.execute("dispatch", { op: "dispatch", runId, operationId, transport: "headless" }, undefined, () => {}, ctx));
		void first; // offline attempt reaches preflight/launcher with the dead route; its pinned marker is what matters.
		const marker = join(root, "evidence", runId, "vm-images.json");
		assert.equal(existsSync(marker), true, "first offline dispatch pins the run vm-images.json marker");
		const pinnedMarker = readFileSync(marker, "utf8");
		assert.equal(pinnedMarker, JSON.stringify(process.env.PI_WAVE_VM_IMAGES), `unpinned offline marker records image dir: ${pinnedMarker}`);

		const attemptRefused = async (envValue: string): Promise<string> => {
			process.env.PI_WAVE_VM_NETWORK = envValue;
			try {
				const result = await tool.execute("dispatch", { op: "dispatch", runId, operationId, transport: "headless" }, undefined, () => {}, ctx);
				return JSON.stringify(parsed(result));
			} catch (error) {
				return String((error as Error).message ?? error);
			}
		};
		const natMessage = await attemptRefused("nat");
		assert.match(natMessage, /network settings/, `nat must be refused against an offline-pinned run: ${natMessage}`);
		const invalidMessage = await attemptRefused("bogus");
		assert.match(invalidMessage, /Invalid PI_WAVE_VM_NETWORK: expected offline or nat/, `invalid network must fail closed: ${invalidMessage}`);
		assert.equal(readFileSync(marker, "utf8"), pinnedMarker, "refused network changes never rewrite the pinned marker");
	} finally {
		process.env = env;
		rmSync(root, { recursive: true, force: true });
	}
});
