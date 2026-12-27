import { describe, expect, test } from "./test-api.mjs";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

describe("package manifest", () => {
	test("declares the approved package identity and public artifact surface", () => {
		expect(basename(ROOT)).toBe("pi-agent-wave");
		expect(manifest).toMatchObject({
			name: "@dpugliese/pi-agent-wave",
			version: "0.2.0",
			type: "module",
			license: "MIT",
			keywords: expect.arrayContaining(["pi-package"]),
			publishConfig: { access: "public" },
		});
		expect(typeof manifest.description).toBe("string");
		expect(manifest.description.trim()).not.toBe("");
		expect(manifest.files).toEqual(["*.ts", "lib", "scripts/*.ts", "scripts/*.mjs", "scripts/*.py", "scripts/adaptive/*.py", "scripts/capabilities/*.py", "scripts/delegate-ledger", "README.md", "LICENSE"]);
		expect(manifest.pi?.extensions).toEqual(["index.ts", "questionnaire.ts", "cmux-session.ts", "model-failover.ts", "claude-code-auth.ts"]);
	});

	test("declares the migrate, init, doctor and ledger-install bins", () => {
		expect(manifest.bin).toEqual({
			"pi-agent-wave-migrate": "scripts/migrate.mjs",
			"pi-agent-wave-init": "scripts/init.mjs",
			"pi-agent-wave-doctor": "scripts/doctor.mjs",
			"pi-agent-wave-install-ledger": "scripts/install-ledger.mjs",
		});
	});

	test("declares Pi runtime packages as unbundled peers", () => {
		expect(manifest.peerDependencies).toEqual({
			"@earendil-works/pi-ai": "*",
			"@earendil-works/pi-coding-agent": "*",
			"@earendil-works/pi-tui": "*",
			typebox: "*",
		});
		expect(manifest.bundledDependencies).toBeUndefined();
		expect(manifest.dependencies).toEqual({ "@anthropic-ai/sdk": "0.91.1", "@cgaravitoq/claude-code-core": "0.1.0" });
	});

	test("does not invent deferred public URLs", () => {
		for (const field of ["repository", "homepage", "bugs"]) expect(manifest[field]).toBeUndefined();
	});
	test("packages the progress reliability readers through the whole-lib files pattern", () => {
		// US-009 (tasks/prd-vm-progress-reliability.md): the anomaly classifier and episode ledger
		// ship with the package; the forthcoming projection reader is covered by the same "lib" entry.
		expect(manifest.files).toContain("lib");
		for (const entry of ["lib/progress-anomaly.ts", "lib/progress-episodes.ts", "lib/worker-progress-projection.ts"]) {
			expect(manifest.files.some((pattern: string) => entry === pattern || entry.startsWith(`${pattern}/`))).toBe(true);
		}
		expect(existsSync(join(ROOT, "lib/progress-anomaly.ts"))).toBe(true);
		expect(existsSync(join(ROOT, "lib/progress-episodes.ts"))).toBe(true);
	});
});
