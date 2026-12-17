import type {
	GraphDefinition,
	GraphKind,
	NodeName,
	TransitionDecision,
	TransitionInput,
} from "./types.ts";

export const BUILD_GRAPH: GraphDefinition = {
	name: "build",
	initialNode: "thinker_plan",
	nodes: [
		{ name: "thinker_plan", role: "thinker", fanOut: false, readOnly: true },
		{ name: "implement", role: "implementer", fanOut: true, readOnly: false },
		{ name: "review", role: "reviewer", fanOut: false, readOnly: true },
		{ name: "test", role: "tester", fanOut: false, readOnly: true },
		{ name: "audit", role: "auditor", fanOut: false, readOnly: true },
	],
};

export const RESEARCH_GRAPH: GraphDefinition = {
	name: "research",
	initialNode: "thinker_split",
	nodes: [
		{ name: "thinker_split", role: "thinker", fanOut: false, readOnly: true },
		{ name: "search", role: "searcher", fanOut: true, readOnly: true },
		{ name: "thinker_synthesize", role: "thinker", fanOut: false, readOnly: true },
	],
};

export const OPERATIONS_GRAPH: GraphDefinition = {
	name: "operations",
	initialNode: "source_search",
	nodes: [
		{ name: "source_search", role: "searcher", fanOut: true, readOnly: false },
		{ name: "thinker_synthesize", role: "thinker", fanOut: false, readOnly: true },
		{ name: "audit", role: "auditor", fanOut: false, readOnly: true },
	],
};

/**
 * The only definition of which node accepts which verdict. The worker prompt asks for one of these
 * values, `decideRuntimeCandidate` validates a decision against them, and `decideTransition` routes
 * on the same strings. A node absent from this table takes no verdict at all, so nothing may demand
 * one there; `scripts/delegate_core.py:RUNTIME_VERDICT_NODES` mirrors this table for the worker
 * prompt and must change with it.
 */
export const VERDICT_VOCABULARY: Readonly<Record<string, readonly string[]>> = {
	review: ["PASS", "FAIL"],
	test: ["GREEN", "NOT_OK"],
	audit: ["PASS", "FAIL"],
	source_search: ["DONE", "BLOCKED"],
};

/** The verdicts `node` accepts, or `null` when the node takes none. */
export function verdictChoices(node: string): readonly string[] | null {
	return VERDICT_VOCABULARY[node] ?? null;
}

const VERDICT_EFFECTS: Readonly<Record<string, string>> = {
	"review:PASS": "Accept this report as a pass; the build advances to test.",
	"review:FAIL": "Accept this report as credible findings; the defects return to implement as one more fix iteration, carrying them as payload.feedback, and the fix-iteration cap still applies.",
	"test:GREEN": "Accept this result; the build advances to audit.",
	"test:NOT_OK": "Accept this result as defects; a new implementation round starts with fix_iteration reset, and the round cap still applies.",
	"audit:PASS": "Accept this evidence audit; the run terminates.",
	"audit:FAIL": "Accept this audit as a failure; the audit node has no repair edge, so the run parks for an operator.",
	"source_search:DONE": "Accept this search; it advances to synthesis.",
	"source_search:BLOCKED": "Accept this search as blocked; the run parks for an operator.",
};

/** One accepted verdict and what accepting it does, addressed to the supervisor that must choose. */
export interface VerdictChoice {
	readonly verdict: string;
	readonly effect: string;
}

/**
 * The choices and the exact call that records one, so a refusal and the collect brief can never
 * disagree about what the supervisor is being asked to send. `null` for a node that takes none.
 */
export interface VerdictGuidance {
	readonly node: string;
	readonly choices: readonly VerdictChoice[];
	readonly rejection: string;
	readonly acceptedCall: string;
}

export function candidateArgument(candidateId: string | null): string {
	return candidateId === null ? "" : ` candidateId=${candidateId}`;
}

export function verdictGuidance(node: string, runId: string, operationId: string, candidateId: string | null = null): VerdictGuidance | null {
	const choices = verdictChoices(node);
	if (!choices) return null;
	return {
		node,
		choices: choices.map((verdict) => ({ verdict, effect: VERDICT_EFFECTS[`${node}:${verdict}`] ?? "Accept this report." })),
		rejection: "Reject this report as unusable: it is recorded as a rejected candidate, nothing is repaired, and the run parks for the operator.",
		acceptedCall: `op=decide runId=${runId} operationId=${operationId}${candidateArgument(candidateId)} decision=accepted verdict=<${choices.join("|")}> reason="<why the report is accepted>"`,
	};
}

