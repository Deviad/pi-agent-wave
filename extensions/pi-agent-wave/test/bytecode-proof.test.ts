import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("trusted compiler reproduces a real timestamp cache and refuses altered or unsupported inputs", () => {
	const driver = fileURLToPath(new URL("./support/bytecode-proof.py", import.meta.url));
	const run = spawnSync("python3", ["-I", "-S", "-B", driver], { encoding: "utf8", timeout: 15_000 });
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stderr, /\bOK\b/);
});
