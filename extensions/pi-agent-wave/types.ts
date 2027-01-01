export const OPERATION_STATUSES = [
	"pending",
	"running",
	"completed",
	"failed",
	"blocked",
	"cancelled",
] as const;

export type OperationStatus = (typeof OPERATION_STATUSES)[number];
export type GraphKind = "build" | "research" | "operations";

/** Friendly human-readable presets that map to concrete tiers in the shared resolver. */
export type PolicyPreset = "cheap" | "balanced" | "strong" | "local" | "long-context";

/**
 * The tagged union a user/supervisor supplies to select one run's model policy.
 * `auto` applies each role's configured default; an exact `model` lock never falls back.
 */
export type ModelPolicyInput =
	| { kind: "auto" }
	| { kind: "preset"; preset: PolicyPreset }
	| { kind: "tier"; tier: string }
	| { kind: "model"; model: string; reason: string };

/** One graph role's resolved, capability-floor-promoted route before dispatch. */
export interface PolicyRoute {
	role: string;
	tier: string;
	chain: string[];
	thinking: string;
	session: boolean;
	capabilityFloor: string;
	selectionSource: string;
	promoted: boolean;
	promotedFrom?: string;
	promotionReason: string | null;
}

/** Immutable canonical resolved policy snapshot frozen at run initialization. */
export interface ResolvedPolicy {
	input: ModelPolicyInput;
	routes: PolicyRoute[];
}

/** The frozen policy as persisted with a run: canonical snapshot plus its digest. */
export interface FrozenPolicy {
	input: ModelPolicyInput;
	routes: PolicyRoute[];
	digest: string;
}

export type RunStatus = "active" | "terminal" | "blocked" | "awaiting_user" | "deferred" | "cancelled";
export type NodeName =
	| "thinker_plan"
	| "implement"
	| "review"
	| "test"
	| "audit"
	| "thinker_split"
	| "search"
	| "source_search"
	| "thinker_synthesize"
	| "terminal";

/** Exact process boundary for an operational worker; never render this as interpolated shell text. */
export interface OperationalCommand {
	executable: string;
	args: string[];
	cwd: string;
	/** Persisted with the command when the spec declares a checkpoint file; passed to the launcher unchanged. */
	checkpoint?: string;
}

/** One independently owned command dispatched by an operational-search graph. */
export interface OperationalCommandSpec {
	id: string;
	name: string;
	command: OperationalCommand;
	ownedPaths: string[];
	/** Checkpoint file the source script writes, relative to the command cwd (or absolute), under one of the owned paths. */
	checkpoint?: string;
}

export interface SliceSpec {
	id: string;
	name: string;
	task: string;
	ownedPaths?: string[];
	readOnly?: boolean;
}

export interface GraphNodeDefinition {
	name: NodeName;
	role: "thinker" | "implementer" | "reviewer" | "tester" | "auditor" | "searcher";
	fanOut: boolean;
	readOnly: boolean;
}

export interface GraphDefinition {
	name: GraphKind;
	initialNode: NodeName;
	nodes: GraphNodeDefinition[];
}

export interface RunState {
	runId: string;
	graph: GraphKind;
	currentNode: NodeName;
	round: number;
	fixIteration: number;
	status: RunStatus;
}

export interface TransitionInput extends RunState {
	verdict?: string;
	allComplete: boolean;
}

export interface TransitionDecision {
	kind: "stay" | "advance" | "terminal" | "blocked";
	nextNode: NodeName;
	round: number;
	fixIteration: number;
	replyTo: string;
	reason: string;
}

/** Host file requested for one run; workers receive a retained copy, never this source path. */
export interface RunInputDeclaration {
	readonly modelReadable?: boolean;
	readonly name: string;
	readonly path: string;
}

export interface RunInput {
	readonly modelReadable?: boolean;
	readonly name: string;
	readonly sourcePath: string;
	readonly sha256: string;
	readonly bytes: number;
}

export interface RunInitializationOptions {
	readonly sourceGrant?: string;
	readonly reviewPaths?: readonly string[];
	readonly previousRunId?: string;
	readonly evidenceOnly?: boolean;
	readonly workspaceRoot?: string;
	readonly dispatchWorkspaceRoot?: string;
	/** Frozen at init for repository builds (tasks/handoff-feature-branch-workspaces.md); absent means projection. */
	readonly workspaceModel?: 'projection' | 'branch';
	readonly adaptiveBuild?: unknown;
	/** Repository build initialization option: omitted defaults on at the extension boundary; true requires a supported marker. */
	readonly implementationSpec?: boolean;
	/** Distinguishes explicit true from extension default-on when implementationSpec is resolved for callers. */
	readonly implementationSpecRequired?: boolean;
	/** Named-proof manifests for explicit v1 builds; frozen at initialization. */
	readonly v1Manifests?: Record<string, unknown>;
	readonly hostServices?: readonly string[];
	readonly inputs?: readonly RunInput[];
	/** The session that owns this run's collection; absent when the caller has no session identity. */
	readonly supervisorSessionId?: string;
	readonly readPolicy?: false | { readonly repositoryBytes?: number };
	readonly diagnostics?: false | { readonly privateTraces?: boolean; readonly summary?: boolean; readonly summaryRetentionDays?: number; readonly traceRetentionDays?: number; readonly maxTotalBytes?: number; readonly maxAttemptSummaryBytes?: number; readonly maxAttemptTraceBytes?: number } ;
}

