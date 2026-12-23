import { createHash } from "node:crypto";
import type { BuildProof } from "../../../lib/runtime-results.ts";

const EXPECTED_SAMPLES = 2;
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const PROGRAM = digest("import slow_client");
const OUTPUT = digest("stable\n");

type Issue =
	| { reason: "missing-checks" | "extra-checks" | "wrong-postimage" }
	| { reason: "failed-check" | "wrong-program" | "wrong-output"; sample: number };

/** Only use the broker's validated observation, never the worker's account of its checks. */
export function clientFixture(observed: BuildProof["checks"] = [], postimage: string) {
	const issues: Issue[] = [];
	if (observed.length < EXPECTED_SAMPLES) issues.push({ reason: "missing-checks" });
	if (observed.length > EXPECTED_SAMPLES) issues.push({ reason: "extra-checks" });
	const checks = observed.map(({ status, programSha256, outputSha256 }, index) => {
		const sample = index + 1;
		if (status !== 0) issues.push({ reason: "failed-check", sample });
		if (programSha256 !== PROGRAM) issues.push({ reason: "wrong-program", sample });
		if (outputSha256 !== OUTPUT) issues.push({ reason: "wrong-output", sample });
		return { status, programSha256, outputSha256 };
	});
	if (postimage !== "ready\n") issues.push({ reason: "wrong-postimage" });
	const verdict: "PASS" | "FAIL" = issues.length ? "FAIL" : "PASS";
	return { verdict, expected: EXPECTED_SAMPLES, observed: checks.length, issues, checks };
}

export function completion(lifecycle: "NOT_RUN" | "PASS" | "FAIL", client: ReturnType<typeof clientFixture> | undefined, cleanup: boolean) {
	const fixture = client?.verdict ?? "NOT_RUN";
	const passed = lifecycle === "PASS" && fixture === "PASS" && cleanup;
	return { result: passed ? "PASS" : "INCOMPLETE", lifecycle, fixture, cleanup };
}