/** Returns the immutable graph definition stored with each run. */
export function graphDefinition(kind: GraphKind): GraphDefinition {
	if (kind === "build") return BUILD_GRAPH;
	if (kind === "research") return RESEARCH_GRAPH;
	return OPERATIONS_GRAPH;
}

function decision(
	input: TransitionInput,
	kind: TransitionDecision["kind"],
	nextNode: NodeName,
	replyTo: string,
	reason: string,
	changes: Partial<Pick<TransitionDecision, "round" | "fixIteration">> = {},
): TransitionDecision {
	return {
		kind,
		nextNode,
		round: changes.round ?? input.round,
		fixIteration: changes.fixIteration ?? input.fixIteration,
		replyTo,
		reason,
	};
}

/** Computes one deterministic graph edge from current state and a canonical verdict. */
export function decideTransition(input: TransitionInput): TransitionDecision {
	if (!input.allComplete) {
		return decision(input, "stay", input.currentNode, `join:${input.currentNode}`, "waiting for node join");
	}

	const verdict = input.verdict?.toUpperCase();
	if (input.graph === "research") {
		switch (input.currentNode) {
			case "thinker_split":
				return decision(input, "advance", "search", "search", "research plan split accepted");
			case "search":
				return decision(input, "advance", "thinker_synthesize", "thinker_synthesize", "all searchers completed");
			case "thinker_synthesize":
				return decision(input, "terminal", "terminal", "user", "research synthesis completed");
			default:
				return decision(input, "blocked", input.currentNode, "user", `invalid research node ${input.currentNode}`);
		}
	}

	if (input.graph === "operations") {
		switch (input.currentNode) {
			case "source_search":
				return verdict === "DONE"
					? decision(input, "advance", "thinker_synthesize", "thinker_synthesize", "all source searches completed")
					: decision(input, "blocked", input.currentNode, "user", `source search verdict ${verdict ?? "missing"}`);
			case "thinker_synthesize":
				return verdict === "DONE"
					? decision(input, "advance", "audit", "audit", "operational synthesis completed")
					: decision(input, "blocked", input.currentNode, "user", `synthesis verdict ${verdict ?? "missing"}`);
			case "audit":
				return verdict === "PASS"
					? decision(input, "terminal", "terminal", "user", "operational evidence audit passed")
					: decision(input, "blocked", input.currentNode, "user", `audit verdict ${verdict ?? "missing"}`);
			default:
				return decision(input, "blocked", input.currentNode, "user", `invalid operations node ${input.currentNode}`);
		}
	}

	switch (input.currentNode) {
		case "thinker_plan":
			return decision(input, "advance", "implement", "implement", "plan accepted");
		case "implement":
			return decision(input, "advance", "review", "review", "all implementers completed");
		case "review":
			if (verdict === "PASS") {
				return decision(input, "advance", "test", "test", "review passed");
			}
			if (verdict === "FAIL") {
				if (input.fixIteration >= 2) {
					return decision(input, "blocked", input.currentNode, "user", "review fix-iteration cap reached");
				}
				return decision(input, "advance", "implement", "implement", "review feedback requires fixes", {
					fixIteration: input.fixIteration + 1,
				});
			}
			return decision(input, "blocked", input.currentNode, "user", `unsupported review verdict ${verdict ?? "missing"}`);
		case "test":
			if (verdict === "GREEN") {
				return decision(input, "advance", "audit", "audit", "tests passed");
			}
			if (verdict === "NOT_OK") {
				if (input.round >= 3) {
					return decision(input, "blocked", input.currentNode, "user", "semantic implementation-round cap reached");
				}
				return decision(input, "advance", "implement", "implement", "tester feedback requires a new implementation round", {
					round: input.round + 1,
					fixIteration: 0,
				});
			}
			return decision(input, "blocked", input.currentNode, "user", `unsupported test verdict ${verdict ?? "missing"}`);
		case "audit":
			return verdict === "PASS"
				? decision(input, "terminal", "terminal", "user", "evidence audits passed")
				: decision(input, "blocked", input.currentNode, "user", `audit verdict ${verdict ?? "missing"}`);
		default:
			return decision(input, "blocked", input.currentNode, "user", `invalid build node ${input.currentNode}`);
	}
}
