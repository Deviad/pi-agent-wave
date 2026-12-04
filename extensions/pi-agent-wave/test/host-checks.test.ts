import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { classifyHostCheckAttempt, createHostCheckQueue, hostCheckRetry, recordHostCheckAttempt, summarizeHostCheckRun, type HostCheckAttempt } from "../lib/host-checks.ts";

/**
 * The host check is the one place a run reports "I could not start" separately from "the code is wrong".
 * These cases pin that distinction, the retry gate that keeps a blocked launch from being retried into a
 * green result, and the log link a later pass must leave behind. They replay three real process outcomes
 * rather than three literals wherever an exit status is the evidence.
 */

const attempt = (sequence: number, overrides: Partial<HostCheckAttempt> = {}): HostCheckAttempt => ({
	sequence,
	revision: "a1b2c3d",
	dirty: false,
	command: "pytest e2e/tests -k login",
	profile: "pytest",
	exitStatus: 0,
	firstSetupError: null,
	logPath: `/tmp/host-check-${sequence}.log`,
	observation: null,
	...overrides,
});

/** Runs `code` through `sh` and returns the status a recording would carry; no test output is needed. */
function exitStatusOf(code: string): number | null {
	try {
		execFileSync("sh", ["-c", code], { stdio: "ignore" });
		return 0;
	} catch (error) {
		return typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : null;
	}
}

test("a fixture that never starts is not a code defect", () => {
	assert.equal(classifyHostCheckAttempt({ exitStatus: exitStatusOf("exit 0"), firstSetupError: null }), "passed");
	assert.equal(classifyHostCheckAttempt({ exitStatus: exitStatusOf("exit 1"), firstSetupError: null }), "failed", "an assertion failure stays a code defect");
	assert.equal(classifyHostCheckAttempt({ exitStatus: exitStatusOf("exit 1"), firstSetupError: "docker compose up: port 4444 already allocated" }), "blocked");
	assert.equal(classifyHostCheckAttempt({ exitStatus: null, firstSetupError: null }), "blocked", "a process that could not start is blocked even without a setup message");
	assert.equal(classifyHostCheckAttempt({ exitStatus: exitStatusOf("exit 0"), firstSetupError: "  " }), "passed", "an empty setup error is no setup error");
});

test("an attempt must be complete enough to be evidence", () => {
	assert.throws(() => recordHostCheckAttempt([], attempt(0)), /1-based sequence/);
	assert.throws(() => recordHostCheckAttempt([], attempt(1, { revision: " " })), /working-tree revision/);
	assert.throws(() => recordHostCheckAttempt([], attempt(1, { command: " " })), /command it ran/);
	assert.throws(() => recordHostCheckAttempt([], attempt(1, { profile: "" })), /check profile/);
	assert.throws(() => recordHostCheckAttempt([], attempt(1, { logPath: "" })), /its own log/);
	assert.throws(() => recordHostCheckAttempt([], attempt(1, { firstSetupError: "  " })), /instead of an empty one/);
	assert.throws(() => recordHostCheckAttempt([], attempt(1, { observation: " " })), /empty retry observation/);
	assert.throws(() => recordHostCheckAttempt([], attempt(1, { exitStatus: 1.5 })), /integer or null/);
	assert.throws(() => summarizeHostCheckRun([]), /has no attempts/);
	assert.throws(() => summarizeHostCheckRun([attempt(2)]), /expected sequence 1, got 2/);
});

test("only a blocked attempt is eligible for another launch", () => {
	const blocked = recordHostCheckAttempt([], attempt(1, { exitStatus: null, firstSetupError: "selenium container refused connections" }));
	assert.equal(blocked.status, "blocked");
	assert.deepEqual(hostCheckRetry(blocked.attempts, ""), { retry: false, logPath: "/tmp/host-check-1.log" }, "no observation means stop with the log");
	assert.deepEqual(hostCheckRetry(blocked.attempts, "the daemon answered after a warm-up"), { retry: true, sequence: 2 });
	assert.throws(() => recordHostCheckAttempt(blocked.attempts, attempt(2)), /without a recorded observation/);
	assert.throws(() => recordHostCheckAttempt(blocked.attempts, attempt(3, { observation: "warm" })), /expected 2, got 3/);
	assert.throws(() => recordHostCheckAttempt(blocked.attempts, attempt(2, { revision: "other", observation: "warm" })), /same working-tree revision/);

	const passed = recordHostCheckAttempt([], attempt(1, { exitStatus: exitStatusOf("exit 0") }));
	assert.deepEqual(hostCheckRetry(passed.attempts, "the container was restarted"), { retry: false, logPath: "/tmp/host-check-1.log" });
	assert.throws(() => recordHostCheckAttempt(passed.attempts, attempt(2, { observation: "warm" })), /attempt 1 was passed; only a blocked attempt may be retried/);

	const failed = recordHostCheckAttempt([], attempt(1, { exitStatus: exitStatusOf("exit 1") }));
	assert.deepEqual(hostCheckRetry(failed.attempts, "the fixture is warm now"), { retry: false, logPath: "/tmp/host-check-1.log" }, "an assertion failure is not diagnosed away");
	assert.throws(() => recordHostCheckAttempt(failed.attempts, attempt(2, { observation: "warm" })), /attempt 1 was failed/);
});

test("a successful retry links to the log it supersedes", () => {
	const blocked = recordHostCheckAttempt([], attempt(1, { exitStatus: null, firstSetupError: "container did not start" }));
	const passed = recordHostCheckAttempt(blocked.attempts, attempt(2, { exitStatus: 0, observation: "the second start answered on port 4444" }));
	assert.equal(passed.status, "passed");
	assert.equal(passed.firstFailure?.sequence, 1, "the setup failure stays in the record");
	assert.deepEqual(passed.earlierPass, { sequence: 1, logPath: "/tmp/host-check-1.log" }, "the earlier log stays reachable by its own sequence");
	assert.equal(passed.attempts.length, 2);
	assert.equal(passed.latest.sequence, 2);
});

test("checks sharing a host resource run one at a time, and a rejection does not wedge the queue", async () => {
	const queue = createHostCheckQueue();
	const order: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const first = queue.run("selenium", async () => { order.push("first:start"); await gate; order.push("first:end"); throw new Error("container refused"); });
	const second = queue.run("selenium", async () => { order.push("second:start"); order.push("second:end"); return "second"; });
	const other = queue.run("database", async () => { order.push("other"); return "other"; });
	assert.deepEqual(await other, "other", "a different resource key is not held behind the stuck check");
	assert.deepEqual(order, ["first:start", "other"], "the second selenium check has not started while the first holds the queue");
	release();
	await assert.rejects(first, /container refused/);
	assert.equal(await second, "second");
	assert.deepEqual(order, ["first:start", "other", "first:end", "second:start", "second:end"]);
	await assert.rejects(queue.run("", async () => 1), /needs a resource key/);
});