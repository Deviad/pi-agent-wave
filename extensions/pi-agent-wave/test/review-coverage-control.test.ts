import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Focused reproduction, not the original application's coverage engine. The extra local
// test supplies the missing coverage; the outgoing commit does not contain it.
for (const kind of ["ordinary", "locally excluded", "ignored never indexed"]) {
	test(`first push coverage control: ${kind}`, t => {
		const cwd = mkdtempSync(join(tmpdir(), "wave-coverage-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		git("init", "-q");
		writeFileSync(join(cwd, "source.cjs"), "module.exports = () => 42;");
		git("add", "source.cjs"); git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "outgoing");
		const head = git("rev-parse", "HEAD");
		const gate = (...flags: string[]) => {
			if (git("diff", "--cached", ...flags, "--name-only", head) || git("ls-files", "--others", "--exclude-standard")) return "reject";
			if (!existsSync(join(cwd, "test.cjs"))) return "uncovered";
			return execFileSync(process.execPath, ["test.cjs"], { cwd, encoding: "utf8" }).trim();
		};
		assert.equal(gate("--ita-visible-in-index"), "uncovered");
		if (kind !== "ordinary") writeFileSync(join(cwd, ".git/info/exclude"), "test.cjs\n");
		writeFileSync(join(cwd, "test.cjs"), "if (require('./source.cjs')() === 42) console.log('covered');");
		if (kind !== "ignored never indexed") git("add", "-N", "-f", "test.cjs");
		assert.equal(gate("--ita-visible-in-index"), kind === "ignored never indexed" ? "covered" : "reject");
		assert.equal(gate(), "covered");
		assert.equal(git("rev-parse", "HEAD"), head);
	});
}
