import { createHash } from "node:crypto";

export interface SubmissionCheckProof {
	readonly kind: "py_compile" | "unittest";
	readonly command: string;
	readonly commandSha256: string;
	readonly status: 0;
	readonly output: string;
	readonly outputSha256: string;
}

export interface SubmissionProof {
	readonly program: string;
	readonly programSha256: string;
	readonly status: 0;
	readonly output: string;
	readonly outputSha256: string;
	readonly checks: readonly SubmissionCheckProof[];
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function exactKeys(value: unknown, expected: readonly string[], label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`invalid ${label}`);
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	if (keys.length !== expected.length || !expected.every(key => key in record)) throw new Error(`invalid ${label}`);
	return record;
}

function boundedText(value: unknown, maxBytes: number, label: string, allowEmpty = true): string {
	if (typeof value !== "string" || (!allowEmpty && value.length === 0)) throw new Error(`invalid ${label} length`);
	if (value.includes("\0")) throw new Error(`invalid ${label} nul`);
	if (Buffer.byteLength(value, "utf8") > maxBytes) throw new Error(`invalid ${label} bytes`);
	return value;
}

function digest(value: unknown, label: string): string {
	if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error(`invalid ${label} sha256`);
	return value;
}

function parseCheck(value: unknown): SubmissionCheckProof {
	const check = exactKeys(value, ["kind", "command", "commandSha256", "status", "output", "outputSha256"], "submission check");
	if (check.kind !== "py_compile" && check.kind !== "unittest") throw new Error("invalid submission check kind");
	const command = boundedText(check.command, 2048, "submission check command", false);
	const commandSha256 = digest(check.commandSha256, "submission check command");
	if (sha256(command) !== commandSha256) throw new Error("submission check command sha256 mismatch");
	if (check.status !== 0) throw new Error("invalid submission check status");
	const output = boundedText(check.output, 4096, "submission check output");
	const outputSha256 = digest(check.outputSha256, "submission check output");
	if (sha256(output) !== outputSha256) throw new Error("submission check output sha256 mismatch");
	return { kind: check.kind, command, commandSha256, status: 0, output, outputSha256 };
}

/**
 * Validates a retained broker-verified submission proof as inert data.
 * Pure parsing only: never executes, compiles or imports the program text.
 */
export function parseSubmissionProof(value: unknown): SubmissionProof {
	const submission = exactKeys(value, ["program", "programSha256", "status", "output", "outputSha256", "checks"], "submission proof");
	const program = boundedText(submission.program, 32768, "submission program", false);
	const programSha256 = digest(submission.programSha256, "submission program");
	if (sha256(program) !== programSha256) throw new Error("submission program sha256 mismatch");
	if (submission.status !== 0) throw new Error("invalid submission status");
	const output = boundedText(submission.output, 4096, "submission output");
	const outputSha256 = digest(submission.outputSha256, "submission output");
	if (sha256(output) !== outputSha256) throw new Error("submission output sha256 mismatch");
	if (!Array.isArray(submission.checks) || submission.checks.length < 1 || submission.checks.length > 4) throw new Error("invalid submission checks count");
	const checks = submission.checks.map(parseCheck);
	const parsed: SubmissionProof = { program, programSha256, status: 0, output, outputSha256, checks };
	if (Buffer.byteLength(JSON.stringify(parsed), "utf8") > 65536) throw new Error("submission proof exceeds 64 KiB cap");
	return parsed;
}
