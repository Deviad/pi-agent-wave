/**
 * Host verification reporting. Wave records and schedules a consuming project's host checks; it never repairs
 * that project's harness. The point of the record is one distinction a supervisor cannot make from an exit
 * status: a fixture that never started is not a code defect, and no repair may be derived from it.
 */

export type HostCheckStatus = "passed" | "blocked" | "failed";

export interface HostCheckAttempt {
	/** 1-based position in this check's run; attempts are appended, never reordered. */
	readonly sequence: number;
	/** Working-tree identity the check ran against. */
	readonly revision: string;
	readonly dirty: boolean;
	readonly command: string;
	/** The project's check profile this command ran under, so a result is never detached from how it was run. */
	readonly profile: string;
	/** `null` when the process could not start at all. */
	readonly exitStatus: number | null;
	/** The first fixture or prerequisite error, verbatim, or `null` when setup succeeded. */
	readonly firstSetupError: string | null;
	/** Run-specific log path; it is the only artifact that survives to be read later. */
	readonly logPath: string;
	/** For a retry only: what was observed to change, which is why another attempt is allowed at all. */
	readonly observation: string | null;
}

export interface HostCheckEarlierPass {
	/** The sequence number of the earlier attempt a later pass supersedes. */
	readonly sequence: number;
	readonly logPath: string;
}

export interface HostCheckSummary {
	readonly attempts: readonly HostCheckAttempt[];
	/** The first attempt that did not pass, kept even when a later attempt passes. */
	readonly firstFailure: HostCheckAttempt | null;
	readonly latest: HostCheckAttempt;
	/** A pass that follows a failure links to the earlier attempt instead of replacing its log. */
	readonly earlierPass: HostCheckEarlierPass | null;
	readonly status: HostCheckStatus;
}

export type HostCheckRetryAnswer =
	| { readonly retry: true; readonly sequence: number }
	| { readonly retry: false; readonly logPath: string };

/**
 * A process that never started has no test result to report, whatever it returned, and a setup error is
 * therefore the strongest signal. Everything else with a non-zero exit is a real assertion failure.
 */
export function classifyHostCheckAttempt(attempt: { readonly exitStatus: number | null; readonly firstSetupError: string | null }): HostCheckStatus {
	if (attempt.firstSetupError !== null && attempt.firstSetupError.trim() !== "") return "blocked";
	if (attempt.exitStatus === null) return "blocked";
	return attempt.exitStatus === 0 ? "passed" : "failed";
}

function assertAttempt(attempt: HostCheckAttempt): void {
	if (!Number.isInteger(attempt.sequence) || attempt.sequence < 1) throw new Error("host check attempt needs a 1-based sequence");
	if (!attempt.revision.trim()) throw new Error("host check attempt needs the working-tree revision it ran against");
	if (typeof attempt.dirty !== "boolean") throw new Error("host check attempt needs the working-tree dirty flag");
	if (!attempt.command.trim()) throw new Error("host check attempt needs the command it ran");
	if (!attempt.profile.trim()) throw new Error("host check attempt needs the project's check profile");
	if (!attempt.logPath.trim()) throw new Error("host check attempt needs the path of its own log");
	if (attempt.exitStatus !== null && !Number.isInteger(attempt.exitStatus)) throw new Error("host check attempt exit status must be an integer or null");
	if (attempt.firstSetupError !== null && !attempt.firstSetupError.trim()) {
		throw new Error("host check attempt has an empty setup error; report no setup error instead of an empty one");
	}
	if (attempt.observation !== null && !attempt.observation.trim()) throw new Error("host check attempt has an empty retry observation");
}

export function summarizeHostCheckRun(attempts: readonly HostCheckAttempt[]): HostCheckSummary {
	if (attempts.length === 0) throw new Error("host check run has no attempts");
	for (const [index, attempt] of attempts.entries()) if (attempt.sequence !== index + 1) throw new Error(`host check attempts are append-only: expected sequence ${index + 1}, got ${attempt.sequence}`);
	const latest = attempts[attempts.length - 1]!;
	const failures = attempts.filter((candidate) => classifyHostCheckAttempt(candidate) !== "passed");
	const firstFailure = failures[0] ?? null;
	const status = classifyHostCheckAttempt(latest);
	const superseded = status === "passed" ? failures[failures.length - 1] : undefined;
	return { attempts, firstFailure, latest, earlierPass: superseded ? { sequence: superseded.sequence, logPath: superseded.logPath } : null, status };
}

/**
 * Appends one attempt and summarizes the run. A retry is allowed only when the previous attempt was blocked
 * and this one records what was observed to change: a hook that failed an assertion is not retried into
 * green, and a retry nobody can explain is a flaky result, not evidence.
 */
export function recordHostCheckAttempt(attempts: readonly HostCheckAttempt[], attempt: HostCheckAttempt): HostCheckSummary {
	assertAttempt(attempt);
	const previous = attempts[attempts.length - 1];
	if (previous && attempt.sequence !== previous.sequence + 1) throw new Error(`host check attempts are numbered in order: expected ${previous.sequence + 1}, got ${attempt.sequence}`);
	if (previous) {
		const status = classifyHostCheckAttempt(previous);
		if (status !== "blocked") throw new Error(`host check attempt ${previous.sequence} was ${status}; only a blocked attempt may be retried`);
		if (attempt.observation === null) throw new Error(`host check attempt ${attempt.sequence} retries attempt ${previous.sequence} without a recorded observation of what changed`);
	}
	if (attempt.revision !== (previous?.revision ?? attempt.revision)) throw new Error("host check retry must run against the same working-tree revision");
	return summarizeHostCheckRun([...attempts, attempt]);
}

/**
 * The only retry gate a supervisor may follow. A pass, a failed assertion or a retry without an observation
 * answers "stop with the log": the log path is returned so the instruction is actionable, never bare.
 */
export function hostCheckRetry(attempts: readonly HostCheckAttempt[], observation: string): HostCheckRetryAnswer {
	if (attempts.length === 0) throw new Error("host check retry needs a previous attempt");
	const previous = attempts[attempts.length - 1]!;
	if (classifyHostCheckAttempt(previous) !== "blocked" || !observation.trim()) return { retry: false, logPath: previous.logPath };
	return { retry: true, sequence: previous.sequence + 1 };
}

/**
 * One queue per host resource. Checks that share Docker run one at a time and in call order, so a standalone
 * run never starts while a hook that owns the same daemon is still active. The queue drains a rejection too:
 * a failed check must not wedge every later one.
 */
export class HostCheckQueue {
	private readonly tails = new Map<string, Promise<void>>();

	async run<T>(resource: string, check: () => Promise<T>): Promise<T> {
		if (!resource.trim()) throw new Error("host check queue needs a resource key");
		const previous = this.tails.get(resource) ?? Promise.resolve();
		const started = previous.then(check, check);
		const tail = started.then(() => undefined, () => undefined);
		this.tails.set(resource, tail);
		try {
			return await started;
		} finally {
			if (this.tails.get(resource) === tail) this.tails.delete(resource);
		}
	}
}

export function createHostCheckQueue(): HostCheckQueue {
	return new HostCheckQueue();
}