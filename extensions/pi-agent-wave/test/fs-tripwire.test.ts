import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageRoot } from "./support/repoRoot.ts";

const TRIPWIRE = join(packageRoot, "test", "support", "fs-tripwire.mjs");
const scratchRoots: string[] = [];
afterEach(() => { for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/**
 * Every removal attempted here targets this scratch tree, with the "protected" directory two levels inside
 * it. If the tripwire stops working, the child removes scratch files and nothing else.
 */
function attempt(code: string): { status: number | null; stderr: string; top: string; guarded: string; bystander: string } {
	const top = realpathSync(mkdtempSync(join(tmpdir(), "fs-tripwire-")));
	scratchRoots.push(top);
	const guarded = join(top, "a", "b", "guarded");
	mkdirSync(guarded, { recursive: true });
	mkdirSync(join(top, "free", "child"), { recursive: true });
	const bystander = join(top, "a", "bystander");
	writeFileSync(bystander, "keep\n");
	const child = spawnSync(process.execPath, ["--import", TRIPWIRE, "--input-type=module", "-e", code], {
		cwd: join(top, "free"), encoding: "utf8",
		env: { ...process.env, NODE_OPTIONS: "", PI_TEST_PROTECTED: guarded, SCRATCH_TOP: top },
	});
	return { status: child.status, stderr: child.stderr, top, guarded, bystander };
}

test("a removal of a directory that contains a protected one is refused, named and leaves everything in place", () => {
	for (const code of [
		`import { rmSync } from "node:fs"; rmSync(process.env.SCRATCH_TOP + "/a", { recursive: true, force: true });`,
		`import fs from "node:fs"; fs.rmSync(process.env.SCRATCH_TOP + "/a/b/guarded", { recursive: true, force: true });`,
		`import { rm } from "node:fs/promises"; await rm(process.env.SCRATCH_TOP + "/a/b", { recursive: true, force: true });`,
		`import { rm } from "node:fs"; rm(process.env.SCRATCH_TOP + "/a", { recursive: true, force: true }, (error) => { if (error) throw error; });`,
	]) {
		const result = attempt(code);
		assert.notEqual(result.status, 0, `the removal must fail: ${code}`);
		assert.match(result.stderr, /test tripwire: refusing to remove/);
		assert.equal(existsSync(result.guarded), true);
		assert.equal(existsSync(result.bystander), true);
	}
});

test("a removal below the protected directories goes through", () => {
	const result = attempt(`import { rmSync } from "node:fs"; rmSync(process.env.SCRATCH_TOP + "/free/child", { recursive: true, force: true });`);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(result.top, "free", "child")), false);
	assert.equal(existsSync(result.guarded), true);
});
