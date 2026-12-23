import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { parseRuntimeObservation } from "../lib/runtime-results.ts";
import { clientFixture, completion } from "./support/parked-sibling-v2/verdict.ts";

// Independently measured from the two offline guest samples, not from the verifier.
const sample = {
	status: 0,
	programSha256: "0701e36035cee987e68b56eec53b075064a00fdb43fb2852afa843570d7f2ec4",
	outputSha256: "2b92ea252be0fbc26f70317cdaa7b6411ea634b50d55338cd8c495e4dbf25d1d",
};
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const ready = "ready\n";

test("two exact broker samples and the required postimage qualify independently of lifecycle", () => {
	const observation = parseRuntimeObservation({
		sessionId: "offline", sessionOrigin: null, requestId: null, manifest: null, captureStatus: "complete",
		buildProof: { revision: "a".repeat(40), snapshotSha256: "b".repeat(64), checks: [sample, sample] },
	});
	const report = clientFixture(observation.buildProof?.checks, ready);
	assert.deepEqual(report, { verdict: "PASS", expected: 2, observed: 2, issues: [], checks: [sample, sample] });
	assert.deepEqual(completion("PASS", report, true), { result: "PASS", lifecycle: "PASS", fixture: "PASS", cleanup: true });
	assert.deepEqual(completion("FAIL", report, true), { result: "INCOMPLETE", lifecycle: "FAIL", fixture: "PASS", cleanup: true });
	assert.equal(completion("NOT_RUN", report, true).result, "INCOMPLETE");
	assert.equal(completion("PASS", report, false).result, "INCOMPLETE");
});

test("an unobserved client is not a successful or missing check observation", () => {
	assert.deepEqual(completion("PASS", undefined, true), {
		result: "INCOMPLETE", lifecycle: "PASS", fixture: "NOT_RUN", cleanup: true,
	});
});

test("a collected candidate with no proof or too few samples reports missing", () => {
	for (const checks of [undefined, [], [sample]]) {
		const report = clientFixture(checks, ready);
		assert.equal(report.verdict, "FAIL");
		assert.equal(report.observed, checks?.length ?? 0);
		assert.deepEqual(report.issues, [{ reason: "missing-checks" }]);
	}
});

test("even three exact successes mean extra, not missing, without erasing a passing lifecycle", () => {
	const report = clientFixture([sample, sample, sample], ready);
	assert.deepEqual(report.issues, [{ reason: "extra-checks" }]);
	assert.equal(report.observed, 3);
	assert.deepEqual(completion("PASS", report, true), {
		result: "INCOMPLETE", lifecycle: "PASS", fixture: "FAIL", cleanup: true,
	});
});

test("identify wrong programs and wrong output by position even when all exits and bytes look good", () => {
	const checks = [
		{ ...sample, programSha256: sha256("import slow_client\n") },
		{ ...sample, outputSha256: sha256("stable") },
	];
	const report = clientFixture(checks, ready);
	assert.equal(report.verdict, "FAIL");
	assert.deepEqual(report.checks, checks);
	assert.deepEqual(report.issues, [{ reason: "wrong-program", sample: 1 }, { reason: "wrong-output", sample: 2 }]);
});

test("a failed check is not a count error and no failure can be hidden behind the other sample", () => {
	const report = clientFixture([sample, { ...sample, status: 1 }], ready);
	assert.equal(report.verdict, "FAIL");
	assert.deepEqual(report.issues, [{ reason: "failed-check", sample: 2 }]);
});

test("retain all failures on an extra probe and log only status and digests, never programs or output", () => {
	const extra = { status: 1, programSha256: sha256("pass"), outputSha256: sha256(""), program: "private", output: "private" };
	const report = clientFixture([sample, sample, extra], ready);
	assert.deepEqual(report.issues, [
		{ reason: "extra-checks" }, { reason: "failed-check", sample: 3 },
		{ reason: "wrong-program", sample: 3 }, { reason: "wrong-output", sample: 3 },
	]);
	assert.deepEqual(report.checks[2], { status: 1, programSha256: extra.programSha256, outputSha256: extra.outputSha256 });
	assert.doesNotMatch(JSON.stringify(report), /private/);
});

test("successful checks do not waive the original exact postimage requirement", () => {
	const report = clientFixture([sample, sample], "ready");
	assert.equal(report.verdict, "FAIL");
	assert.deepEqual(report.issues, [{ reason: "wrong-postimage" }]);
});

const launcher = join(import.meta.dirname, "support/parked-sibling-v2/run.py");

test("only the client fixture loses its third check, including at the broker execution boundary", () => {
	execFileSync("python3", ["-IB", join(import.meta.dirname, "support/parked-sibling-v2/check-budget.py")]);
});

test("the launcher shows extra-check details on the console and cannot report success after a cleanup failure", () => {
	const check = { ...sample, programSha256: sha256("print('stable')") };
	const fixture = clientFixture([sample, sample, check], ready);
	const summary = completion("PASS", fixture, true);
	const rows = [{ event: "client-fixture", ...fixture }, { event: "complete", ...summary }];
	const output = execFileSync("python3", ["-IB", "-c", `
import json, runpy, sys
summary = runpy.run_path(sys.argv[1])["summary"]
assert summary([{"event":"complete", "result":"PASS", "cleanup":True}], False)["result"] == "INCOMPLETE"
print(json.dumps(summary(json.load(sys.stdin), True)))`, launcher], { input: JSON.stringify(rows), encoding: "utf8" });
	assert.deepEqual(JSON.parse(output), { event: "complete", ...summary, clientCheckLimit: 2, expected: 2, observed: 3, issues: fixture.issues });
});

test("live use needs an explicit mode, the matching v2 rehearsal and an unused marker", () => {
	execFileSync("python3", ["-IB", "-c", `
from pathlib import Path
import runpy, sys, tempfile
runner = runpy.run_path(sys.argv[1])
for args in ([], ["live"], ["live", "--execute", "--extra-probe"], ["rehearse", "--execute"]):
    try: runner["mode_for"](args)
    except SystemExit: continue
    raise AssertionError(args)
assert runner["mode_for"](["rehearse", "--extra-probe"]) == "extra-probe"
assert runner["OUT"].name == 'rollout-v2-capped'
with tempfile.TemporaryDirectory() as root:
    import shutil
    out = Path(root)
    files = out / 'driver'
    shutil.copytree(runner['HERE'], files)
    overlay = files / 'client-budget.patch'
    overlay.write_bytes(overlay.read_bytes() + b'\\n')
    assert runpy.run_path(str(files / 'run.py'))['artifact_id']() != runner['artifact_id']()
    marker = out / "one-live-invocation"
    reserve = runner["reserve_live"]
    identity = runner["artifact_id"]()
    for previous in (None, "other-harness"):
        if previous: (out / "rehearsed").write_text(previous)
        try: reserve(out, identity)
        except SystemExit: assert not marker.exists()
        else: raise AssertionError("missing or stale rehearsal accepted")
    (out / "rehearsed").write_text(identity)
    reserve(out, identity)
    assert marker.read_text() == identity
    try: reserve(out, identity)
    except FileExistsError: pass
    else: raise AssertionError("accepted twice")`, launcher]);
});