/** The automatic collector's own record for one attempt: first signal, retry budget and delivery. */
export interface CollectionState {
	readonly firstSeenAt: string | null;
	readonly attempts: number;
	readonly notifiedAt: string | null;
	/**
	 * When the collector gave up capturing this attempt, and why. This is a fact about collection, not about
	 * the worker: the attempt keeps no outcome, its run directory is kept, and `op=collect` can still capture it.
	 */
	readonly failedAt: string | null;
	readonly failure: string | null;
}

/** One captured attempt whose outcome the owning supervisor has not yet been told about. */
export interface CollectionNotificationTarget {
	readonly runId: string;
	readonly operationId: string;
	readonly attemptKey: string;
	readonly agentName: string | null;
}

export interface RunRow {
	id: string;
	story: string;
	graph_name: GraphKind;
	task: string;
	status: RunStatus;
	policy_json: string;
	policy_digest: string;
	created_at: string;
	updated_at: string;
	/** A home run's working directory (`$HOME` or under it); null for every repository run. */
	workspace_root: string | null;
	/** Canonical initialization cwd; null preserves the legacy session-cwd fallback. */
	dispatch_workspace_root: string | null;
	inputs_json: string;
	/** The session that owns this run's automatic collection; null when no session identity was available. */
	supervisor_session_id: string | null;
}

export interface StateRow {
	run_id: string;
	current_node: NodeName;
	round: number;
	fix_iteration: number;
	status: RunStatus;
	updated_at: string;
}

export interface OperationRow {
	id: string;
	run_id: string;
	node: NodeName;
	slice_id: string | null;
	agent_id: string | null;
	status: OperationStatus;
	read_only: number;
	owned_paths_json: string;
	round: number;
	fix_iteration: number;
	transient_attempts: number;
	model_attempt: number;
	selected_model: string | null;
	command_json: string | null;
	task: string;
	verdict: string | null;
	classifier_reason: string | null;
	retry_reason: string | null;
	fallback_reason: string | null;
	last_error: string | null;
	retry_not_before: string | null;
	created_at: string;
	started_at: string | null;
	finished_at: string | null;
}

export interface EventRow {
	id: number;
	ts: string;
	run_id: string;
	operation_id: string | null;
	agent_id: string | null;
	type: string;
	node: NodeName | null;
	from_agent: string | null;
	to_agent: string | null;
	reply_to: string | null;
	from_node: NodeName | null;
	to_node: NodeName | null;
	verdict: string | null;
	payload_json: string;
}

export const LEDGER_OUTCOMES = ["accepted", "blocked", "failed"] as const;
export type LedgerOutcome = (typeof LEDGER_OUTCOMES)[number];

/**
 * A claim's evidence state, stored as a state rather than written as prose. `unverified` and
 * `unverified-recall` are the byte-exact markers the supervisor rules require, so a claim that rests
 * on memory or inference cannot be reported as though it had been checked.
 */
export const LEDGER_CLAIM_STATUSES = ["verified", "unverified", "unverified-recall"] as const;
export type LedgerClaimStatus = (typeof LEDGER_CLAIM_STATUSES)[number];

export interface LedgerClaimRow {
	position: number;
	claim: string;
	evidence: string;
	status: LedgerClaimStatus;
}

/**
 * `percentage` is stored as the caller supplied it, not derived: an audit that recomputes it is only
 * meaningful if a recorded figure can disagree with its own components.
 */
export interface LedgerAggregateRow {
	position: number;
	name: string;
	numerator: number;
	denominator: number;
	percentage: number;
}

export interface LedgerEntryRow {
	id: string;
	story: string;
	sequence: number;
	topic: string;
	runId: string;
	tier: string;
	model: string;
	outcome: LedgerOutcome;
	dispatchedAt: string;
	task: string;
	claims: LedgerClaimRow[];
	aggregates: LedgerAggregateRow[];
}

export interface LedgerFinding {
	entry: string;
	code: "LEDGER_EMPTY" | "SEQUENCE_GAP" | "AGGREGATE_INVALID" | "AGGREGATE_MISMATCH";
	message: string;
}

export interface StoryLedgerAudit {
	story: string;
	entries: number;
	valid: boolean;
	findings: LedgerFinding[];
}

export interface LedgerEntryInput {
	story: string;
	topic: string;
	runId: string;
	tier: string;
	model: string;
	outcome: LedgerOutcome;
	task: string;
	dispatchedAt?: string;
	claims?: readonly { claim: string; evidence: string; status: LedgerClaimStatus }[];
	aggregates?: readonly { name: string; numerator: number; denominator: number; percentage: number }[];
}
