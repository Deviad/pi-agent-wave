import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateRoutingTemplate, REQUIRED_TIERS } from "../../lib/routing-template.mjs";
import { packageRoot } from "./repoRoot.ts";

export function isolatedRouting(dirs: string[]) {
	const agent = mkdtempSync(join(tmpdir(), "wave-routing-"));
	dirs.push(agent);
	const routing = join(agent, "model-routing.jsonc");
	const models = join(agent, "models.json");
	const chains = Object.fromEntries(REQUIRED_TIERS.map(tier => [tier, ["openai-codex/gpt-5.6-sol"]]));
	writeFileSync(routing, generateRoutingTemplate({ chains }));
	writeFileSync(models, JSON.stringify({ providers: {} }));
	return { agent, routing, models };
}

export function resolveFixtureModel(dirs: string[], model: string, roles: string[]) {
	const { routing, models } = isolatedRouting(dirs);
	return JSON.parse(execFileSync(process.execPath, [join(packageRoot, "scripts", "policy-resolver.mjs"),
		"--config", routing, "--models", models, "--input", JSON.stringify({ kind: "model", model, reason: "fixture" }),
		"--roles", roles.join(",")], { encoding: "utf8" }));
}
