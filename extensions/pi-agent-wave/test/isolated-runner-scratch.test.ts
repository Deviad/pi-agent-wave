// The isolated runner's scratch is disposable: a clean pass removes the exact mktemp directory it created,
// while a failure (or PI_TEST_KEEP_SCRATCH=1) keeps it for inspection. These cases spawn the real runner on
// a trivial fixture so the cleanup decision is proven end to end, not asserted from the script text.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

const RUNNER = resolve(import.meta.dirname, "../scripts/test-isolated.sh");
const bases: string[] = [];

function scratchBase(): string {
	const base = mkdtempSync(join(tmpdir(), "isolated-runner-scratch-"));
	bases.push(base);
	return base;
}

function fixture(base: string, name: string, body: string): string {
	const file = join(base, `${name}.test.ts`);
	writeFileSync(file, `import { test } from "node:test";\n${body}\n`);
	return file;
}

// Run the real runner on one fixture. NODE_OPTIONS and PI_TEST_PROTECTED are cleared so the child does not
// inherit this process's fs-tripwire preload (the runner installs its own).
function runRunner(fixtureFile: string, base: string, extra: Record<string, string> = {}) {
	const env: Record<string, string> = { ...process.env } as Record<string, string>;
	// The outer `node --test` sets NODE_TEST_* (e.g. NODE_TEST_CONTEXT); inheriting it makes the child node
	// treat this as a recursive test run and skip the fixture. Strip it, plus this process's tripwire preload.
	for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST")) delete env[key];
	delete env.PI_TEST_KEEP_SCRATCH;
	env.PI_TEST_SCRATCH = base;
	env.NODE_OPTIONS = "";
	env.PI_TEST_PROTECTED = "";
	Object.assign(env, extra);
	const result = spawnSync("sh", [RUNNER, fixtureFile], { env, encoding: "utf8", timeout: 120_000 });
	const root = (result.stderr ?? "").match(/isolated test scratch: (.+)/)?.[1]?.trim() ?? null;
	return { status: result.status, root, stderr: result.stderr ?? "" };
}

after(() => {
	for (const base of bases) rmSync(base, { recursive: true, force: true });
});

test("a clean pass removes the runner's scratch directory", () => {
	const base = scratchBase();
	const pass = fixture(base, "pass", 'test("pass", () => {});');
	const { status, root, stderr } = runRunner(pass, base);
	assert.equal(status, 0, `runner should pass: ${stderr}`);
	assert.ok(root, `runner should name its scratch: ${stderr}`);
	assert.equal(existsSync(root), false, `a clean pass must remove its scratch: ${root}`);
});

test("a failed run keeps its scratch directory for inspection", () => {
	const base = scratchBase();
	const fail = fixture(base, "fail", 'test("fail", () => { throw new Error("boom"); });');
	const { status, root, stderr } = runRunner(fail, base);
	assert.notEqual(status, 0, `runner should fail: ${stderr}`);
	assert.ok(root, `runner should name its scratch: ${stderr}`);
	assert.equal(existsSync(root), true, `a failed run must keep its scratch: ${root}`);
});

test("PI_TEST_KEEP_SCRATCH=1 keeps the scratch even on a clean pass", () => {
	const base = scratchBase();
	const pass = fixture(base, "pass", 'test("pass", () => {});');
	const { status, root, stderr } = runRunner(pass, base, { PI_TEST_KEEP_SCRATCH: "1" });
	assert.equal(status, 0, `runner should pass: ${stderr}`);
	assert.ok(root, `runner should name its scratch: ${stderr}`);
	assert.equal(existsSync(root), true, `PI_TEST_KEEP_SCRATCH must keep the scratch: ${root}`);
});
