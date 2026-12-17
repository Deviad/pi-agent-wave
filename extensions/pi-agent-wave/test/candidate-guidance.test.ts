import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GraphStore } from "../store.ts";
import { preparationFixture } from "./support/workspace-preparation-fixture.ts";

async function registeredTool() {
	const { default: extension } = await import("../index.ts");
	let tool: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
	extension({
		registerCommand() {}, on() {}, sendMessage() {}, registerMessageRenderer() {},
		registerTool(definition) { if (definition.name === "delegate_graph") tool = definition; },
		async exec(command: string, args: string[]) {
			assert.ok(args.some(arg => arg.endsWith("policy-resolver.mjs")), "no worker launch expected");
			const result = spawnSync(command, args, { encoding: "utf8" });
			return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr, killed: false };
		},
	} as ExtensionAPI);
	assert.ok(tool);
	return tool;
}

test("delegate_graph explains boundaries and remedies before dispatch", async () => {
	const { description } = await registeredTool();
	for (const term of ["independent review", "repository build", "reviewPaths", "evidenceOnly:true", "read-only",
		"no terminal", "inputs", "services", "briefs", "ordinary build", "VM", "host paths", "named inputs",
		"run_check", "/inputs/<name>", "not read_files", "authorized services", "candidateId", "[candidate_id_mismatch]"]) {
		assert.ok(description.includes(term), `missing guidance: ${term}`);
	}
	assert.match(description, /no terminal[^.]*inputs[^.]*services[^.]*briefs/i);
	assert.match(description, /no host commands.*named inputs.*init/i);
	assert.match(description, /precondition.*ownership.*fix.*fresh run/i);
	assert.match(description, /denied authorization.*permanent.*operator/i);
	assert.match(description, /accept.*review FAIL.*retry.*failed.*interrupted.*frozen/i);
	assert.match(description, /integrate.*decide.*exact.*omit.*gates/i);
	assert.match(description, /publication.*audit/i);
	assert.match(description, /mismatch.*caller.*status.*retained evidence/i);
});

for (const resource of ["inputs", "services"]) test(`evidence-only review refuses ${resource} before launch`, async t => {
	const fx = preparationFixture();
	const saved = { ...process.env };
	t.after(async () => {
		(await import("../index.ts")).stopAutoCollector();
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fx.cleanup();
	});
	process.env.PI_CODING_AGENT_DIR = fx.agentDir;
	process.env.DELEGATE_GRAPH_DB = join(fx.root, "graph.db");
	process.env.PI_WAVE_VM_IMAGES = fx.root;
	process.env.PI_HOST_SERVICES = join(fx.agentDir, "host-services.jsonc");
	writeFileSync(process.env.PI_HOST_SERVICES, JSON.stringify({ services: { example: {
		description: "Never launched", start: { [process.platform]: { executable: process.execPath, args: ["{port}"] } },
		env: { EXAMPLE_URL: "http://127.0.0.1:{port}" }, readyTimeoutSeconds: 20,
	} } }));
	writeFileSync(join(fx.agentDir, "model-routing.jsonc"), JSON.stringify({ default_tier: "tools",
		tiers: { tools: { models: ["nosuchproviderxyz/preparation-fixture"], thinking: "off", session: true } },
		roles: Object.fromEntries(["thinker", "implementer", "reviewer", "tester", "auditor", "searcher"].map(role => [role, { tier: "tools" }])),
	}));
	writeFileSync(join(fx.agentDir, "models.json"), JSON.stringify({ providers: {} }));
	writeFileSync(join(fx.workspace, "example"), "review this");
	const tool = await registeredTool();
	const execute = async (params: Record<string, unknown>) => {
		const result = await tool.execute("review", params, undefined, undefined, { cwd: fx.workspace, mode: "headless", ui: { notify() {} } } as unknown as ExtensionContext);
		const part = result.content[0];
		assert.equal(part.type, "text");
		return JSON.parse(part.text);
	};
	const init = await execute({ op: "init", graph: "build", story: resource, task: "Review example", reviewPaths: ["example"], evidenceOnly: true,
		inputs: resource === "inputs" ? [{ name: "data", path: join(fx.workspace, "example") }] : undefined });
	assert.equal(init.error, undefined);
	const runId = init.state.runId;
	const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
	try {
		const operationId = store.next(runId).operations[0].id;
		const result = await execute({ op: "dispatch", runId, operationId, hostServices: resource === "services" ? ["example"] : undefined });
		assert.match(result.error, /evidence-only review cannot use services or external inputs/);
		assert.equal(store.getOperation(operationId).status, "pending");
	} finally { store.close(); }
});
