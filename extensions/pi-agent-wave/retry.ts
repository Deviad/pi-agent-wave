export interface FailureClassification {
	kind: "transient" | "permanent";
	reason: string;
}

export interface ModelFallbackDecision extends FailureClassification {
	advance: boolean;
	attempt: number;
	model: string;
	fallbackReason: string | null;
}

/** Unattended launches need a complete transport signal, not a match inside diagnostic prose. */
export function automaticTransportFailure(message: string): boolean {
	return /^(?:HTTP (?:429|500|502|503|504)|worker timeout|ETIMEDOUT|ECONNRESET|connection (?:reset|closed)|rate limit(?:ed)?|quota exceeded|overloaded)$/i.test(message);
}

const TRANSIENT_PATTERNS: Array<[RegExp, string]> = [
	[/\b429\b/i, "http-429"],
	[/\b500\b/i, "http-500"],
	[/\b502\b/i, "http-502"],
	[/\b503\b/i, "http-503"],
	[/\b504\b/i, "http-504"],
	[/rate[ -]?limit/i, "rate-limit"],
	[/\bquota\b/i, "quota"],
	[/overload(?:ed)?/i, "overloaded"],
	[/^worker timeout$|ETIMEDOUT|timed? out/i, "timeout"],
	[/ECONNRESET|connection reset/i, "connection-reset"],
	[/connection[- ]closed/i, "connection-closed"],
	[/\bACPX worker failed\b|terminal[= ]failed|QUEUE_RUNTIME_PROMPT_FAILED/i, "worker-runtime-failure"],
	[/provider credential target changed/i, "provider-link-churn"],
	[/\breport-missing\b|without authoring its report/i, "worker-report-missing"],
	[/worker preflight|no usable credential/i, "worker-credential-preflight"],
	[/\bREPORT_UNAVAILABLE\b/, "worker-report-unavailable"],
	[/exited before result/i, "worker-exited-before-result"],
	// The same death as the headless line above, noticed by Herdr's wait or by `collect` after a reboot.
	[/attempt directory removed before result|no longer registered before result|process gone before result|^worker orphaned:/i, "worker-gone"],
	// The ACP session could not be opened (an intermittent of the session layer, 2026-10-04); no prompt ran.
	[/ACPX session ensure failed|Cannot call write after a stream was destroyed/i, "worker-startup-failure"],
	[/exited without a candidate/i, "worker-empty-answer"],
	[/runtime configuration snapshot changed/i, "runtime-snapshot-churn"],
	// The audit could not read an overlay path; a genuine "unowned changes" verdict is not here and stays permanent.
	[/AgentFS audit error/i, "agentfs-audit-error"],
	[/AgentFS snapshot failed/i, "agentfs-snapshot-error"],
	[/ACPX worker result present but worker process \d+ did not exit within/i, "timeout"],
];

/**
 * Approval and permission denials, matched before the transient scan because a
 * denied authorization replays identically on retry and is never retryable
 * infrastructure. This is worker-settlement classification; provider HTTP errors are
 * classified separately in lib/model-failover-native.mjs. The two lanes must not
 * disagree, so test/approval-block-routing.test.ts pins that a denial is permanent
 * here and terminal there even when the provider marks the error retryable.
 */
const APPROVAL_BLOCK_PATTERN =
	/permission[_ -]?denied|permission (?:request )?(?:denied|cancelled)|permission denied for (?:terminal|fs|tool)|denied (?:by|before) [^,.;\n]*(?:approval|permission)|approval (?:gate )?(?:block|block(?:ed)?|denied|rejected)/i;

/**
 * A worker that was never registered left no session, no report and no attempt to replay, so
 * retrying cannot change the outcome. Checked only after the real transport signals above, so a
 * launch that failed with genuine infrastructure text still falls back across the frozen chain.
 */
const NEVER_LAUNCHED_PATTERN = /no worker was registered|command never started|worker never launched/i;

/** Classifies infrastructure-shaped failures without treating semantic verdicts as retryable. */
export function classifyFailure(message: string, semanticVerdict = false): FailureClassification {
	if (semanticVerdict) return { kind: "permanent", reason: "semantic-verdict" };
	// A refusal at dispatch replays identically until the operator changes the working directory; it names
	// a path, so it is matched before the transient scan can mistake that path for provider text.
	if (/^\[dispatch_precondition\]/.test(message)) return { kind: "permanent", reason: "dispatch-precondition" };
	// Ownership failures stay permanent even when their path names resemble provider errors.
	if (/\[owned_path_escape\]|AgentFS (?:contains unowned changes|export failed[^\n]*: unowned changes)/i.test(message)) return { kind: "permanent", reason: "unclassified" };
	if (APPROVAL_BLOCK_PATTERN.test(message)) return { kind: "permanent", reason: "approval-block" };
	for (const [pattern, reason] of TRANSIENT_PATTERNS) {
		if (pattern.test(message)) return { kind: "transient", reason };
	}
	// An unlaunched command has no attempt to replay, so it is permanent only when nothing transient explains it.
	if (NEVER_LAUNCHED_PATTERN.test(message)) return { kind: "permanent", reason: "worker-never-launched" };
	return { kind: "permanent", reason: "unclassified" };
}

/**
 * A startup failure's message with what legitimately differs between attempts masked: the line naming retained
 * diagnostics, absolute paths and ACPX session names. Two failures with one signature are the same fault.
 */
export function startupFailureSignature(message: string): string {
	return message.split("\n")
		.filter((line) => !/^retained (?:worker )?diagnostics: /.test(line.trim()))
		.join("\n")
		.replace(/\bdg-[a-z0-9-]+?-\d+-\d+-[0-9a-f]{12}\b/g, "<session>")
		.replace(/(?:\/[^\s"'/]+)+\/?/g, "<path>")
		.replace(/\s+/g, " ")
		.trim();
}

/** Selects the next frozen route entry only for transient launch/provider failures. */
export function selectModelFallback(
	chain: readonly string[],
	attempt: number,
	message: string,
	options: { exactLock?: boolean; semanticVerdict?: boolean } = {},
): ModelFallbackDecision {
	if (chain.length === 0) throw new Error("frozen model chain must not be empty");
	if (!Number.isInteger(attempt) || attempt < 0 || attempt >= chain.length) {
		throw new Error("model attempt is outside the frozen chain");
	}
	const classification = classifyFailure(message, options.semanticVerdict);
	const advance = !options.exactLock && classification.kind === "transient" && attempt + 1 < chain.length;
	const selectedAttempt = advance ? attempt + 1 : attempt;
	return {
		...classification,
		advance,
		attempt: selectedAttempt,
		model: chain[selectedAttempt]!,
		fallbackReason: advance ? classification.reason : null,
	};
}

/** Returns full-jitter exponential backoff for zero-based retry attempt. */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
	if (!Number.isInteger(attempt) || attempt < 0) throw new Error("attempt must be a non-negative integer");
	const ceiling = Math.min(300_000, 30_000 * 2 ** attempt);
	const sample = random();
	if (sample < 0 || sample > 1) throw new Error("random source must return a value between 0 and 1");
	return Math.floor(sample * ceiling);
}
