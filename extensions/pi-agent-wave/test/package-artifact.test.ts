import { describe, expect, test } from "./test-api.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function npmJson(args: string[]): any {
	const result = spawnSync("npm", args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, npm_config_fund: "false", npm_config_audit: "false" } });
	if (result.status !== 0) throw new Error(`${args.join(" ")} failed\n${result.stdout}\n${result.stderr}`);
	return JSON.parse(result.stdout);
}

const PACKAGE_NAME: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).name;

/**
 * The file list of one npm dry-run report. `pack` answers with an array; `publish` answered with the bare
 * report before npm 11.19 and with `{ "<package name>": report }` from it on. Any other shape throws rather
 * than reading as an empty artifact.
 */
function artifactFiles(result: any): string[] {
	const item = Array.isArray(result) ? result[0] : Array.isArray(result?.files) ? result : result?.[PACKAGE_NAME];
	if (!Array.isArray(item?.files)) throw new Error(`unrecognized npm dry-run report: ${JSON.stringify(result).slice(0, 200)}`);
	return item.files.map((entry: any) => String(entry.path)).sort();
}

describe("npm package artifact", () => {
	test("pack and publish dry-runs expose only package-owned runtime files", () => {
		const packed = npmJson(["pack", "--dry-run", "--json", "--ignore-scripts"]);
		const published = npmJson(["publish", "--dry-run", "--json", "--ignore-scripts"]);
		const packedFiles = artifactFiles(packed);
		const publishedFiles = artifactFiles(published);
		expect(packedFiles).toEqual(publishedFiles);
		const adaptiveRuntime = [
			'approval-proposal', 'approval-store', 'automatic-contract', 'automatic-dispatch', 'automatic-graph',
			'automatic-init', 'automatic-mode', 'automatic-view', 'build-policy-resolver', 'check-catalog',
			'check-template-hook', 'check-template-timer', 'novel-check', 'plan-capacity', 'plan-compiler', 'preparation', 'repair-plan', 'replay-grant',
			'step-plan-validator', 'story-index', 'story-source',
		].map(name => `lib/adaptive/${name}.ts`);
		const adaptiveScripts = [
			'__init__', 'adaptive_session', 'budget_controller', 'chain_verifier', 'checkpoint_store', 'control',
			'provider_runner', 'replay_verifier', 'step_executor', 'step_scheduler',
		].map(name => `scripts/adaptive/${name}.py`);
		const specifications = ['capacity', 'catalog-obligations', 'compile', 'contract', 'correction', 'dispatch', 'limits', 'obligations', 'ordinary', 'partition', 'render', 'repair', 'validate'];
		const expectedSpecifications = [
			...specifications.map(name => `lib/implementation-spec/${name}.ts`),
			'lib/implementation-spec/limits-text.mjs',
			'lib/implementation-spec/limits-text.d.mts',
		].sort();
		expect(packedFiles.filter(path => path.startsWith('lib/implementation-spec/'))).toEqual(expectedSpecifications);
		expect(packedFiles.filter(path => /^(lib|scripts)\/adaptive\//.test(path))).toEqual([...adaptiveRuntime, ...adaptiveScripts].sort());
		for (const required of ["package.json", "README.md", "LICENSE", "index.ts", "questionnaire.ts", "cmux-session.ts", "model-failover.ts", "claude-code-auth.ts", "lib/claude-auth-stream.ts", "lib/claude-auth-headers.ts", "lib/claude-auth-LICENSE", "require-runtime.ts", "require-acpx.ts", "lib/jsonc.mjs", "lib/model-routing.mjs", "lib/model-failover-native.mjs", "lib/model-failover-native.d.mts", "lib/acpx-types.ts", "lib/acpx-events.ts", "lib/acpx-select.ts", "lib/acpx-permissions.ts", "lib/agentfs-sandbox.ts", "lib/worker-transport.ts", "scripts/delegate_core.py", "scripts/codex_oauth.py", "scripts/cleanup_tree.py", "scripts/bytecode_proof.py", "scripts/stopped_tree.py", "scripts/vm_snapshot.py", "scripts/vm_dispatch.py", "scripts/vm_broker.py", "scripts/capabilities/frozen_input_reader.py", "scripts/capabilities/output_reader.py", "scripts/capabilities/inspection.py", "scripts/capabilities/attempt_policy.py", "scripts/capabilities/attempt_binding.py", "scripts/capabilities/guest_workspace.py", "scripts/capabilities/workspace_files.py", "scripts/capabilities/workspace_command.py", "scripts/vm_progress.py", "scripts/vm_draft.py", "lib/vm-draft.ts", "scripts/vm_evidence.py", "lib/vm-progress.ts", "scripts/vm-tools.mjs", "scripts/spec-correction-claim.mjs", "scripts/vm_proposal.py", "scripts/vm_proposal_facts.py", "lib/proposal-diagnostic.ts", "scripts/vm_acpx.py", "lib/vm/guest.py", "lib/vm-generation.ts", "lib/vm-selection.mjs", "lib/vm-selection.d.mts", "lib/vm/allocation.py", "lib/vm/prepared.py", "lib/vm/profiles.py", "lib/vm/transfer.py", "lib/vm/bootcache.py", "lib/vm/replay.py", "lib/vm/OfflineLinux.swift", "lib/vm/boot/main.swift", "lib/vm/validation.plist", "scripts/headless_delegate.py", "scripts/headless_supervisor.py", "scripts/herdr_delegate.py", "scripts/acpx-worker.ts", "scripts/acpx-cancel.ts", "scripts/acpx-plan.ts", "scripts/production-audit.ts", "scripts/production-secret-scan.ts", "scripts/production-cleanup-scan.ts", "scripts/production-token-cleanup.ts", "scripts/migrate.mjs", "scripts/policy-resolver.mjs", "scripts/resolve-model.mjs", "scripts/story-ledger.mjs", "scripts/delegate-ledger", "scripts/install-ledger.mjs", "lib/progress-anomaly.ts", "lib/progress-episodes.ts"]) {
			expect(packedFiles).toContain(required);
		}
		// US-009 (tasks/prd-vm-progress-reliability.md): the projection reader lands with its own
		// slice; the whole-lib files pattern already covers it, so assert inclusion once it exists.
		if (existsSync(join(ROOT, "lib/worker-progress-projection.ts"))) {
			expect(packedFiles).toContain("lib/worker-progress-projection.ts");
		}
		expect(packedFiles.includes("scripts/panel.ts")).toBe(false);
		expect(packedFiles.includes("require-herdr.ts")).toBe(false);
		expect(packedFiles.some((path) => path.includes("agentfs") && path.endsWith(".db"))).toBe(false);
		for (const path of packedFiles) {
			expect(path).not.toStartWith("test/");
			expect(path).not.toContain("herdr-agent-state");
			expect(path).not.toContain("node_modules/");
			expect(path).not.toContain("__pycache__");
			expect(path.endsWith(".pyc")).toBe(false);
		}
	});
});
