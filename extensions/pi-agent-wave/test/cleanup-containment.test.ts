import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

/**
 * The launcher's `state.json` sits in the run directory, which a worker's sandbox may write. Cleanup
 * therefore removes a recorded attempt directory only when it lies inside the run directory the
 * supervisor named. Every case runs against a disposable home under a temporary root.
 */
const DRIVER = new URL("./support/cleanup-containment-driver.py", import.meta.url).pathname;

function drive(...args: string[]): Record<string, unknown> {
	const result = spawnSync(process.env.PYTHON ?? "python3", [DRIVER, ...args], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout) as Record<string, unknown>;
}

function refusals(report: Record<string, unknown>): string[] {
	return report.refusals as string[];
}

describe("launcher cleanup containment", () => {
	test("an attempt directory inside the run directory is removed", () => {
		const report = drive("remove", "{}");
		assert.deepEqual(report.refusals, []);
		assert.equal(report.attemptRemains, false);
		assert.equal(report.runRemains, true);
		assert.equal(report.homeIntact, true);
	});

	test("a run directory reached through a symlink still contains its own attempt", () => {
		// macOS /tmp is a symlink to private/tmp, so an unresolved run_dir used to falsely refuse every
		// attempt as outside the run directory. The containment root is resolved before comparison.
		const report = drive("literal");
		assert.deepEqual(report.refusals, []);
		assert.equal(report.attemptRemains, false);
		assert.equal(report.homeIntact, true);
	});

	test("resource state naming the home directory removes nothing", () => {
		const report = drive("remove", JSON.stringify({ attempt_dir: "$HOME", acpx_home: "$HOME/Documents" }));
		assert.equal(report.homeIntact, true);
		assert.deepEqual(report.removed, []);
		assert.equal(refusals(report).length, 2);
		assert.match(refusals(report)[0]!, /refusing to remove attempt_dir: .* is not inside the run directory/);
		assert.match(refusals(report)[1]!, /refusing to remove acpx_home/);
		assert.equal(report.attemptRemains, true, "the real attempt directory is not guessed at when the record is wrong");
	});

	test("the run directory itself, a traversal out of it, and a relative or empty-named path are refused", () => {
		for (const attempt_dir of ["$RUN", "$RUN/acpx/../..", "$RUN/acpx/../acpx/dg-worker", "$RUN/acpx/dg-worker/../../../../home", "acpx/dg-worker", "/"]) {
			const report = drive("remove", JSON.stringify({ attempt_dir, acpx_home: "" }));
			assert.equal(report.homeIntact, true, attempt_dir);
			assert.equal(report.runRemains, true, attempt_dir);
			assert.deepEqual(report.removed, [], attempt_dir);
			assert.equal(refusals(report).length, 1, attempt_dir);
		}
	});

	test("a symbolic link inside the run directory is never followed", () => {
		for (const kind of ["leaf", "parent", "internal"]) {
			const report = drive("symlink", kind);
			assert.equal(report.homeIntact, true, kind);
			assert.deepEqual(report.removed, [], kind);
			assert.equal(refusals(report).length, 2, kind);
		}
	});

	test("a parent replaced after validation cannot redirect cleanup into a disposable home", () => {
		const report = drive("swap");
		assert.equal(report.homeIntact, true);
		assert.match(refusals(report).join("\n"), /refusing to remove/);
	});

	test("abort cleanup uses the same check and reports the refusal as a failure", () => {
		const report = drive("abort");
		assert.equal(report.homeIntact, true);
		const failures = report.failures as string[];
		assert.ok(failures.some((failure) => /refusing to remove attempt_dir/.test(failure)), failures.join("\n"));
		assert.ok(failures.some((failure) => /refusing to remove acpx_home/.test(failure)), failures.join("\n"));
	});

	test("the cleanup command leaves the home alone when state.json names it", () => {
		const report = drive("cli");
		assert.equal(report.homeIntact, true);
		assert.notEqual(report.exit, 0);
		assert.match(String(report.output), /refusing to remove attempt_dir/);
	});
});
