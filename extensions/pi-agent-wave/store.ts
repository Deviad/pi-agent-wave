import { Database } from "./sqlite.ts";
import { retainSupervisorHead, recoveryPin } from './lib/workspace-pin.ts';
import { acceptanceCommitReachable, commitBranchAcceptance, freezeBranchTree, freezeBuildTree, isBranchDescendant, openBuildTree, planBranchRollback, publicationProofValid, publishBranchTree, removeBuildTree, runBranchName, undoBranchAcceptance, type BranchRollbackPlan, type BuildTree, type PublishedBranchProof } from "./lib/build-worktree.ts";
import { generationLease, reconcileGeneration, selectGeneration, type VmGeneration } from "./lib/vm-generation.ts";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { assertRunDirectory, checkRunRemoval, removeNamedChild, removeRunDirectory, runDirectoryOfAgent, RunDirectoryError } from "./lib/run-directory.ts";
import { assertCurrentReview, freezeReview, type Review } from "./lib/review-revision.ts";
import { resolveAgentDir } from './lib/agent-paths.mjs';
import { renderCapsule, sourceObservation, workflowOwnership, type SourceOutputs, type WorkflowFact } from './lib/workflow-capsule.ts';
import { freezeWindows } from './lib/workflow-window.ts';
import { acceptedPlans } from './lib/adaptive/step-plan-validator.ts';
import type { AdaptiveBuild } from './lib/adaptive/build-policy-resolver.ts';
import { environmentDigest, initializeAutomatic, proposalFor, sealedLedger, validateAuthority } from './lib/adaptive/automatic-init.ts';
import { findingUnits, markedRepairSelectionText } from './lib/implementation-spec/repair.ts';
import { acceptedPayload, retainedDesign, automaticSchemaSql, bindOperation, compileRetained, frozenDecision, verifyOperation } from './lib/adaptive/automatic-graph.ts';
import type { Obligation } from './lib/implementation-spec/obligations.ts';
import type { CompiledSlice, PlanAuthority, ProofUnit } from './lib/adaptive/automatic-contract.ts';
import { automaticView, projectionScope, type AutomaticFacts } from './lib/adaptive/automatic-view.ts';
import { captureReplayPin, requireReplacement, verifyUnlaunched } from './lib/adaptive/replay-grant.ts';
import { preflightRepair, repairAssignment, selectRepairProofs } from './lib/adaptive/repair-plan.ts';
import { freezeSkills } from './lib/workflow-skills.ts';
import { claimSources } from './lib/collection-grant.ts';
import { eligible, readWorkflow } from './lib/workflow-eligibility.ts';
import { frozenReview, packagedReview, reviewContext, reviewIdentity, validateReview, type ReviewPolicy } from './lib/adversarial-review.ts';
import { decideTransition, graphDefinition, verdictChoices, verdictGuidance } from "./graph-core.ts";
import { automaticTransportFailure, classifyFailure, retryDelayMs, selectModelFallback, startupFailureSignature, type ModelFallbackDecision } from "./retry.ts";
import { parseAcpAgent, parseAcpxState, type AcpAgent, type AcpxState } from "./lib/acpx-types.ts";
import { headlessPresentationIdentity, herdrPresentationIdentity, parseWorkerTransportKind, type WorkerPresentationIdentity, type WorkerTransportKind } from "./lib/worker-transport.ts";
import { createAcpxAttemptIdentity } from "./lib/acpx-types.ts";
import { selectAcpAgent } from "./lib/acpx-select.ts";
import { RuntimeContentStore } from "./lib/runtime-content.ts";
import { parseRunInputs, validateReadableScope } from "./lib/run-inputs.ts";
import { RuntimeIntegration, type IntegrationStatus } from "./lib/runtime-integration.ts";
import { parseRuntimeStagingManifest } from "./lib/runtime-staging.ts";
import { canonical, candidateContents, type RuntimeLedger, type OperatorRuntimeLedger, parseRuntimeCandidate, parseRuntimeCheckpoint, type RuntimeCheckpoint, parseRuntimeContent, parseRuntimeDecisionKind, parseRuntimeObservation, parseRuntimeOutcome, runtimeDigest, type ResultContract, type RuntimeAttempt, type RuntimeAttemptInput, type RuntimeContent, type RuntimeDecision, type RuntimeDecisionInput, type RuntimeDecisionKind, type RuntimeRetryInput, type RuntimeRetryResult, type RuntimeSettlementInput } from "./lib/runtime-results.ts";
import type {
	CollectionNotificationTarget,
	CollectionState,
	EventRow,
	FrozenPolicy,
	GraphKind,
	LedgerAggregateRow,
	LedgerClaimRow,
	LedgerEntryInput,
	LedgerEntryRow,
	LedgerFinding,
	ModelPolicyInput,
	NodeName,
	OperationRow,
	OperationStatus,
	OperationalCommand,
	OperationalCommandSpec,
	PolicyRoute,
	ResolvedPolicy,
	RunRow,
	RunInput,
	RunInitializationOptions,
	RunState,
	RunStatus,
	SliceSpec,
	StateRow,
	StoryLedgerAudit,
} from "./types.ts";
import { LEDGER_CLAIM_STATUSES, LEDGER_OUTCOMES } from "./types.ts";

/**
 * Durable home for graph runs, retained content and diagnostics. Deliberately not a cache directory:
 * the store is the single source of truth for a story's execution record, and `prune` cascades, so a
 * reclamable location would let the trail be deleted as if it were scratch. `DELEGATE_GRAPH_DB` is
 * the documented override; tests and drivers point it at a temporary file.
 */
export const DEFAULT_GRAPH_HOME = join(homedir(), ".local", "share", "delegate-graph");
export const DEFAULT_DB_PATH = join(DEFAULT_GRAPH_HOME, "delegate-graph.db");

/**
 * The schema version this build migrates to. Tests pin the store against this rather than a literal,
 * and `migrate()` refuses a build whose migrations stop short of it, so forgetting to bump it is a
 * loud failure instead of a store that silently reports an older version.
 */
export const CURRENT_SCHEMA_VERSION = 26;

type AdviceReason = "interrupted" | "mixed" | "provider" | "tools" | "empty" | "dropped";
type AdviceEvent = "started" | "answered" | "unavailable" | "release";
interface ParkedAdvice {
	state: "pending" | "claimed" | "started" | "answered" | "unavailable";
	claimId: string | null;
	reason: AdviceReason | null;
}

import { correctPlan } from './lib/implementation-spec/correction.ts';
import { compileInitialV1, initialV1Envelope } from './lib/implementation-spec/dispatch.ts';
import { compileSlices, readOrdinary } from './lib/implementation-spec/ordinary.ts';
import { catalogObligations } from './lib/implementation-spec/catalog-obligations.ts';
import { freezeSpecRecoveryPolicy, validateSpecRecoveryPolicy, type SpecRecoveryPolicy } from './lib/implementation-spec/limits.ts';

export interface StoreOptions {
	/** Private offline rehearsal only; never read from tool parameters. */
	prepareSpecifications?: true;
	v1Manifests?: Record<string,unknown>;
	specificationCatalog?: (authority: PlanAuthority) => readonly Obligation[];
	dbPath?: string;
	now?: () => Date;
	random?: () => number;
}

export type VisibleTransport = WorkerTransportKind;

export interface RecordOperationInput {
	runId: string;
	operationId: string;
	status: OperationStatus;
	verdict?: string;
	error?: string;
	agentId?: string;
	agentName?: string;
	transport?: VisibleTransport;
	modelPolicy?: ModelPolicyInput;
	policyDigest?: string;
	selectedModel?: string;
	modelAttempt?: number;
	retryReason?: string;
	fallbackReason?: string;
	payload?: Record<string, unknown>;
}

export interface RecordOperationResult {
	state: RunState;
	operation: OperationRow;
	retry?: { attempt: number; modelAttempt: number; selectedModel: string | null; delayMs: number; notBefore: string };
	requiresUserDecision?: boolean;
}

export interface AgentRegistration {
	id?: string;
	runId: string;
	name: string;
	node: NodeName;
	role: string;
	transport: VisibleTransport;
	herdrAgent?: string;
	tabId?: string;
	policyDigest?: string;
	selectedModel?: string;
	modelAttempt?: number;
	acpAgent?: AcpAgent;
	acpxRecordId?: string;
	acpxSessionId?: string;
	acpxState?: AcpxState;
	acpxAttemptKey?: string;
	agentFsSessionId?: string;
	agentFsDbPath?: string;
	herdrPaneId?: string;
	acpxCancelScript?: string;
	/** The directory `init` created for this worker. Checked against the run root before it is recorded. */
	runDirectory?: string;
	currentTask: string;
}

interface AgentDbRow {
	id: string;
	run_id: string;
	name: string;
	node: NodeName;
	role: string;
	transport: string;
	herdr_agent: string | null;
	tab_id: string | null;
	policy_digest: string | null;
	selected_model: string | null;
	model_attempt: number;
	acp_agent: string | null;
	acpx_record_id: string | null;
	acpx_session_id: string | null;
	acpx_state: string | null;
	acpx_attempt_key: string | null;
	agentfs_session_id: string | null;
	agentfs_db_path: string | null;
	herdr_pane_id: string | null;
	acpx_cancel_script: string | null;
	/** Recorded at dispatch since schema v17; null on rows written before it. */
	run_directory: string | null;
	status: OperationStatus;
	current_task: string;
	created_at: string;
	last_activity_at: string;
}

export interface AgentRow extends AgentDbRow {
	transport: WorkerTransportKind;
	presentation_identity: WorkerPresentationIdentity | null;
}

interface CountRow {
	count: number;
}

/** One queued supervisor brief; the text is byte-exact as recorded. */
export interface OperationBrief {
	readonly seq: number;
	readonly text: string;
	readonly sha256: string;
	readonly createdAt: string;
}
interface RuntimeAttemptRow {
	attempt_key: string;
	run_id: string;
	operation_id: string;
	identity_json: string;
	outcome_json: string | null;
	candidate_json: string | null;
	candidate_id: string | null;
	observation_json: string | null;
	agent_id: string | null;
	started_at: string;
	finished_at: string | null;
	superseded_at: string | null;
	briefs_through_seq: number;
}

interface RuntimeDecisionRow {
	attempt_key: string;
	candidate_id: string;
	decision: string;
	verdict: string | null;
	reason: string;
	integration_id: string | null;
	payload_json: string | null;
	decided_at: string;
}

export interface RuntimeDecisionResult {
	readonly attempt: RuntimeAttempt;
	readonly state: RunState;
	readonly operation: OperationRow;
}

/** A correction is only ever aimed at the stranded shape described in specification.md §3.3b. */
export interface RuntimeDecisionCorrectionInput {
	readonly runId: string;
	readonly operationId: string;
	readonly candidateId: string;
	readonly verdict: string;
	readonly reason: string;
}

export interface RuntimeDecisionCorrection {
	readonly attemptKey: string;
	readonly candidateId: string;
	readonly originalDecision: RuntimeDecisionKind;
	readonly verdict: string;
	readonly reason: string;
	readonly createdAt: string;
}

export interface RuntimeDecisionCorrectionResult {
	readonly correction: RuntimeDecisionCorrection;
	readonly state: RunState;
	readonly operation: OperationRow;
}

interface SliceRow {
	slice_id: string | null;
	task: string;
	owned_paths_json: string;
}

function graphHash(definition: object): string {
	return createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

function plannerModelLimits(policy: ResolvedPolicy, windows: Record<string, { contextWindow: number; maxTokens: number }>) {
	const keys = Object.keys(windows).sort();
	const preferred = policy.routes.find(r => r.role === 'thinker')?.chain[0] ?? policy.routes.find(r => r.role === 'implementer')?.chain[0] ?? keys[0];
	const key = preferred && windows[preferred] ? preferred : keys[0];
	const win = key ? windows[key] : undefined;
	return win && Number.isSafeInteger(win.contextWindow) && win.contextWindow > 0 && Number.isSafeInteger(win.maxTokens) && win.maxTokens > 0
		? { contextWindow: win.contextWindow, maxTokens: win.maxTokens } : null;
}

/** Canonical, key-sorted serialization so equal policies always hash identically. */
function stableStringify(value: unknown): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function policyDigest(policy: ResolvedPolicy): string {
	return createHash("sha256").update(stableStringify(policy)).digest("hex");
}

/** The default auto policy persisted when a run initializes without an explicitly resolved one. */
export const DEFAULT_AUTO_POLICY: ResolvedPolicy = { input: { kind: "auto" }, routes: [] };

/**
 * Where `delegate_core.py:startup_failure_evidence_dir` retains a failed `sessions ensure`'s evidence for one
 * attempt; both apply the same rule, every character outside `[A-Za-z0-9_-]` in a component becoming `-`.
 */
export function startupFailureEvidenceDirectory(graphHome: string, runId: string, operationId: string, transientAttempt: number, model: string): string {
	const component = (value: string | number) => String(value).replace(/[^A-Za-z0-9_-]/g, "-");
	return join(graphHome, "evidence", component(runId), ["startup-failure", component(operationId), component(transientAttempt), component(model)].join("-"));
}

function ensurePrivatePath(dbPath: string): void {
	mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
	chmodSync(dirname(dbPath), 0o700);
}

function nodeIsReadOnly(node: NodeName): boolean {
	return node !== "implement" && node !== "source_search";
}

export function roleForNode(node: NodeName): string {
	if (node.startsWith("thinker")) return "thinker";
	if (node === "implement") return "implementer";
	if (node === "review") return "reviewer";
	if (node === "test") return "tester";
	if (node === "audit") return "auditor";
	if (node === "search" || node === "source_search") return "searcher";
	return "supervisor";
}

function canonicalWritablePath(path: string): string {
	let current = resolve(path);
	const missing: string[] = [];
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		missing.unshift(basename(current));
		current = parent;
	}
	const physical = existsSync(current) ? realpathSync(current) : current;
	return resolve(physical, ...missing);
}

function assertDisjointOwnership(slices: Array<{ id: string; ownedPaths?: string[] }>, label = "implementation slice"): void {
	const owners = new Map<string, string>();
	for (const slice of slices) {
		if (!slice.ownedPaths?.length) throw new Error(`${label} ${slice.id} requires ownedPaths`);
		for (const path of slice.ownedPaths) {
			const physical = canonicalWritablePath(path);
			for (const [owned, previous] of owners) {
				const candidateWithinOwned = relative(owned, physical);
				const ownedWithinCandidate = relative(physical, owned);
				if ((!candidateWithinOwned.startsWith("..") && candidateWithinOwned !== "") || (!ownedWithinCandidate.startsWith("..") && ownedWithinCandidate !== "") || owned === physical) {
					throw new Error(`writable path ${path} is owned by both ${previous} and ${slice.id}`);
				}
			}
			owners.set(physical, slice.id);
		}
	}
}

function validateOperationalCommands(commands: OperationalCommandSpec[] | undefined): OperationalCommandSpec[] {
	if (!commands?.length) throw new Error("operations graph requires at least one structured command");
	for (const item of commands) {
		if (!item.id?.trim() || !item.name?.trim()) throw new Error("operational command requires id and name");
		const command = item.command as OperationalCommand | undefined;
		if (!command?.executable?.trim() || !command.cwd?.trim() || !Array.isArray(command.args) || command.args.some((value) => typeof value !== "string")) {
			throw new Error(`operational command ${item.id} requires executable, argv, and cwd`);
		}
		if (item.checkpoint !== undefined) {
			if (typeof item.checkpoint !== "string" || !item.checkpoint.trim()) throw new Error(`operational command ${item.id} checkpoint must be a path`);
			const checkpoint = resolve(command.cwd, item.checkpoint);
			const inside = item.ownedPaths?.some((owned) => { const root = resolve(command.cwd, owned); return checkpoint === root || checkpoint.startsWith(`${root}/`); });
			if (!inside) throw new Error(`operational command ${item.id} checkpoint must lie under one of its owned paths`);
		}
	}
	assertDisjointOwnership(commands, "operational command");
	return commands;
}

type SourceAssignment = Pick<OperationRow, 'owned_paths_json' | 'command_json'>;

function commandPaths(assignment: SourceAssignment) {
	if (!assignment.command_json) throw new Error('[workflow_stale_context] missing source command');
	const command: OperationalCommand = JSON.parse(assignment.command_json);
	const local = (path: string) => {
		const name = relative(command.cwd, resolve(command.cwd, path));
		if (!name || name === '..' || name.startsWith('../') || isAbsolute(name)) throw new Error('[workflow_stale_context] invalid source destination');
		return name;
	};
	return { local, declared: command.checkpoint ? local(command.checkpoint) : null };
}

function sourceOutputs(assignment: SourceAssignment, observed: RuntimeCheckpoint | null): SourceOutputs {
	const { local, declared } = commandPaths(assignment);
	return {
		destinations: workflowOwnership(assignment.owned_paths_json).map(local),
		checkpoint: declared ? { declared, observed: observed?.path === declared ? observed : null } : null,
	};
}

type WorkflowRow = WorkflowFact & SourceAssignment & { slice_id: string | null; annotations: string | null; checkpoint: string | null };

function workflowFact({ slice_id, annotations, checkpoint, owned_paths_json, command_json, ...fact }: WorkflowRow): WorkflowFact {
	if (fact.decision !== 'accepted' || (fact.node !== 'search' && fact.node !== 'source_search')) return fact;
	const source = sourceObservation(slice_id, annotations && JSON.parse(annotations));
	if (fact.node === 'search') return { ...fact, source };
	const outputs = sourceOutputs({ owned_paths_json, command_json }, checkpoint ? parseRuntimeCheckpoint(JSON.parse(checkpoint)) : null);
	return { ...fact, source: { ...source, ...outputs } };
}

export function slicesFromPayload(payload: Record<string, unknown> | undefined): SliceSpec[] {
	const candidate = payload?.slices;
	if (!Array.isArray(candidate) || candidate.length === 0) {
		throw new Error("thinker result must include at least one slice");
	}
	return candidate.map((value, index) => {
		if (!value || typeof value !== "object") throw new Error(`slice ${index + 1} must be an object`);
		const slice = value as Partial<SliceSpec>;
		if (!slice.id || !slice.name || !slice.task) throw new Error(`slice ${index + 1} requires id, name, and task`);
		return {
			id: slice.id,
			name: slice.name,
			task: slice.task,
			ownedPaths: Array.isArray(slice.ownedPaths) ? slice.ownedPaths : undefined,
			readOnly: Boolean(slice.readOnly),
		};
	});
}

/** Owns the SQLite event stream and materialized state for every delegate graph run. */
/**
 * Validates a home run's working directory: an existing real directory equal to or under the real
 * `$HOME`, on a graph whose operations take the run's directory (an operations command names its own).
 */
function homeWorkspaceRoot(path: string, graph: GraphKind): string {
	if (graph !== "build" && graph !== "research") throw new Error("a home workspace is only for the build or research graph");
	const home = realpathSync(homedir());
	const expanded = path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
	if (!isAbsolute(expanded)) throw new Error("a home workspace must be an absolute path or start with ~");
	let real: string;
	try { real = realpathSync(expanded); } catch { throw new Error(`a home workspace must be an existing directory: ${expanded}`); }
	if (!statSync(real).isDirectory()) throw new Error(`a home workspace must be an existing directory: ${real}`);
	if (real !== home && !real.startsWith(`${home}/`)) throw new Error(`a home workspace must be HOME or a directory under HOME (${home}): ${real}`);
	return real;
}

export class FreshRunRequiredError extends Error {}

const RECONCILIATION = Symbol("reconciliation");
const VIEWING = Symbol("viewing");

function normalizeReadPolicyOption(options: RunInitializationOptions): { version: 1; repositoryBytes: number } | null {
	if (options.readPolicy === undefined) return { version: 1, repositoryBytes: 131072 };
	if (options.readPolicy === false) {
		if (options.reviewPaths) throw new Error('[read_policy_unsupported] readPolicy:false is unnecessary on independent review');
		return null;
	}
	if (options.reviewPaths) throw new Error('[read_policy_unsupported] readPolicy does not apply to independent review');
	if (typeof options.readPolicy !== 'object' || options.readPolicy === null || Array.isArray(options.readPolicy)) {
		throw new Error('[read_policy_invalid] readPolicy must be false or an object');
	}
	const keys = Object.keys(options.readPolicy);
	if (keys.some((key) => key !== 'repositoryBytes')) throw new Error('[read_policy_invalid] unknown readPolicy key');
	const budget = options.readPolicy.repositoryBytes ?? 131072;
	if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 16384 || budget > 4194304) {
		throw new Error('[read_policy_invalid] repositoryBytes must be an integer between 16384 and 4194304');
	}
	return { version: 1, repositoryBytes: budget };
}

export interface FrozenDiagnosticsPolicy {
	readonly version: 1;
	readonly summary: boolean;
	readonly privateTraces: boolean;
	readonly summaryRetentionDays: number;
	readonly traceRetentionDays: number;
	readonly maxTotalBytes: number;
	readonly maxAttemptSummaryBytes: number;
	readonly maxAttemptTraceBytes: number;
}

function normalizeDiagnosticsOption(options: RunInitializationOptions, isReview: boolean): FrozenDiagnosticsPolicy | null {
	if (options.diagnostics === false) return null;
	if (options.diagnostics !== undefined && (typeof options.diagnostics !== 'object' || options.diagnostics === null || Array.isArray(options.diagnostics))) {
		throw new Error('[diagnostics_invalid] diagnostics must be false or an object');
	}
	const allowed = new Set(['privateTraces', 'summary', 'summaryRetentionDays', 'traceRetentionDays', 'maxTotalBytes', 'maxAttemptSummaryBytes', 'maxAttemptTraceBytes']);
	const given = options.diagnostics ?? {};
	if (Object.keys(given).some((key) => !allowed.has(key))) throw new Error('[diagnostics_invalid] unknown diagnostics key');
	const merged = {
		version: 1 as const, summary: true, privateTraces: false, summaryRetentionDays: 7, traceRetentionDays: 7,
		maxTotalBytes: 268435456, maxAttemptSummaryBytes: 4194304, maxAttemptTraceBytes: 16777216, ...given,
	};
	if (typeof merged.summary !== 'boolean' || typeof merged.privateTraces !== 'boolean') throw new Error('[diagnostics_invalid] summary/privateTraces must be booleans');
	if (isReview && merged.privateTraces) throw new Error('[diagnostics_unsupported] privateTraces is refused for independent review');
	for (const key of ['summaryRetentionDays', 'traceRetentionDays'] as const) {
		if (!Number.isSafeInteger(merged[key]) || merged[key] < 1 || merged[key] > 365) throw new Error(`[diagnostics_invalid] ${key} must be 1..365`);
	}
	if (!Number.isSafeInteger(merged.maxTotalBytes) || merged.maxTotalBytes < 1048576 || merged.maxTotalBytes > 1073741824) {
		throw new Error('[diagnostics_invalid] maxTotalBytes must be an integer between 1048576 and 1073741824');
	}
	if (!Number.isSafeInteger(merged.maxAttemptSummaryBytes) || merged.maxAttemptSummaryBytes < 32768 || merged.maxAttemptSummaryBytes > 67108864) {
		throw new Error('[diagnostics_invalid] maxAttemptSummaryBytes must be an integer between 32768 and 67108864');
	}
		if (!Number.isSafeInteger(merged.maxAttemptTraceBytes) || merged.maxAttemptTraceBytes < 32768 || merged.maxAttemptTraceBytes > 67108864) {
			throw new Error('[diagnostics_invalid] maxAttemptTraceBytes must be an integer between 32768 and 67108864');
		}
	return merged;
}

export class GraphStore {
	readonly dbPath: string;
	private readonly db: Database;
	private readonly now: () => Date;
	private readonly random: () => number;

	/** A targeted repair must not migrate, link VM resources or recover unrelated branch rollbacks. */
	static openForReconciliation(dbPath: string): Pick<GraphStore, "reconcileCancelledRunOperations" | "retainRunEvidence" | "close"> {
		return new GraphStore({ dbPath }, RECONCILIATION);
	}

	/** Read-only viewer projection: no migrations, no writes, no VM linking or rollback recovery. */
	static openForViewing(dbPath: string): Pick<GraphStore, "automaticView" | "close"> {
		return new GraphStore({ dbPath }, VIEWING);
	}

	private readonly prepareSpecifications: boolean;
	private readonly v1Manifests: StoreOptions['v1Manifests'];
	private readonly specificationCatalog: StoreOptions['specificationCatalog'];
	constructor(options: StoreOptions = {}, mode?: typeof RECONCILIATION | typeof VIEWING) {
		this.prepareSpecifications = options.prepareSpecifications === true;
		this.v1Manifests = structuredClone(options.v1Manifests);
		this.specificationCatalog = options.specificationCatalog;
		this.dbPath = options.dbPath ?? process.env.DELEGATE_GRAPH_DB ?? DEFAULT_DB_PATH;
		this.now = options.now ?? (() => new Date());
		this.random = options.random ?? Math.random;
		if (mode === RECONCILIATION) {
			if (!statSync(this.dbPath).isFile()) throw new Error("reconciliation requires an existing graph database");
			this.db = new Database(this.dbPath);
			try {
				this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
				if (this.schemaVersion() !== CURRENT_SCHEMA_VERSION) throw new Error(`reconciliation requires schema v${CURRENT_SCHEMA_VERSION}`);
			} catch (error) {
				this.db.close();
				throw error;
			}
			return;
		}
		if (mode === VIEWING) {
			if (!statSync(this.dbPath).isFile()) throw new Error("viewing requires an existing graph database");
			this.db = new Database(this.dbPath, { readonly: true });
			try {
				this.db.exec("PRAGMA busy_timeout=5000;");
				if (this.schemaVersion() !== CURRENT_SCHEMA_VERSION) throw new Error(`viewing requires schema v${CURRENT_SCHEMA_VERSION}`);
			} catch (error) {
				this.db.close();
				throw error;
			}
			return;
		}
		ensurePrivatePath(this.dbPath);
		this.db = new Database(this.dbPath, { create: true, strict: true });
		this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
		this.migrate();
		chmodSync(this.dbPath, 0o600);
		if (existsSync(`${this.dbPath}.vm-link-pending`)) this.transaction(() => this.reconcileVmLink());
		this.recoverBranchRollbacks();
	}

	/**
	 * Finish only the rollback transitions that were already identified and whose placement is
	 * undone. Anything else keeps its intent and its error: recovery never removes a commit whose
	 * change is still present, and never touches unrelated work (US-009).
	 */
	private recoverBranchRollbacks(): void {
		if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_rollbacks'").get()) return;
		const pending = this.db.query<{ integration_id: string; run_id: string; candidate_id: string; attempt_key: string; commit_oid: string; parent_oid: string; manifest_reference: string }, []>(
			"SELECT integration_id,run_id,candidate_id,attempt_key,commit_oid,parent_oid,manifest_reference FROM branch_rollbacks WHERE state='intent'").all();
		for (const intent of pending) {
			const journal = new RuntimeIntegration(this.dbPath);
			let state: IntegrationStatus['state'] | null;
			try { state = journal.get(intent.integration_id)?.state ?? null; } finally { journal.close(); }
			if (state !== 'rolled_back') continue;
			const tree = this.buildTree(intent.run_id);
			if (!tree || tree.branch === undefined) continue;
			try {
				const manifest = parseRuntimeStagingManifest(JSON.parse(new RuntimeContentStore(this.dbPath).read(parseRuntimeContent(JSON.parse(intent.manifest_reference)), 16 * 1024 * 1024).toString('utf8')));
				undoBranchAcceptance(tree, intent.run_id, intent.candidate_id, intent.attempt_key, manifest.changes, { commit: intent.commit_oid, parent: intent.parent_oid });
				this.completeRollbackIntent(intent.integration_id);
			} catch (error) {
				this.parkRollbackIntent(intent.integration_id, error instanceof Error ? error.message : String(error));
			}
		}
	}

	private recordRollbackIntent(integrationId: string, runId: string, candidateId: string, attemptKey: string, plan: BranchRollbackPlan, manifestReference: RuntimeContent): void {
		this.db.query(`INSERT INTO branch_rollbacks(integration_id,run_id,candidate_id,attempt_key,commit_oid,parent_oid,manifest_reference,state,error,created_at) VALUES (?,?,?,?,?,?,?,'intent',NULL,?)
			ON CONFLICT(integration_id) DO UPDATE SET commit_oid=excluded.commit_oid, parent_oid=excluded.parent_oid, manifest_reference=excluded.manifest_reference, state='intent', error=NULL`)
			.run(integrationId, runId, candidateId, attemptKey, plan.commit, plan.parent, JSON.stringify(manifestReference), this.iso());
	}

	private completeRollbackIntent(integrationId: string): void {
		this.db.query("UPDATE branch_rollbacks SET state='done', error=NULL WHERE integration_id=?").run(integrationId);
	}

	private parkRollbackIntent(integrationId: string, error: string): void {
		this.db.query("UPDATE branch_rollbacks SET error=? WHERE integration_id=?").run(error, integrationId);
	}

	private reconcileVmLink(): void {
		reconcileGeneration(this.dbPath, run => Boolean(this.db.query("SELECT id FROM runs WHERE id=?").get(run)));
	}

	private migrate(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
			CREATE TABLE IF NOT EXISTS runs (
				id TEXT PRIMARY KEY,
				story TEXT NOT NULL,
				graph_name TEXT NOT NULL CHECK(graph_name IN ('build','research','operations')),
				task TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('active','terminal','blocked','awaiting_user','deferred','cancelled')),
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS graphs (
				run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
				name TEXT NOT NULL,
				definition_json TEXT NOT NULL,
				sha256 TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS agents (
				id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
				name TEXT NOT NULL,
				node TEXT NOT NULL,
				role TEXT NOT NULL,
				transport TEXT NOT NULL,
				herdr_agent TEXT,
				tab_id TEXT,
				status TEXT NOT NULL CHECK(status IN ('pending','running','completed','failed','blocked','cancelled')),
				current_task TEXT NOT NULL,
				created_at TEXT NOT NULL,
				last_activity_at TEXT NOT NULL,
				UNIQUE(run_id, name)
			);
			CREATE TABLE IF NOT EXISTS operations (
				id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
				node TEXT NOT NULL,
				slice_id TEXT,
				agent_id TEXT REFERENCES agents(id),
				status TEXT NOT NULL CHECK(status IN ('pending','running','completed','failed','blocked','cancelled')),
				read_only INTEGER NOT NULL CHECK(read_only IN (0,1)),
				owned_paths_json TEXT NOT NULL DEFAULT '[]',
				round INTEGER NOT NULL,
				fix_iteration INTEGER NOT NULL,
				transient_attempts INTEGER NOT NULL DEFAULT 0,
				command_json TEXT,
				task TEXT NOT NULL,
				verdict TEXT,
				classifier_reason TEXT,
				last_error TEXT,
				retry_not_before TEXT,
				created_at TEXT NOT NULL,
				started_at TEXT,
				finished_at TEXT
			);
			CREATE TABLE IF NOT EXISTS events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ts TEXT NOT NULL,
				run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
				operation_id TEXT REFERENCES operations(id),
				agent_id TEXT REFERENCES agents(id),
				type TEXT NOT NULL,
				node TEXT,
				from_agent TEXT,
				to_agent TEXT,
				reply_to TEXT,
				from_node TEXT,
				to_node TEXT,
				verdict TEXT,
				payload_json TEXT NOT NULL DEFAULT '{}'
			);
			CREATE TABLE IF NOT EXISTS state (
				run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
				current_node TEXT NOT NULL,
				round INTEGER NOT NULL,
				fix_iteration INTEGER NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('active','terminal','blocked','awaiting_user','deferred','cancelled')),
				updated_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_operations_current ON operations(run_id, node, round, fix_iteration, status);
			CREATE INDEX IF NOT EXISTS idx_events_run_ts ON events(run_id, ts, id);
			CREATE INDEX IF NOT EXISTS idx_agents_run ON agents(run_id, status);
		`);
		const version = this.schemaVersion();
		if (version < 1) this.db.exec("INSERT INTO schema_version(version) VALUES (1)");
		// Always inspect columns so interrupted migrations repair idempotently.
		this.migrateToV2();
		this.migrateToV3();
		this.migrateToV4();
		this.migrateToV5();
		this.migrateToV6();
		this.migrateToV7();
		this.migrateToV8();
		this.migrateToV9();
		this.migrateToV10();
		this.migrateToV11();
		this.migrateToV12();
		this.migrateToV13();
		this.migrateToV14();
		this.migrateToV15();
		this.migrateToV16();
		this.migrateToV17();
		this.migrateToV18();
		this.migrateToV19();
		this.migrateToV20();
		this.migrateToV21();
		this.migrateToV22();
		this.migrateToV23();
		this.migrateToV24();
		this.migrateToV25();
		if (this.schemaVersion() < 26) this.transaction(() => {
			if (this.schemaVersion() < 26) this.db.exec(automaticSchemaSql);
		});
		if (this.schemaVersion() !== CURRENT_SCHEMA_VERSION) {
			throw new Error(`store migrated to schema v${this.schemaVersion()}, but this build expects v${CURRENT_SCHEMA_VERSION}`);
		}
	}

	private schemaVersion(): number {
		const row = this.db.query<{ version: number | null }, []>("SELECT MAX(version) AS version FROM schema_version").get();
		return row?.version ?? 0;
	}

	private hasColumn(table: "runs" | "agents" | "operations" | "runtime_attempts", column: string): boolean {
		return this.db
			.query<{ name: string }, []>(`PRAGMA table_info(${table})`)
			.all()
			.some((row) => row.name === column);
	}

	private ensureColumn(table: "runs" | "agents" | "operations" | "runtime_attempts", column: string, definition: string): void {
		if (!this.hasColumn(table, column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
	}

	/** v2 binds immutable policy state and model observability without replacing any v1 table. */
	private migrateToV2(): void {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.ensureColumn("runs", "policy_json", "TEXT NOT NULL DEFAULT '{}'");
			this.ensureColumn("runs", "policy_digest", "TEXT NOT NULL DEFAULT ''");
			this.ensureColumn("operations", "model_attempt", "INTEGER NOT NULL DEFAULT 0");
			this.ensureColumn("operations", "selected_model", "TEXT");
			this.ensureColumn("operations", "retry_reason", "TEXT");
			this.ensureColumn("operations", "fallback_reason", "TEXT");
			this.ensureColumn("agents", "policy_digest", "TEXT");
			this.ensureColumn("agents", "selected_model", "TEXT");
			this.ensureColumn("agents", "model_attempt", "INTEGER NOT NULL DEFAULT 0");

			const legacyPolicy = stableStringify(DEFAULT_AUTO_POLICY);
			for (const run of this.db.query<{ id: string; policy_json: string; policy_digest: string }, []>("SELECT id,policy_json,policy_digest FROM runs").all()) {
				if (run.policy_digest) continue;
				let policy = legacyPolicy;
				if (run.policy_json && run.policy_json !== "{}") {
					const parsed = JSON.parse(run.policy_json) as ResolvedPolicy;
					this.assertPolicy(parsed);
					policy = stableStringify(parsed);
				}
				this.db.query("UPDATE runs SET policy_json=?, policy_digest=? WHERE id=?").run(
					policy,
					policyDigest(JSON.parse(policy) as ResolvedPolicy),
					run.id,
				);
			}
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (2)");
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** v3 adds operational graphs and structured command persistence. */
	private migrateToV3(): void {
		const version = this.schemaVersion();
		if (version >= 3) return;
		if (!this.hasColumn("operations", "command_json")) this.db.exec("ALTER TABLE operations ADD COLUMN command_json TEXT");
		this.db.exec("PRAGMA foreign_keys = OFF");
		try {
			this.db.exec("BEGIN IMMEDIATE");
			this.db.exec(`
				CREATE TABLE runs_v3 (
					id TEXT PRIMARY KEY,
					story TEXT NOT NULL,
					graph_name TEXT NOT NULL CHECK(graph_name IN ('build','research','operations')),
					task TEXT NOT NULL,
					status TEXT NOT NULL CHECK(status IN ('active','terminal','blocked','awaiting_user','deferred','cancelled')),
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					policy_json TEXT NOT NULL DEFAULT '{}',
					policy_digest TEXT NOT NULL DEFAULT ''
				);
				INSERT INTO runs_v3 SELECT id, story, graph_name, task, status, created_at, updated_at, policy_json, policy_digest FROM runs;
				DROP TABLE runs;
				ALTER TABLE runs_v3 RENAME TO runs;
				INSERT OR REPLACE INTO schema_version(version) VALUES (3);
				COMMIT;
			`);
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// The failing statement may already have ended the transaction.
			}
			throw error;
		} finally {
			this.db.exec("PRAGMA foreign_keys = ON");
		}
		const foreignKeyFinding = this.db.query("PRAGMA foreign_key_check").get();
		if (foreignKeyFinding) throw new Error("v3 migration produced a foreign-key violation");
	}

	/** v4 adds nullable ACPX provenance while preserving legacy v1-v3 agents. */
	private migrateToV4(): void {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.ensureColumn("agents", "acp_agent", "TEXT");
			this.ensureColumn("agents", "acpx_record_id", "TEXT");
			this.ensureColumn("agents", "acpx_session_id", "TEXT");
			this.ensureColumn("agents", "acpx_state", "TEXT");
			this.ensureColumn("agents", "acpx_attempt_key", "TEXT");
			this.ensureColumn("agents", "agentfs_session_id", "TEXT");
			this.ensureColumn("agents", "agentfs_db_path", "TEXT");
			this.ensureColumn("agents", "herdr_pane_id", "TEXT");
			this.ensureColumn("agents", "acpx_cancel_script", "TEXT");
			const identityColumns = "acp_agent,acpx_record_id,acpx_session_id,acpx_state,acpx_attempt_key,agentfs_session_id,agentfs_db_path,acpx_cancel_script";
			const inconsistent = this.db.query<CountRow, []>(`SELECT COUNT(*) AS count FROM agents WHERE (${identityColumns.replaceAll(",", " IS NOT NULL OR ")} IS NOT NULL) AND NOT (${identityColumns.replaceAll(",", " IS NOT NULL AND ")} IS NOT NULL)`).get()?.count ?? 0;
			if (inconsistent) throw new Error("agents table contains inconsistent partial ACPX/AgentFS identity");
			this.db.exec(`
				CREATE TRIGGER IF NOT EXISTS agents_acpx_identity_insert
				BEFORE INSERT ON agents WHEN
					(NEW.acp_agent IS NOT NULL OR NEW.acpx_record_id IS NOT NULL OR NEW.acpx_session_id IS NOT NULL OR NEW.acpx_state IS NOT NULL OR NEW.acpx_attempt_key IS NOT NULL OR NEW.agentfs_session_id IS NOT NULL OR NEW.agentfs_db_path IS NOT NULL OR NEW.herdr_pane_id IS NOT NULL OR NEW.acpx_cancel_script IS NOT NULL)
					AND NOT (NEW.acp_agent IS NOT NULL AND NEW.acpx_record_id IS NOT NULL AND NEW.acpx_session_id IS NOT NULL AND NEW.acpx_state IS NOT NULL AND NEW.acpx_attempt_key IS NOT NULL AND NEW.agentfs_session_id IS NOT NULL AND NEW.agentfs_db_path IS NOT NULL AND NEW.herdr_pane_id IS NOT NULL AND NEW.acpx_cancel_script IS NOT NULL)
				BEGIN SELECT RAISE(ABORT, 'complete ACPX provenance required'); END;
				CREATE TRIGGER IF NOT EXISTS agents_acpx_identity_update
				BEFORE UPDATE OF acp_agent,acpx_record_id,acpx_session_id,acpx_state,acpx_attempt_key,agentfs_session_id,agentfs_db_path,herdr_pane_id,acpx_cancel_script ON agents WHEN
					(NEW.acp_agent IS NOT NULL OR NEW.acpx_record_id IS NOT NULL OR NEW.acpx_session_id IS NOT NULL OR NEW.acpx_state IS NOT NULL OR NEW.acpx_attempt_key IS NOT NULL OR NEW.agentfs_session_id IS NOT NULL OR NEW.agentfs_db_path IS NOT NULL OR NEW.herdr_pane_id IS NOT NULL OR NEW.acpx_cancel_script IS NOT NULL)
					AND NOT (NEW.acp_agent IS NOT NULL AND NEW.acpx_record_id IS NOT NULL AND NEW.acpx_session_id IS NOT NULL AND NEW.acpx_state IS NOT NULL AND NEW.acpx_attempt_key IS NOT NULL AND NEW.agentfs_session_id IS NOT NULL AND NEW.agentfs_db_path IS NOT NULL AND NEW.herdr_pane_id IS NOT NULL AND NEW.acpx_cancel_script IS NOT NULL)
				BEGIN SELECT RAISE(ABORT, 'complete ACPX provenance required'); END;
			`);
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (4)");
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** v5 makes presentation identity transport-aware without changing stored columns. */
	private migrateToV5(): void {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			// Retired pre-v5 labels named visible Herdr workers. A complete triple identifies a real Herdr worker and is
			// kept as one; a row with no Herdr and no ACPX identity columns becomes a Herdr row with an incomplete
			// triple, which projects a null presentation identity — readable history, never focusable or reusable.
			// Any other retired-labelled row carries a partial identity and still fails closed below.
			this.db.exec(`
				UPDATE agents SET transport='herdr'
				WHERE transport IN ('delegate','opaque-delegate')
					AND (
						(herdr_agent IS NOT NULL AND tab_id IS NOT NULL AND herdr_pane_id IS NOT NULL)
						OR (herdr_agent IS NULL AND tab_id IS NULL AND herdr_pane_id IS NULL
							AND acp_agent IS NULL AND acpx_record_id IS NULL AND acpx_session_id IS NULL
							AND acpx_state IS NULL AND acpx_attempt_key IS NULL AND agentfs_session_id IS NULL
							AND agentfs_db_path IS NULL AND acpx_cancel_script IS NULL)
					)
			`);
			const invalid = this.db.query<CountRow, []>(`
				SELECT COUNT(*) AS count FROM agents WHERE
					transport NOT IN ('headless','herdr')
					OR (transport='herdr' AND acp_agent IS NOT NULL AND (herdr_agent IS NULL OR tab_id IS NULL OR herdr_pane_id IS NULL))
					OR (transport='headless' AND (herdr_agent IS NOT NULL OR tab_id IS NOT NULL OR herdr_pane_id IS NOT NULL))
			`).get()?.count ?? 0;
			if (invalid) throw new Error("agents table contains invalid transport presentation identity");
			this.db.exec(`
				DROP TRIGGER IF EXISTS agents_acpx_identity_insert;
				DROP TRIGGER IF EXISTS agents_acpx_identity_update;
				CREATE TRIGGER agents_acpx_identity_insert
				BEFORE INSERT ON agents WHEN
					NEW.transport NOT IN ('headless','herdr')
					OR (NEW.transport='herdr' AND (NEW.herdr_agent IS NULL OR NEW.tab_id IS NULL OR NEW.herdr_pane_id IS NULL))
					OR (NEW.transport='headless' AND (NEW.herdr_agent IS NOT NULL OR NEW.tab_id IS NOT NULL OR NEW.herdr_pane_id IS NOT NULL))
					OR ((NEW.acp_agent IS NOT NULL OR NEW.acpx_record_id IS NOT NULL OR NEW.acpx_session_id IS NOT NULL OR NEW.acpx_state IS NOT NULL OR NEW.acpx_attempt_key IS NOT NULL OR NEW.agentfs_session_id IS NOT NULL OR NEW.agentfs_db_path IS NOT NULL OR NEW.acpx_cancel_script IS NOT NULL)
						AND NOT (NEW.acp_agent IS NOT NULL AND NEW.acpx_record_id IS NOT NULL AND NEW.acpx_session_id IS NOT NULL AND NEW.acpx_state IS NOT NULL AND NEW.acpx_attempt_key IS NOT NULL AND NEW.agentfs_session_id IS NOT NULL AND NEW.agentfs_db_path IS NOT NULL AND NEW.acpx_cancel_script IS NOT NULL))
				BEGIN SELECT RAISE(ABORT, 'valid transport and complete ACPX provenance required'); END;
				CREATE TRIGGER agents_acpx_identity_update
				BEFORE UPDATE OF transport,herdr_agent,tab_id,herdr_pane_id,acp_agent,acpx_record_id,acpx_session_id,acpx_state,acpx_attempt_key,agentfs_session_id,agentfs_db_path,acpx_cancel_script ON agents WHEN
					NEW.transport NOT IN ('headless','herdr')
					OR (NEW.transport='herdr' AND (NEW.herdr_agent IS NULL OR NEW.tab_id IS NULL OR NEW.herdr_pane_id IS NULL))
					OR (NEW.transport='headless' AND (NEW.herdr_agent IS NOT NULL OR NEW.tab_id IS NOT NULL OR NEW.herdr_pane_id IS NOT NULL))
					OR ((NEW.acp_agent IS NOT NULL OR NEW.acpx_record_id IS NOT NULL OR NEW.acpx_session_id IS NOT NULL OR NEW.acpx_state IS NOT NULL OR NEW.acpx_attempt_key IS NOT NULL OR NEW.agentfs_session_id IS NOT NULL OR NEW.agentfs_db_path IS NOT NULL OR NEW.acpx_cancel_script IS NOT NULL)
						AND NOT (NEW.acp_agent IS NOT NULL AND NEW.acpx_record_id IS NOT NULL AND NEW.acpx_session_id IS NOT NULL AND NEW.acpx_state IS NOT NULL AND NEW.acpx_attempt_key IS NOT NULL AND NEW.agentfs_session_id IS NOT NULL AND NEW.agentfs_db_path IS NOT NULL AND NEW.acpx_cancel_script IS NOT NULL))
				BEGIN SELECT RAISE(ABORT, 'valid transport and complete ACPX provenance required'); END;
			`);
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (5)");
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		const foreignKeyFinding = this.db.query("PRAGMA foreign_key_check").get();
		if (foreignKeyFinding) throw new Error("v5 migration produced a foreign-key violation");
	}

	private migrateToV6(): void {
		this.transaction(() => {
			// The contract column existed from v6 to v9; v10 removes it, so it is only materialized on older databases.
			if (this.schemaVersion() < 10) this.ensureColumn("runs", "result_contract", "TEXT NOT NULL DEFAULT 'runtime-v1' CHECK(result_contract IN ('legacy-v1','runtime-v1'))");
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS runtime_attempts (
					attempt_key TEXT PRIMARY KEY,
					run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
					operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE CASCADE,
					identity_json TEXT NOT NULL CHECK(json_valid(identity_json)),
					outcome_json TEXT CHECK(outcome_json IS NULL OR json_valid(outcome_json)),
					candidate_json TEXT CHECK(candidate_json IS NULL OR json_valid(candidate_json)),
					candidate_id TEXT UNIQUE,
					started_at TEXT NOT NULL,
					finished_at TEXT,
					CHECK((outcome_json IS NULL AND finished_at IS NULL) OR (outcome_json IS NOT NULL AND finished_at IS NOT NULL)),
					CHECK((candidate_json IS NULL AND candidate_id IS NULL) OR (candidate_json IS NOT NULL AND candidate_id IS NOT NULL AND outcome_json IS NOT NULL))
				);
				CREATE TRIGGER IF NOT EXISTS runtime_attempts_identity_immutable
				BEFORE UPDATE OF attempt_key,run_id,operation_id,identity_json,started_at ON runtime_attempts
				BEGIN SELECT RAISE(ABORT, 'runtime attempt identity is immutable'); END;
				CREATE TRIGGER IF NOT EXISTS runtime_attempts_settlement_immutable
				BEFORE UPDATE OF outcome_json,candidate_json,candidate_id,finished_at ON runtime_attempts WHEN OLD.outcome_json IS NOT NULL
				BEGIN SELECT RAISE(ABORT, 'runtime settlement is immutable'); END;
				INSERT OR REPLACE INTO schema_version(version) VALUES (6);
			`);
			if (this.schemaVersion() < 10) this.db.exec(`
				CREATE TRIGGER IF NOT EXISTS runtime_attempts_identity_insert
				BEFORE INSERT ON runtime_attempts WHEN NOT EXISTS (
					SELECT 1 FROM operations JOIN runs ON runs.id=operations.run_id
					WHERE operations.id=NEW.operation_id AND runs.id=NEW.run_id AND runs.result_contract='runtime-v1'
				)
				BEGIN SELECT RAISE(ABORT, 'runtime attempt requires matching operation and contract'); END;
			`);
		});
	}

	/** v7 records explicit candidate decisions, observed settlement identity and per-adapter enablement evidence. */
	private migrateToV7(): void {
		this.transaction(() => {
			this.ensureColumn("runtime_attempts", "observation_json", "TEXT CHECK(observation_json IS NULL OR json_valid(observation_json))");
			this.ensureColumn("runtime_attempts", "agent_id", "TEXT REFERENCES agents(id)");
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS runtime_decisions (
					attempt_key TEXT PRIMARY KEY REFERENCES runtime_attempts(attempt_key) ON DELETE CASCADE,
					candidate_id TEXT NOT NULL,
					decision TEXT NOT NULL CHECK(decision IN ('accepted','rejected')),
					verdict TEXT,
					reason TEXT NOT NULL CHECK(length(trim(reason)) > 0),
					integration_id TEXT,
					payload_json TEXT CHECK(payload_json IS NULL OR json_valid(payload_json)),
					decided_at TEXT NOT NULL
				);
				CREATE TRIGGER IF NOT EXISTS runtime_decisions_immutable
				BEFORE UPDATE ON runtime_decisions
				BEGIN SELECT RAISE(ABORT, 'runtime decision is immutable'); END;
				CREATE TRIGGER IF NOT EXISTS runtime_decisions_candidate
				BEFORE INSERT ON runtime_decisions WHEN NOT EXISTS (
					SELECT 1 FROM runtime_attempts WHERE attempt_key=NEW.attempt_key AND candidate_id=NEW.candidate_id
				)
				BEGIN SELECT RAISE(ABORT, 'runtime decision requires the settled candidate'); END;
				CREATE TABLE IF NOT EXISTS runtime_adapters (
					agent TEXT PRIMARY KEY CHECK(agent IN ('pi','codex','claude')),
					evidence TEXT NOT NULL CHECK(length(trim(evidence)) > 0),
					enabled_at TEXT NOT NULL
				);
				INSERT OR REPLACE INTO schema_version(version) VALUES (7);
			`);
		});
	}

	/**
	 * v8 allows fenced attempt replacement: one active attempt per operation (partial unique index) while
	 * superseded attempts stay as immutable rows with their retained candidates and decisions. SQLite cannot
	 * drop the v6 UNIQUE constraint in place, so the table is rebuilt with foreign keys off and checked after.
	 */
	private migrateToV8(): void {
		if (this.schemaVersion() >= 8) return;
		this.db.exec("PRAGMA foreign_keys = OFF");
		try {
			this.db.exec("BEGIN IMMEDIATE");
			// Re-checked under the write lock: a second opener that saw v7 before the lock must not rebuild again.
			if (this.schemaVersion() >= 8) { this.db.exec("ROLLBACK"); return; }
			this.db.exec(`
				DROP TRIGGER IF EXISTS runtime_decisions_candidate;
				CREATE TABLE runtime_attempts_v8 (
					attempt_key TEXT PRIMARY KEY,
					run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
					operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
					identity_json TEXT NOT NULL CHECK(json_valid(identity_json)),
					outcome_json TEXT CHECK(outcome_json IS NULL OR json_valid(outcome_json)),
					candidate_json TEXT CHECK(candidate_json IS NULL OR json_valid(candidate_json)),
					candidate_id TEXT UNIQUE,
					started_at TEXT NOT NULL,
					finished_at TEXT,
					observation_json TEXT CHECK(observation_json IS NULL OR json_valid(observation_json)),
					agent_id TEXT REFERENCES agents(id),
					superseded_at TEXT,
					CHECK((outcome_json IS NULL AND finished_at IS NULL) OR (outcome_json IS NOT NULL AND finished_at IS NOT NULL)),
					CHECK((candidate_json IS NULL AND candidate_id IS NULL) OR (candidate_json IS NOT NULL AND candidate_id IS NOT NULL AND outcome_json IS NOT NULL)),
					CHECK(superseded_at IS NULL OR outcome_json IS NOT NULL)
				);
				INSERT INTO runtime_attempts_v8 (attempt_key,run_id,operation_id,identity_json,outcome_json,candidate_json,candidate_id,started_at,finished_at,observation_json,agent_id,superseded_at)
					SELECT attempt_key,run_id,operation_id,identity_json,outcome_json,candidate_json,candidate_id,started_at,finished_at,observation_json,agent_id,NULL FROM runtime_attempts;
				DROP TABLE runtime_attempts;
				ALTER TABLE runtime_attempts_v8 RENAME TO runtime_attempts;
				CREATE UNIQUE INDEX runtime_attempts_active ON runtime_attempts(operation_id) WHERE superseded_at IS NULL;
				CREATE TRIGGER runtime_attempts_identity_insert
				BEFORE INSERT ON runtime_attempts WHEN NOT EXISTS (
					SELECT 1 FROM operations JOIN runs ON runs.id=operations.run_id
					WHERE operations.id=NEW.operation_id AND runs.id=NEW.run_id AND runs.result_contract='runtime-v1'
				)
				BEGIN SELECT RAISE(ABORT, 'runtime attempt requires matching operation and contract'); END;
				CREATE TRIGGER runtime_attempts_identity_immutable
				BEFORE UPDATE OF attempt_key,run_id,operation_id,identity_json,started_at ON runtime_attempts
				BEGIN SELECT RAISE(ABORT, 'runtime attempt identity is immutable'); END;
				CREATE TRIGGER runtime_attempts_settlement_immutable
				BEFORE UPDATE OF outcome_json,candidate_json,candidate_id,observation_json,finished_at ON runtime_attempts WHEN OLD.outcome_json IS NOT NULL
				BEGIN SELECT RAISE(ABORT, 'runtime settlement is immutable'); END;
				CREATE TRIGGER runtime_attempts_superseded_immutable
				BEFORE UPDATE ON runtime_attempts WHEN OLD.superseded_at IS NOT NULL
				BEGIN SELECT RAISE(ABORT, 'a superseded runtime attempt is immutable'); END;
				CREATE TRIGGER runtime_decisions_candidate
				BEFORE INSERT ON runtime_decisions WHEN NOT EXISTS (
					SELECT 1 FROM runtime_attempts WHERE attempt_key=NEW.attempt_key AND candidate_id=NEW.candidate_id AND superseded_at IS NULL
				)
				BEGIN SELECT RAISE(ABORT, 'runtime decision requires the active settled candidate'); END;
				INSERT OR REPLACE INTO schema_version(version) VALUES (8);
			`);
			// Validated before the rebuild is committed, so an interrupted or violating migration leaves v7 intact.
			if (this.db.query("PRAGMA foreign_key_check").get()) throw new Error("v8 migration produced a foreign-key violation");
			this.db.exec("COMMIT");
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// The failing statement may already have ended the transaction.
			}
			throw error;
		} finally {
			this.db.exec("PRAGMA foreign_keys = ON");
		}
	}

	/** v9: the operations graph runs on runtime-v1 (operational candidates), so the graph trigger from v6 goes. */
	private migrateToV9(): void {
		if (this.schemaVersion() >= 9) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 9) return;
			this.db.exec(`
				DROP TRIGGER IF EXISTS runs_result_contract_graph;
				INSERT OR REPLACE INTO schema_version(version) VALUES (9);
			`);
		});
	}

	/**
	 * v10 removes the two columns the report contract left behind: `runs.result_contract` (with its immutability
	 * trigger) and `operations.report_path`. SQLite cannot drop a column that a CHECK or trigger names, so both tables
	 * are rebuilt with foreign keys off and checked before commit, the way v8 rebuilt runtime_attempts. A database
	 * that still holds a legacy run cannot be migrated and says so; none exists.
	 */
	private migrateToV10(): void {
		if (this.schemaVersion() >= 10) return;
		this.db.exec("PRAGMA foreign_keys = OFF");
		try {
			this.db.exec("BEGIN IMMEDIATE");
			if (this.schemaVersion() >= 10) { this.db.exec("ROLLBACK"); return; }
			const legacy = this.hasColumn("runs", "result_contract") ? this.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM runs WHERE result_contract='legacy-v1'").get() : undefined;
			if (legacy?.count) throw new Error(`v10 migration refused: ${legacy.count} legacy-v1 run(s) remain; the report contract was removed on 2026-09-12 and such runs cannot be carried forward`);
			this.db.exec(`
				DROP TRIGGER IF EXISTS runtime_attempts_identity_insert;
				CREATE TABLE runs_v10 (
					id TEXT PRIMARY KEY,
					story TEXT NOT NULL,
					graph_name TEXT NOT NULL CHECK(graph_name IN ('build','research','operations')),
					task TEXT NOT NULL,
					status TEXT NOT NULL CHECK(status IN ('active','terminal','blocked','awaiting_user','deferred','cancelled')),
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL,
					policy_json TEXT NOT NULL DEFAULT '{}',
					policy_digest TEXT NOT NULL DEFAULT ''
				);
				INSERT INTO runs_v10 (id,story,graph_name,task,status,created_at,updated_at,policy_json,policy_digest)
					SELECT id,story,graph_name,task,status,created_at,updated_at,policy_json,policy_digest FROM runs;
				DROP TABLE runs;
				ALTER TABLE runs_v10 RENAME TO runs;
				CREATE TABLE operations_v10 (
					id TEXT PRIMARY KEY,
					run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
					node TEXT NOT NULL,
					slice_id TEXT,
					agent_id TEXT REFERENCES agents(id),
					status TEXT NOT NULL CHECK(status IN ('pending','running','completed','failed','blocked','cancelled')),
					read_only INTEGER NOT NULL CHECK(read_only IN (0,1)),
					owned_paths_json TEXT NOT NULL DEFAULT '[]',
					round INTEGER NOT NULL,
					fix_iteration INTEGER NOT NULL,
					transient_attempts INTEGER NOT NULL DEFAULT 0,
					command_json TEXT,
					task TEXT NOT NULL,
					verdict TEXT,
					classifier_reason TEXT,
					last_error TEXT,
					retry_not_before TEXT,
					created_at TEXT NOT NULL,
					started_at TEXT,
					finished_at TEXT,
					model_attempt INTEGER NOT NULL DEFAULT 0,
					selected_model TEXT,
					retry_reason TEXT,
					fallback_reason TEXT
				);
				INSERT INTO operations_v10 (id,run_id,node,slice_id,agent_id,status,read_only,owned_paths_json,round,fix_iteration,transient_attempts,command_json,task,verdict,classifier_reason,last_error,retry_not_before,created_at,started_at,finished_at,model_attempt,selected_model,retry_reason,fallback_reason)
					SELECT id,run_id,node,slice_id,agent_id,status,read_only,owned_paths_json,round,fix_iteration,transient_attempts,command_json,task,verdict,classifier_reason,last_error,retry_not_before,created_at,started_at,finished_at,model_attempt,selected_model,retry_reason,fallback_reason FROM operations;
				DROP TABLE operations;
				ALTER TABLE operations_v10 RENAME TO operations;
				CREATE INDEX IF NOT EXISTS idx_operations_current ON operations(run_id, node, round, fix_iteration, status);
				CREATE TRIGGER runtime_attempts_identity_insert
				BEFORE INSERT ON runtime_attempts WHEN NOT EXISTS (
					SELECT 1 FROM operations JOIN runs ON runs.id=operations.run_id
					WHERE operations.id=NEW.operation_id AND runs.id=NEW.run_id
				)
				BEGIN SELECT RAISE(ABORT, 'runtime attempt requires a matching operation'); END;
				INSERT OR REPLACE INTO schema_version(version) VALUES (10);
			`);
			if (this.db.query("PRAGMA foreign_key_check").get()) throw new Error("v10 migration produced a foreign-key violation");
			this.db.exec("COMMIT");
		} catch (error) {
			try { this.db.exec("ROLLBACK"); } catch { /* the failing statement may already have ended the transaction */ }
			throw error;
		} finally {
			this.db.exec("PRAGMA foreign_keys = ON");
		}
	}

	/** v11 drops the adapter enablement table: every proven adapter is dispatchable, and provenance lives in the PRD and READMEs. */
	private migrateToV11(): void {
		if (this.schemaVersion() >= 11) return;
		this.db.exec("BEGIN IMMEDIATE");
		try {
			if (this.schemaVersion() >= 11) { this.db.exec("ROLLBACK"); return; }
			this.db.exec("DROP TABLE IF EXISTS runtime_adapters; INSERT OR REPLACE INTO schema_version(version) VALUES (11)");
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/**
	 * v12 makes the store the single source of truth for a story's execution record.
	 *
	 * The ledger tables carry no foreign key to `runs` on purpose. `prune` deletes runs and cascades,
	 * so a reference would either take the story's record with the run or block the prune. `run_id` is
	 * kept as a value instead: that is what lets a story outlive the run that produced it. Claims
	 * cascade from their entry, because they are part of it rather than a record of their own.
	 */
	/** v13 records a home run's working directory; NULL keeps every earlier run a repository run. */
	private migrateToV13(): void {
		if (this.schemaVersion() >= 13) return;
		this.db.exec("BEGIN IMMEDIATE");
		try {
			if (this.schemaVersion() >= 13) { this.db.exec("ROLLBACK"); return; }
			this.ensureColumn("runs", "workspace_root", "TEXT");
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (13)");
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** v14 freezes run inputs and the initialization workspace; legacy runs retain their cwd fallback. */
	private migrateToV14(): void {
		if (this.schemaVersion() >= 14) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 14) return;
			this.ensureColumn("runs", "inputs_json", "TEXT NOT NULL DEFAULT '[]'");
			this.ensureColumn("runs", "dispatch_workspace_root", "TEXT");
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (14)");
		});
	}

	/** v15 appends a corrected decision beside the original; the original row is never rewritten. */
	private migrateToV15(): void {
		if (this.schemaVersion() >= 15) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 15) return;
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS runtime_decision_corrections (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
					operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
					attempt_key TEXT NOT NULL,
					candidate_id TEXT NOT NULL,
					original_decision TEXT NOT NULL CHECK(original_decision IN ('accepted','rejected')),
					verdict TEXT NOT NULL,
					reason TEXT NOT NULL,
					created_at TEXT NOT NULL
				);
				CREATE UNIQUE INDEX IF NOT EXISTS runtime_decision_corrections_attempt ON runtime_decision_corrections(attempt_key);
				CREATE TRIGGER IF NOT EXISTS runtime_decision_corrections_immutable
				BEFORE UPDATE ON runtime_decision_corrections
				BEGIN SELECT RAISE(ABORT, 'runtime_decision_corrections are immutable'); END;
				CREATE TRIGGER IF NOT EXISTS runtime_decision_corrections_delete
				BEFORE DELETE ON runtime_decision_corrections
				BEGIN SELECT RAISE(ABORT, 'runtime_decision_corrections are immutable'); END;
			`);
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (15)");
		});
	}

	/**
	 * v16 records who collects a run's results. The supervisor session that initialized a run owns its
	 * unsettled attempts, so another session attached to the same database never collects them, and the
	 * three collection columns make capture, retry budget and delivered notification separately readable.
	 * Every earlier row keeps null/zero, which reads as "never observed by the automatic collector".
	 */
	private migrateToV16(): void {
		if (this.schemaVersion() >= 16) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 16) return;
			this.ensureColumn("runs", "supervisor_session_id", "TEXT");
			this.ensureColumn("runtime_attempts", "collection_first_seen_at", "TEXT");
			this.ensureColumn("runtime_attempts", "collection_attempts", "INTEGER NOT NULL DEFAULT 0");
			this.ensureColumn("runtime_attempts", "collection_notified_at", "TEXT");
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (16)");
		});
	}

	/**
	 * v17 records each worker's run directory on its row. Until now the directory was derived by walking up
	 * from the worker's cancel script, and on 2026-12-04 that derivation named `/Users`. Existing rows keep
	 * a null record and are read through the checked fallback (lib/run-directory.ts: runDirectoryOfAgent).
	 */
	private migrateToV17(): void {
		if (this.schemaVersion() >= 17) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 17) return;
			this.ensureColumn("agents", "run_directory", "TEXT");
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (17)");
		});
	}

	/**
	 * v18 records a collection that gave up separately from the worker's outcome. Until now the automatic
	 * collector settled such an attempt `failed`, which made a result still on disk unreachable: a settled
	 * attempt is never captured again. Existing rows keep null, which reads as "collection never gave up".
	 */
	/**
	 * v19 queues supervisor briefs per operation and records the brief sequence each attempt's task
	 * carried. Additive: existing attempts read zero, meaning their task carried no briefs.
	 */
	private migrateToV20(): void {
		if (this.schemaVersion() >= 20) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 20) return;
			// The branch tip a dispatched attempt examines; write-once until settlement, then immutable with it.
			this.ensureColumn("runtime_attempts", "examined_revision", "TEXT");
			this.db.exec(`
				DROP TRIGGER IF EXISTS runtime_attempts_settlement_immutable;
				CREATE TRIGGER runtime_attempts_settlement_immutable
				BEFORE UPDATE OF outcome_json,candidate_json,candidate_id,finished_at,examined_revision ON runtime_attempts WHEN OLD.outcome_json IS NOT NULL
				BEGIN SELECT RAISE(ABORT, 'runtime settlement is immutable'); END;
				INSERT OR REPLACE INTO schema_version(version) VALUES (20);`);
		});
	}

	/**
	 * v22 binds an accepted branch candidate to the private commit that proves it. Additive: a
	 * historical acceptance has no row, so it authorizes nothing until integration proves it again.
	 */
	private migrateToV22(): void {
		if (this.schemaVersion() >= 22) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 22) return;
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS branch_acceptances (
					integration_id TEXT PRIMARY KEY,
					run_id TEXT NOT NULL,
					candidate_id TEXT NOT NULL,
					attempt_key TEXT NOT NULL,
					commit_oid TEXT NOT NULL,
					manifest_sha256 TEXT NOT NULL,
					created_at TEXT NOT NULL
				);
				CREATE INDEX IF NOT EXISTS branch_acceptances_run ON branch_acceptances(run_id);
				INSERT OR REPLACE INTO schema_version(version) VALUES (22);`);
		});
	}

	/**
	 * v23 persists a branch rollback intent across the Git/SQLite boundary: the identified ref
	 * transition survives an interruption between undoing the placement and moving the ref, so a
	 * reopen finishes exactly that transition instead of guessing (US-009). Additive; no row is rewritten.
	 */
	/**
	 * v24 binds a branch publication to the ref, tip and branch it actually fast-forwarded, so an
	 * applied status survives the operator moving on and prune can tell proven work from uncertain
	 * work (US-012). Additive: a historical run claims no proof and keeps its existing behavior.
	 */
	private migrateToV24(): void {
		if (this.schemaVersion() >= 24) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 24) return;
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS branch_publications (
					run_id TEXT PRIMARY KEY,
					source_ref TEXT NOT NULL,
					tip TEXT NOT NULL,
					branch TEXT NOT NULL,
					total INTEGER NOT NULL,
					published_at TEXT NOT NULL
				);
				INSERT OR REPLACE INTO schema_version(version) VALUES (24);`);
		});
	}

	private migrateToV25(): void {
		if (this.schemaVersion() >= 25) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 25) return;
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS parked_advice (
					attempt_key TEXT PRIMARY KEY NOT NULL REFERENCES runtime_attempts(attempt_key) ON DELETE CASCADE,
					state TEXT NOT NULL CHECK(state IN ('pending','claimed','started','answered','unavailable')),
					claim_id TEXT, holder_pid INTEGER, started_at TEXT, answered_at TEXT,
					reason_code TEXT CHECK(reason_code IN ('interrupted','mixed','provider','tools','empty','dropped')),
					updated_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS parked_capture_notices (
					attempt_key TEXT PRIMARY KEY NOT NULL REFERENCES runtime_attempts(attempt_key) ON DELETE CASCADE
				);
				INSERT OR REPLACE INTO schema_version(version) VALUES (25);`);
		});
	}

	/** The recorded publication identity, or null when this run never published (or predates v24). */
	private publicationProof(runId: string): PublishedBranchProof | null {
		if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='branch_publications'").get()) return null;
		const row = this.db.query<{ source_ref: string; tip: string; branch: string }, [string]>("SELECT source_ref,tip,branch FROM branch_publications WHERE run_id=?").get(runId);
		return row ? { sourceRef: row.source_ref, tip: row.tip, branch: row.branch } : null;
	}

	private recordPublicationProof(runId: string, tree: BuildTree, tip: string, total: number): void {
		if (tree.branch === undefined || tree.sourceRef === undefined) return;
		this.db.query("INSERT OR REPLACE INTO branch_publications(run_id,source_ref,tip,branch,total,published_at) VALUES (?,?,?,?,?,?)")
			.run(runId, tree.sourceRef, tip, tree.branch, total, this.iso());
	}

	/** Effective accepted, applied, change-bearing candidates of this run: the authority to publish. */
	private acceptedCandidateTotal(runId: string): number {
		return this.db.query<{ total: number }, [string]>(`SELECT count(*) AS total FROM runtime_attempts a
			JOIN runtime_decisions d ON d.attempt_key=a.attempt_key
			JOIN runtime_integrations i ON i.id=d.integration_id AND i.state='applied'
			WHERE a.run_id=? AND d.decision='accepted' AND a.superseded_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM runtime_decision_corrections c WHERE c.attempt_key=a.attempt_key)`).get(runId)!.total;
	}

	private migrateToV23(): void {
		if (this.schemaVersion() >= 23) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 23) return;
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS branch_rollbacks (
					integration_id TEXT PRIMARY KEY,
					run_id TEXT NOT NULL,
					candidate_id TEXT NOT NULL,
					attempt_key TEXT NOT NULL,
					commit_oid TEXT NOT NULL,
					parent_oid TEXT NOT NULL,
					manifest_reference TEXT NOT NULL,
					state TEXT NOT NULL CHECK(state IN ('intent','done')),
					error TEXT,
					created_at TEXT NOT NULL
				);
				CREATE INDEX IF NOT EXISTS branch_rollbacks_run ON branch_rollbacks(run_id);
				INSERT OR REPLACE INTO schema_version(version) VALUES (23);`);
		});
	}

	/**
	 * v21 freezes the stored observation with the rest of the settlement. v20's trigger omitted
	 * observation_json, so a settled attempt's observation could still be rewritten; installations
	 * that already ran v20 are repaired here rather than by editing a migration that will not rerun.
	 */
	private migrateToV21(): void {
		if (this.schemaVersion() >= 21) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 21) return;
			this.db.exec(`
				DROP TRIGGER IF EXISTS runtime_attempts_settlement_immutable;
				CREATE TRIGGER runtime_attempts_settlement_immutable
				BEFORE UPDATE OF outcome_json,candidate_json,candidate_id,observation_json,finished_at,examined_revision ON runtime_attempts WHEN OLD.outcome_json IS NOT NULL
				BEGIN SELECT RAISE(ABORT, 'runtime settlement is immutable'); END;
				INSERT OR REPLACE INTO schema_version(version) VALUES (21);`);
		});
	}

	private migrateToV19(): void {
		if (this.schemaVersion() >= 19) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 19) return;
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS operation_briefs (
					run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
					operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
					seq INTEGER NOT NULL,
					text TEXT NOT NULL,
					sha256 TEXT NOT NULL,
					created_at TEXT NOT NULL,
					PRIMARY KEY (operation_id, seq)
				);
				CREATE INDEX IF NOT EXISTS operation_briefs_run ON operation_briefs(run_id);
			`);
			this.ensureColumn("runtime_attempts", "briefs_through_seq", "INTEGER NOT NULL DEFAULT 0");
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (19)");
		});
	}

	private migrateToV18(): void {
		if (this.schemaVersion() >= 18) return;
		this.transaction(() => {
			if (this.schemaVersion() >= 18) return;
			this.ensureColumn("runtime_attempts", "collection_failed_at", "TEXT");
			this.ensureColumn("runtime_attempts", "collection_failure", "TEXT");
			this.db.exec("INSERT OR REPLACE INTO schema_version(version) VALUES (18)");
		});
	}

	private migrateToV12(): void {
		if (this.schemaVersion() >= 12) return;
		this.db.exec("BEGIN IMMEDIATE");
		try {
			if (this.schemaVersion() >= 12) { this.db.exec("ROLLBACK"); return; }
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS ledger_entries (
					id TEXT PRIMARY KEY,
					story TEXT NOT NULL,
					sequence INTEGER NOT NULL CHECK(sequence > 0),
					topic TEXT NOT NULL,
					run_id TEXT NOT NULL,
					tier TEXT NOT NULL,
					model TEXT NOT NULL,
					outcome TEXT NOT NULL CHECK(outcome IN ('accepted','blocked','failed')),
					dispatched_at TEXT NOT NULL,
					task TEXT NOT NULL
				);
				CREATE UNIQUE INDEX IF NOT EXISTS ledger_entries_sequence ON ledger_entries(story, sequence);
				CREATE TABLE IF NOT EXISTS ledger_claims (
					entry_id TEXT NOT NULL REFERENCES ledger_entries(id) ON DELETE CASCADE,
					position INTEGER NOT NULL,
					claim TEXT NOT NULL,
					evidence TEXT NOT NULL,
					status TEXT NOT NULL CHECK(status IN ('verified','unverified','unverified-recall')),
					PRIMARY KEY (entry_id, position)
				);
				CREATE TABLE IF NOT EXISTS ledger_aggregates (
					entry_id TEXT NOT NULL REFERENCES ledger_entries(id) ON DELETE CASCADE,
					position INTEGER NOT NULL,
					name TEXT NOT NULL,
					numerator REAL NOT NULL,
					denominator REAL NOT NULL,
					percentage REAL NOT NULL,
					PRIMARY KEY (entry_id, position)
				);
				INSERT OR REPLACE INTO schema_version(version) VALUES (12);
			`);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private iso(): string {
		return this.now().toISOString();
	}

	private transaction<T>(work: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = work();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private event(input: {
		runId: string;
		type: string;
		node?: NodeName;
		operationId?: string;
		agentId?: string;
		fromAgent?: string;
		toAgent?: string;
		replyTo?: string;
		fromNode?: NodeName;
		toNode?: NodeName;
		verdict?: string;
		payload?: Record<string, unknown>;
	}): void {
		this.db
			.query(`INSERT INTO events(ts,run_id,operation_id,agent_id,type,node,from_agent,to_agent,reply_to,from_node,to_node,verdict,payload_json)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
			.run(
				this.iso(),
				input.runId,
				input.operationId ?? null,
				input.agentId ?? null,
				input.type,
				input.node ?? null,
				input.fromAgent ?? null,
				input.toAgent ?? null,
				input.replyTo ?? null,
				input.fromNode ?? null,
				input.toNode ?? null,
				input.verdict ?? null,
				JSON.stringify(input.payload ?? {}),
			);
	}

	private insertOperation(
		runId: string,
		node: NodeName,
		task: string,
		round: number,
		fixIteration: number,
		sliceId?: string,
		ownedPaths: string[] = [],
		command?: OperationalCommand,
	): string {
		const id = `op_${randomUUID()}`;
		this.db
			.query(`INSERT INTO operations(id,run_id,node,slice_id,status,read_only,owned_paths_json,round,fix_iteration,command_json,task,created_at)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
			.run(
				id,
				runId,
				node,
				sliceId ?? null,
				"pending",
				nodeIsReadOnly(node) ? 1 : 0,
				JSON.stringify(ownedPaths),
				round,
				fixIteration,
				command ? JSON.stringify(command) : null,
				task,
				this.iso(),
			);
		this.event({
			runId,
			type: "operation_pending",
			node,
			operationId: id,
			toAgent: roleForNode(node),
			replyTo: node,
			payload: { task, sliceId: sliceId ?? null, ownedPaths, readOnly: nodeIsReadOnly(node) },
		});
		return id;
	}

	/** Validates initialization before the caller captures or retains any declared inputs. */
	validateRunInitialization(story: string, graph: GraphKind, task: string, policy: ResolvedPolicy, operationalCommands: OperationalCommandSpec[] | undefined, options: RunInitializationOptions): { root: string | null; dispatchRoot: string | null; commands: OperationalCommandSpec[] | undefined; supervisorSessionId: string | null } {
		if (!story.trim() || !task.trim()) throw new Error("story and task are required");
		const root = options.workspaceRoot === undefined ? null : homeWorkspaceRoot(options.workspaceRoot, graph);
		this.assertPolicy(policy);
		graphDefinition(graph);
		normalizeReadPolicyOption(options);
		const commands = graph === "operations" ? validateOperationalCommands(operationalCommands) : undefined;
		if (graph !== "operations" && operationalCommands?.length) throw new Error("structured commands require the operations graph");
		if (options.dispatchWorkspaceRoot !== undefined && !isAbsolute(options.dispatchWorkspaceRoot)) throw new Error("dispatch workspace must be an absolute directory");
		const dispatchRoot = options.dispatchWorkspaceRoot === undefined ? null : realpathSync(options.dispatchWorkspaceRoot);
		if (dispatchRoot && !statSync(dispatchRoot).isDirectory()) throw new Error(`dispatch workspace must be an existing directory: ${dispatchRoot}`);
		validateReadableScope(parseRunInputs(options.inputs ?? []), graph, options);
		const supervisorSessionId = options.supervisorSessionId ?? null;
		if (supervisorSessionId !== null && !supervisorSessionId.trim()) throw new Error("supervisor session id is empty");
		return { root, dispatchRoot, commands, supervisorSessionId };
	}

	/** Initializes a run and freezes the selected graph definition plus its immutable policy snapshot. */
	readBudgetForRun(runId: string): number | null {
		const row = this.db.query<{ definition_json: string; sha256: string }, [string]>('SELECT definition_json, sha256 FROM graphs WHERE run_id=?').get(runId);
		if (!row || createHash('sha256').update(row.definition_json).digest('hex') !== row.sha256) throw new Error('[read_budget] restore original graph definition');
		const definition: { review?: unknown; readPolicy?: { version: 1; repositoryBytes: number } } = JSON.parse(row.definition_json);
		if (definition.review || !definition.readPolicy) return null;
		return definition.readPolicy.repositoryBytes;
	}

	/** Frozen diagnostics policy for this run; null when opted out or an unmarked legacy run. */
	diagnosticsPolicy(runId: string): FrozenDiagnosticsPolicy | null {
		const row = this.db.query<{ definition_json: string; sha256: string }, [string]>('SELECT definition_json, sha256 FROM graphs WHERE run_id=?').get(runId);
		if (!row || createHash('sha256').update(row.definition_json).digest('hex') !== row.sha256) throw new Error('[diagnostics_invalid] restore original graph definition');
		const definition: { diagnostics?: FrozenDiagnosticsPolicy } = JSON.parse(row.definition_json);
		return definition.diagnostics ? structuredClone(definition.diagnostics) : null;
	}

	review(runId: string): Review | undefined {
		const row = this.db.query<{ definition_json: string; sha256: string }, [string]>("SELECT definition_json,sha256 FROM graphs WHERE run_id=?").get(runId);
		if (!row) throw new Error("missing graph identity");
		const definition: { initialNode: string; review?: Review } = JSON.parse(row.definition_json);
		if (definition.initialNode !== "review" && !definition.review) return undefined;
		if (!definition.review?.revision || graphHash(definition) !== row.sha256) throw new Error("missing or conflicting review identity");
		return definition.review;
	}

	reviewPolicy(runId: string) {
		const row = this.db.query<{ definition_json: string; sha256: string }, [string]>('SELECT definition_json,sha256 FROM graphs WHERE run_id=?').get(runId);
		if (!row || createHash('sha256').update(row.definition_json).digest('hex') !== row.sha256) throw new Error('[review_policy] restore original graph definition');
		const graph: { reviewPolicy?: ReviewPolicy } = JSON.parse(row.definition_json);
		const event = this.db.query<{payload_json:string}, [string]>("SELECT payload_json FROM events WHERE run_id=? AND type='run_initialized' ORDER BY id LIMIT 1").get(runId);
		return frozenReview(graph.reviewPolicy, event && JSON.parse(event.payload_json).reviewPolicy);
	}

	reviewerContext(runId: string, operationId: string, attemptKey: string) {
		const policy = this.reviewPolicy(runId);
		if (!policy) return undefined;
		const revision = this.review(runId)?.revision ?? this.gateStatus(runId)?.tip ?? runtimeDigest({
			baseline: this.buildTree(runId)?.revision ?? null,
			implementations: this.db.query<{candidate_id:string}, [string]>(`SELECT a.candidate_id FROM runtime_attempts a
				JOIN operations o ON o.id=a.operation_id JOIN runtime_decisions d ON d.attempt_key=a.attempt_key
				WHERE a.run_id=? AND o.node='implement' AND d.decision='accepted' ORDER BY a.rowid`).all(runId),
		});
		return reviewContext(policy, runId, operationId, attemptKey, revision);
	}

	/** Accepted planner slices normalized to task and ownedPaths, never planner or global criteria fields. */
	reviewSliceAssignments(runId: string): SliceSpec[] {
		const row = this.db.query<{ payload_json: string }, [string]>(`SELECT d.payload_json FROM runtime_decisions d
			JOIN operations o ON o.id = (SELECT operation_id FROM runtime_attempts WHERE attempt_key = d.attempt_key)
			WHERE o.run_id = ? AND d.decision = 'accepted' AND o.node IN ('thinker_plan', 'thinker_split') AND d.payload_json IS NOT NULL
			ORDER BY d.rowid DESC LIMIT 1`).get(runId);
		const fromPayload = row ? (() => {
			try {
				return slicesFromPayload(JSON.parse(row.payload_json) as Record<string, unknown>);
			} catch {
				return [] as SliceSpec[];
			}
		})() : [];
		if (fromPayload.length) return fromPayload;
		const impl = this.db.query<{ task: string; owned_paths_json: string }, [string]>(
			"SELECT task, owned_paths_json FROM operations WHERE run_id = ? AND node = 'implement' ORDER BY rowid",
		).all(runId);
		return impl.map((item, index) => ({
			id: `persisted-implement-${index + 1}`,
			name: `persisted-implement-${index + 1}`,
			task: item.task,
			ownedPaths: JSON.parse(item.owned_paths_json) as string[],
		}));
	}

	submissionVerificationEnabled(runId: string): boolean {
		const row = this.db.query<{ definition_json: string }, [string]>('SELECT definition_json FROM graphs WHERE run_id = ?').get(runId);
		if (!row || typeof row.definition_json !== 'string') return false;
		try {
			return (JSON.parse(row.definition_json) as { submissionVerification?: unknown }).submissionVerification === true;
		} catch {
			return false;
		}
	}

	private checkedReview(attempt: RuntimeAttempt) {
		const context = this.reviewerContext(attempt.runId, attempt.operationId, attempt.attemptKey);
		if (!context) return undefined;
		this.checkReview(attempt.runId);
		const row = this.db.query<{examined_revision:string|null},[string]>('SELECT examined_revision FROM runtime_attempts WHERE attempt_key=?').get(attempt.attemptKey);
		if (this.workspaceModel(attempt.runId) === 'branch' && row?.examined_revision !== context.revision) throw new Error('[review_report] stale branch revision');
		if (attempt.candidate?.kind !== 'research' || !attempt.candidate.answer || (attempt.observation?.captureStatus !== 'complete' && attempt.observation?.recovered !== true)) throw new Error('[review_report] incomplete capture');
		return validateReview(new RuntimeContentStore(this.dbPath).read(attempt.candidate.answer, 32768), context);
	}

	reviewSummary(runId: string, attempt?: RuntimeAttempt) {
		const policy = this.reviewPolicy(runId);
		if (!policy) return { contract: 'legacy' };
		const identity = { version: policy.version, schema: policy.schema, digest: policy.digest };
		const latest = attempt ?? this.db.query<{attempt_key:string},[string]>(`SELECT a.attempt_key FROM runtime_attempts a JOIN operations o ON o.id=a.operation_id
			WHERE a.run_id=? AND o.node='review' ORDER BY a.rowid DESC LIMIT 1`).get(runId);
		const current = latest && ('attempt_key' in latest ? this.runtimeAttempt(latest.attempt_key) : latest);
		if (!current?.candidate) return identity;
		try { return { ...identity, ...this.checkedReview(current) }; }
		catch (error) { return { ...identity, invalid: error instanceof Error && error.message.startsWith('[review_report]') ? error.message : 'Review evidence unavailable or stale; check revision, size and capture.' }; }
	}

	reviewStatus(runId: string) {
		const review = this.review(runId);
		if (!review) return undefined;
		const verdict = this.operations(runId)[0]?.verdict;
		try {
			this.checkReview(runId);
			return { revision: review.revision, current: true, verdict, blocker: null };
		} catch (error) {
			return { revision: review.revision, current: false, verdict, blocker: error instanceof Error ? error.message : String(error) };
		}
	}

	checkReview(runId: string): void {
		const review = this.review(runId);
		if (review) assertCurrentReview(this.dbPath, this.getRun(runId).dispatch_workspace_root!, review, this.runInputs(runId));
	}

	previewBuild(story: string, task: string, policy: ResolvedPolicy, options: RunInitializationOptions) {
		const {root,dispatchRoot} = this.validateRunInitialization(story, 'build', task, policy, undefined, options);
		const windows = options.reviewPaths ? {} : freezeWindows(policy.routes.flatMap(route => route.chain));
		const {decision, adaptiveBuild} = initializeAutomatic({dbPath:this.dbPath, root:root ? null : dispatchRoot, graph:'build', options,
			story, task, inputs:parseRunInputs(options.inputs ?? []), policyDigest:policyDigest(policy),
			windows,
			chain:policy.routes.find(route => route.role === 'implementer')?.chain ?? []}, false);
		const {mode,sealed} = decision;
		const display = automaticView({mode:mode.effectiveMode, reason:mode.reason, storyId:sealed?.authority.units[0]?.storyId,
			steps:[], pending:sealed?.pending.length ?? 0, recovery:mode.recovery ? 'allowed' : 'off'});
		const obligations = decision.sealed && options.implementationSpec !== false && options.workspaceModel !== 'branch' ?
			this.specificationCatalog ? undefined : catalogObligations(decision.sealed.authority) : undefined;
		const implementationSpec = (sealed?.implementationSpecVersion === 1 || obligations) ? 'automatic' : adaptiveBuild ?
			(adaptiveBuild.version === 1 && options.implementationSpec !== false && (options.v1Manifests || this.v1Manifests) && options.workspaceModel !== 'branch' ? 'v1' : undefined) :
			(options.implementationSpec !== false && !options.reviewPaths && !adaptiveBuild ? 'ordinary' : undefined);
		// Match initRun's exact marker predicates so preview and init freeze the same specRecoveryPolicy
		// even for non-git roots, reviewPaths, non-projection workspace models or missing resources (US-001).
		const manifests = options.v1Manifests ?? this.v1Manifests;
		const validManifests = Boolean(manifests && typeof manifests === 'object' && !Array.isArray(manifests) && Object.keys(manifests).length);
		const repositoryTree = Boolean(!options.reviewPaths && !root && dispatchRoot && existsSync(join(dispatchRoot, '.git')));
		const buildResources = Boolean(!options.reviewPaths && eligible('build', Boolean(options.reviewPaths)));
		const projectionModel = (options.workspaceModel ?? 'projection') === 'projection';
		const previewMarker = (!adaptiveBuild && !decision.sealed && options.implementationSpec !== false && repositoryTree && buildResources) ||
			(Boolean(adaptiveBuild && adaptiveBuild.version === 1 && !decision.sealed && options.implementationSpec !== false && repositoryTree && projectionModel && buildResources && validManifests)) ||
			(Boolean(sealed?.implementationSpecVersion === 1 && projectionModel));
		const specRecoveryPolicy = previewMarker && options.implementationSpec !== false && process.env.PI_WAVE_SPEC_RECOVERY !== '0'
			? freezeSpecRecoveryPolicy(plannerModelLimits(policy, windows)) : undefined;
		return {status:'ready',reviewPolicy:reviewIdentity,display,mode,implementationSpec,specRecoveryPolicy,preparationId:sealed?.id,
			obligations:sealed?.criteria.map(({id,storyId,start,end,kind}) => ({id,storyId,start,end,kind}))};
	}

	initRun(
		story: string,
		graph: GraphKind,
		task: string,
		policy: ResolvedPolicy = DEFAULT_AUTO_POLICY,
		operationalCommands?: OperationalCommandSpec[],
		options: RunInitializationOptions = {},
	): RunState {
		const { root, dispatchRoot, commands, supervisorSessionId } = this.validateRunInitialization(story, graph, task, policy, operationalCommands, options);
		const declared = parseRunInputs(options.inputs ?? []);
		const runId = `run_${randomUUID()}`;
		const original = graphDefinition(graph);
		if (options.sourceGrant !== undefined && (graph === 'build' || options.reviewPaths || declared.some(i => i.name === 'service-wave-collection') ||
			(process.env.PI_WAVE_VM_NETWORK ?? 'offline') !== 'offline')) {
			throw new Error('[source_denied] Use an offline research or operations run without a conflicting snapshot input.');
		}
		const resources = eligible(graph, Boolean(options.reviewPaths)) ? {
			version: 1, windows: freezeWindows(policy.routes.flatMap(route => route.chain)), skills: freezeSkills(resolveAgentDir()),
		} : undefined;
		const {decision, adaptiveBuild, inputs} = initializeAutomatic({dbPath:this.dbPath, root:root ? null : dispatchRoot,
			graph, options, task, story, inputs:declared, policyDigest:policyDigest(policy), windows:resources?.windows ?? {},
			chain:policy.routes.find(route => route.role === 'implementer')?.chain ?? []}, true);
		if (this.specificationCatalog && options.implementationSpec !== false) {
			if (!decision.sealed || this.prepareSpecifications) throw new Error('SPEC_UNSUPPORTED_MODE');
			const obligations = this.specificationCatalog(structuredClone(decision.sealed.authority));
			decision.sealed = {...decision.sealed,implementationSpecVersion:1,obligations:structuredClone(obligations)};
			sealedLedger(decision.sealed);
		} else if (decision.sealed && options.implementationSpec !== false && options.workspaceModel !== 'branch') {
			const obligations = catalogObligations(decision.sealed.authority);
			if (obligations) {
				const base = decision.sealed;
				try {
					const candidate = {...base,implementationSpecVersion:1 as const,obligations:structuredClone(obligations)};
					sealedLedger(candidate);
					decision.sealed = candidate;
				} catch (error) {
					decision.sealed = base;
					if (options.implementationSpecRequired ?? options.implementationSpec === true) throw error;
				}
			}
		}
		if (adaptiveBuild && !inputs.length) throw new Error('[adaptive_build] Freeze named check fixtures at initialization');
		if (!options.reviewPaths && (options.previousRunId !== undefined || options.evidenceOnly !== undefined)) throw new Error("review options require reviewPaths");
		if (options.reviewPaths && (graph !== "build" || root || !dispatchRoot)) throw new Error("independent review requires repository build mode");
		const review: Review | undefined = options.reviewPaths ? { ...freezeReview(this.dbPath, dispatchRoot!, options.reviewPaths, task, inputs, options.evidenceOnly ?? false), previousRunId: options.previousRunId } : undefined;
		const definition = review ? { name: graph, initialNode: "review" as const, nodes: original.nodes.filter(n => n.name === "review"), review } : original;
		const now = this.iso();
		const policyJson = stableStringify(policy);
		const digest = policyDigest(policy);
		return this.transaction(() => {
			if (review) {
				assertCurrentReview(this.dbPath, dispatchRoot!, review, inputs);
				const prior = this.db.query<{ id: string }, [string,string]>("SELECT id FROM runs WHERE story=? AND dispatch_workspace_root=? ORDER BY rowid DESC").all(story, dispatchRoot!).find(r => this.review(r.id));
				if (prior && this.review(prior.id)?.revision === review.revision) {
					this.checkReview(prior.id);
					return this.getState(prior.id);
				}
				if (prior) {
					const previous = this.operations(prior.id)[0]!;
					review.previousAnswer = this.runtimeAttemptByOperation(previous.id)?.candidate?.answer ?? undefined;
				}
				if (prior?.id !== review.previousRunId) throw new Error(`changed review inputs: ${review.files.map(f => f.path).join(", ")}; expected previousRunId ${prior?.id ?? "none"}`);
			}
			this.db.query("INSERT INTO runs(id,story,graph_name,task,status,policy_json,policy_digest,created_at,updated_at,workspace_root,inputs_json,dispatch_workspace_root,supervisor_session_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
				runId,
				story,
				graph,
				task,
				"active",
				policyJson,
				digest,
				now,
				now,
				root,
				JSON.stringify(inputs),
				dispatchRoot,
				supervisorSessionId,
			);
			this.reconcileVmLink();
			const generation = selectGeneration(this.dbPath, runId, root || graph === "operations" ? null : dispatchRoot);
			const repository = graph === 'build' && !review && !root ? dispatchRoot : null;
			// The workspace model is frozen per run at init (US-004): branch-model runs
			// commit the operator's whole working state as the baseline; projection runs
			// keep the detached worktree and journal projection.
			const workspaceModel = options.workspaceModel ?? 'projection';
			if (options.workspaceModel !== undefined && !repository) throw new Error('workspaceModel applies to repository build runs only');
			if (workspaceModel === 'branch' && repository && !existsSync(join(repository, '.git'))) throw new Error('branch workspace model requires a Git root');
			const workspace = repository ? { workspaceModel, buildTree: existsSync(join(repository, '.git')) ? (workspaceModel === 'branch' ? freezeBranchTree(this.dbPath, runId, repository, runBranchName(runId, story)) : freezeBuildTree(this.dbPath, runId, repository)) : null } : {};
			const source = options.sourceGrant === undefined ? {} : {
				sourceGrant: claimSources(resolveAgentDir(), options.sourceGrant, runId, { story, graph, task }),
			};
			const workflow = resources ? { autonomousWorkflow: { ...resources, ...source } } : {};
			if (decision.sealed) {
				if (workspace.buildTree?.revision !== decision.sealed.revision || decision.sealed.environmentDigest !== environmentDigest(generation?.pin)) {
					throw new Error('[adaptive_build] source or VM environment changed; prepare again');
				}
				validateAuthority(decision.sealed);
			}
			if (this.prepareSpecifications && (!workspace.buildTree || !resources || adaptiveBuild || options.hostServices?.length ||
				(process.env.PI_WAVE_VM_NETWORK ?? 'offline') !== 'offline')) throw new Error('SPEC_UNSUPPORTED_MODE');
			let marker: Record<string, unknown> = decision.sealed ? {automaticDigest:runtimeDigest(decision)} : {};
			const requiredSpec = options.implementationSpecRequired ?? options.implementationSpec === true;
			const manifests = options.v1Manifests ?? this.v1Manifests;
			const validManifests = Boolean(manifests && typeof manifests === 'object' && !Array.isArray(manifests) && Object.keys(manifests).length);
			if (decision.sealed) {
				if (sealedLedger(decision.sealed)) {
					if (workspace.workspaceModel !== 'projection') throw new Error('SPEC_UNSUPPORTED_MODE');
				} else if (requiredSpec) throw new Error('SPEC_UNSUPPORTED_MODE');
			} else if (adaptiveBuild) {
				if (options.implementationSpec !== false) {
					if (workspace.buildTree && workspace.workspaceModel === 'projection' && resources && !review && adaptiveBuild.version === 1 && validManifests) {
						marker = {v1SpecVersion:1,v1Manifests:structuredClone(manifests)};
					} else if (requiredSpec) throw new Error('SPEC_UNSUPPORTED_MODE');
				}
			} else if (options.implementationSpec !== false && workspace.buildTree && resources && !review) {
				marker = {ordinarySpecVersion:1};
			} else if (requiredSpec || this.prepareSpecifications && (!workspace.buildTree || !resources || Boolean(review))) {
				throw new Error('SPEC_UNSUPPORTED_MODE');
			} else if (this.prepareSpecifications) {
				marker = {ordinarySpecVersion:1};
			}
			const frozenReadPolicy = options.readPolicy === false || review ? null : normalizeReadPolicyOption(options);
			const frozenDiagnostics = normalizeDiagnosticsOption(options, Boolean(review || options.reviewPaths));
			const specRecovery = (marker.ordinarySpecVersion === 1 || marker.v1SpecVersion === 1 || decision.sealed?.implementationSpecVersion === 1) && options.implementationSpec !== false && process.env.PI_WAVE_SPEC_RECOVERY !== '0'
			? freezeSpecRecoveryPolicy(plannerModelLimits(policy, resources?.windows ?? {})) : undefined;
		const frozen = { ...definition, ...(frozenReadPolicy ? { readPolicy: frozenReadPolicy } : {}), ...(frozenDiagnostics ? { diagnostics: frozenDiagnostics } : {}), ...(graph === 'build' && !review && workspace.buildTree && !decision.sealed && !adaptiveBuild ? { submissionVerification: true } : {}), ...(graph === 'build' ? { reviewPolicy: packagedReview } : {}), ...marker, ...(specRecovery ? { specRecoveryPolicy: specRecovery } : {}), ...(generation ? { generation } : {}), ...workspace, ...workflow, ...(adaptiveBuild ? { adaptiveBuild } : {}) };
			this.db.query('INSERT INTO automatic_runs(run_id,decision_json) VALUES (?,?)').run(runId,canonical(decision));
			this.db.query("INSERT INTO graphs(run_id,name,definition_json,sha256) VALUES (?,?,?,?)").run(
				runId,
				graph,
				JSON.stringify(frozen),
				graphHash(frozen),
			);
			this.db.query("INSERT INTO state(run_id,current_node,round,fix_iteration,status,updated_at) VALUES (?,?,?,?,?,?)").run(
				runId,
				definition.initialNode,
				1,
				0,
				"active",
				now,
			);
			this.event({ runId, type: "run_initialized", toNode: definition.initialNode, replyTo: definition.initialNode, payload: { story, graph, task, ...(graph === 'build' ? { reviewPolicy: reviewIdentity } : {}), policy: { digest, input: policy.input }, ...(root ? { workspaceRoot: root } : {}) } });
			if (commands) {
				for (const item of commands) this.insertOperation(runId, definition.initialNode, item.name, 1, 0, item.id, item.ownedPaths, item.checkpoint ? { ...item.command, checkpoint: item.checkpoint } : item.command);
			} else {
				this.insertOperation(runId, definition.initialNode, task, 1, 0);
			}
			return { runId, graph, currentNode: definition.initialNode, round: 1, fixIteration: 0, status: "active" };
		});
	}

	automaticView(runId: string, operationId?: string): AutomaticFacts | undefined {
		const decision = frozenDecision(this.db,runId);
		// Research and operations have no implementation plan. Keep their viewer layout intact.
		if (!decision || decision.mode.reason === 'not-build') return;
		const {mode,sealed} = decision;
		const operation = operationId && sealed ? this.getOperation(operationId) : undefined;
		if (operation && operation.run_id !== runId) throw new Error('Foreign operation');
		const plan = operation?.node === 'implement' && operation.slice_id ? this.adaptivePlan(runId, operation.slice_id) : undefined;
		let repair: ProofUnit | undefined;
		if (plan && sealed && operation && (operation.fix_iteration > 0 || operation.round > 1)) {
			verifyOperation(this.db, operation, plan);
			const findings = this.repairFindings(operation, plan.slice);
			repair = selectRepairProofs({ ...plan, authority: sealed.authority, findings }).target;
		}
		const scope = plan && sealed ? projectionScope(plan.slice, sealed.authority.units, repair) : undefined;
		const storyId = scope ? scope.stepStories[scope.steps[0]!] : sealed?.authority.units[0]?.storyId;
		const replay = plan && operation && mode.recovery && this.priorAutomaticAttempt(operation.id);
		return {mode:mode.effectiveMode, reason:mode.reason, storyId, ...(scope ?? {steps:[]}),
			pending:sealed?.pending.length ?? 0, recovery:repair ? 'repair' : replay ? 'reverify' : mode.recovery ? 'allowed' : 'off'};
	}

	private specificationGraph(runId: string) {
		const row = this.db.query<{definition_json:string;sha256:string},[string]>('SELECT definition_json,sha256 FROM graphs WHERE run_id=?').get(runId);
		if (!row || createHash('sha256').update(row.definition_json).digest('hex') !== row.sha256) throw new Error('SPEC_BINDING_STALE');
		const graph: {ordinarySpecVersion?:number;v1SpecVersion?:number;v1Manifests?:Record<string,unknown>;buildTree?:BuildTree;autonomousWorkflow?:unknown;adaptiveBuild?:AdaptiveBuild;review?:Review} = JSON.parse(row.definition_json);
		return graph;
	}

	specRecoveryPolicy(runId: string): SpecRecoveryPolicy | undefined {
		const graph = this.specificationGraph(runId) as { specRecoveryPolicy?: unknown };
		if (!Object.hasOwn(graph, 'specRecoveryPolicy')) return undefined;
		const policy = validateSpecRecoveryPolicy(graph.specRecoveryPolicy);
		if (!policy) throw new Error('SPEC_BINDING_STALE');
		return policy;
	}

	v1Specifications(runId: string) {
		const graph = this.specificationGraph(runId);
		if (!Object.hasOwn(graph,'v1SpecVersion') && !Object.hasOwn(graph,'v1Manifests')) return;
		if (graph.v1SpecVersion !== 1 || !graph.v1Manifests || !graph.adaptiveBuild || graph.review || !graph.buildTree ||
			!graph.autonomousWorkflow || graph.buildTree.branch || frozenDecision(this.db,runId)?.sealed) throw new Error('SPEC_BINDING_STALE');
		return graph.v1Manifests;
	}

	previewV1(attemptKey: string) {
		const attempt = this.runtimeAttempt(attemptKey);
		const {runId,candidateId} = attempt;
		const answer = attempt.candidate?.answer;
		const manifests = this.v1Specifications(runId);
		const policy = this.adaptiveBuild(runId);
		if (!manifests || !policy || !answer || !candidateId || attempt.supersededAt || this.getOperation(attempt.operationId).node !== 'thinker_plan') throw new Error('SPEC_BINDING_STALE');
		return compileInitialV1(new RuntimeContentStore(this.dbPath).read(answer,128*1024).toString('utf8'),candidateId,manifests,policy,this.runInputs(runId));
	}

	private v1Binding(op: OperationRow) {
		if (op.node !== 'implement' || op.round !== 1 || op.fix_iteration !== 0 || !this.v1Specifications(op.run_id)) return;
		const row = this.retainedPlanner(op.run_id);
		const plan = this.previewV1(row.attempt_key);
		const binding = plan.bindings.find(b => b.request.slice.id === op.slice_id);
		if (!binding || canonical(plan.payload) !== canonical(JSON.parse(row.payload_json)) || op.task !== binding.request.slice.task ||
			canonical(binding.request.slice.ownedPaths) !== canonical(JSON.parse(op.owned_paths_json))) throw new Error('SPEC_BINDING_STALE');
		return binding;
	}

	v1Envelope(op: OperationRow, model: string) {
		const binding = this.v1Binding(op);
		return binding && initialV1Envelope(binding.request,binding.digest,model);
	}

	ordinaryMarked(runId: string) {
		const graph = this.specificationGraph(runId);
		if (!Object.hasOwn(graph,'ordinarySpecVersion')) return false;
		if (graph.ordinarySpecVersion !== 1 || !graph.buildTree || !graph.autonomousWorkflow || graph.adaptiveBuild || graph.review) throw new Error('SPEC_UNSUPPORTED_MODE');
		return true;
	}

	previewOrdinary(attemptKey: string) {
		const attempt = this.runtimeAttempt(attemptKey);
		const {runId,candidateId} = attempt;
		const answer = attempt.candidate?.answer;
		if (!this.ordinaryMarked(runId) || !answer || !candidateId || attempt.supersededAt || this.getOperation(attempt.operationId).node !== 'thinker_plan') throw new Error('SPEC_BINDING_STALE');
		const text = new RuntimeContentStore(this.dbPath).read(answer,128*1024).toString('utf8');
		const proposal = readOrdinary(text);
		const slices = slicesFromPayload(proposal);
		assertDisjointOwnership(slices);
		const plan = compileSlices({mode:this.workspaceModel(runId),candidateId,baseline:runtimeDigest(this.buildTree(runId)),
			source:this.getRun(runId).task,slices},proposal.design);
		return {...plan,slices:proposal.slices};
	}

	private verifyCodingScope(op: OperationRow) {
		if (op.node !== 'implement') return;
		this.scopedOperation(op);
		this.v1Binding(op);
		const sealed = frozenDecision(this.db,op.run_id)?.sealed;
		if (sealed && sealedLedger(sealed)) this.automaticOperation(op);
	}

	private retainedPlanner(runId: string) {
		const rows = this.db.query<{attempt_key:string;payload_json:string},[string]>(`SELECT a.attempt_key,d.payload_json FROM runtime_decisions d
			JOIN runtime_attempts a ON a.attempt_key=d.attempt_key AND a.candidate_id=d.candidate_id
			JOIN operations o ON o.id=a.operation_id AND o.run_id=a.run_id
			WHERE o.run_id=? AND o.node='thinker_plan' AND d.decision='accepted'`).all(runId);
		if (rows.length !== 1) throw new Error('SPEC_BINDING_STALE');
		return rows[0]!;
	}

	scopedOperation(op: OperationRow) {
		if (op.node !== 'implement' || !this.ordinaryMarked(op.run_id)) return;
		const row = this.retainedPlanner(op.run_id);
		const plan = this.previewOrdinary(row.attempt_key);
		const slice = plan.bounds.slices.find(s => s.id === op.slice_id);
		const recipe = plan.recipes.find(r => r.unitId === op.slice_id);
		if (!slice || !recipe || canonical(JSON.parse(row.payload_json)) !== canonical({slices:plan.slices,digest:plan.digest}) ||
			canonical(slice.ownedPaths) !== canonical(JSON.parse(op.owned_paths_json))) throw new Error('SPEC_BINDING_STALE');
		let task = slice.task;
		const findings: string[] = [];
		if (op.round > 1 || op.fix_iteration > 0) {
			const reports = this.db.query<{payload_json:string},[string]>(`SELECT d.payload_json FROM runtime_decisions d JOIN runtime_attempts a
				ON a.attempt_key=d.attempt_key AND a.candidate_id=d.candidate_id WHERE a.run_id=? AND d.decision='accepted'
				AND d.verdict IN ('FAIL','NOT_OK') ORDER BY d.rowid`).all(op.run_id);
			for (const report of reports) {
				const feedback = JSON.parse(report.payload_json ?? 'null')?.feedback;
				if (typeof feedback !== 'string' || !feedback.trim()) throw new Error('SPEC_SOURCE_AMBIGUOUS');
				findings.push(feedback);
				task += `\n\nRequired feedback:\n${feedback}`;
				if (task === op.task) break;
			}
			if (!findings.length) throw new Error('SPEC_SOURCE_AMBIGUOUS');
		}
		if (task !== op.task) throw new Error('SPEC_BINDING_STALE');
		const bytes = Buffer.from(plan.bounds.source);
		const context = plan.spans.filter(s => s.shared || recipe.obligations.includes(s.id)).map(s => bytes.subarray(s.start,s.end).toString());
		return {recipe,context,findings,digest:plan.digest};
	}

	automaticProposal(runId: string) {
		const sealed = frozenDecision(this.db,runId)?.sealed;
		return sealed && proposalFor(sealed);
	}

	automaticSpecificationLedger(runId: string) {
		const sealed = frozenDecision(this.db,runId)?.sealed;
		return sealed && sealedLedger(sealed);
	}

	/** Offline same-turn adapter. A result here is neither a retained candidate nor a decision. */
	rehearsePlannerCorrection(attemptKey: string, proposal: unknown, budget: Parameters<typeof correctPlan>[0]['budget'],
		respond: Parameters<typeof correctPlan>[2]) {
		const {runId,operationId} = this.runtimeAttempt(attemptKey);
		const sealed = frozenDecision(this.db,runId)?.sealed;
		const ledger = sealed && sealedLedger(sealed);
		const policy = this.adaptiveBuild(runId);
		if (!sealed || !ledger || !policy || this.getOperation(operationId).node !== 'thinker_plan') throw new Error('SPEC_UNSUPPORTED_MODE');
		const state = () => {
			const attempt = this.runtimeAttempt(attemptKey);
			const current = this.getState(runId);
			if (current.status !== 'active' || current.currentNode !== 'thinker_plan' || attempt.supersededAt || attempt.processState !== 'running') return 'cancelled';
			validateAuthority(sealed);
			return 'available';
		};
		if (state() !== 'available') throw new Error('SPEC_CORRECTION_UNCERTAIN');
		const directory = join(realpathSync(dirname(this.dbPath)),'evidence',runId);
		mkdirSync(directory,{recursive:true,mode:0o700});
		if (realpathSync(directory) !== directory || (statSync(directory).mode & 0o077)) throw new Error('SPEC_CORRECTION_UNCERTAIN');
		return correctPlan({runId,operationId,ledger,policy,directory,budget,state},proposal,respond);
	}

	previewAutomaticPlan(attemptKey: string) {
		const attempt = this.runtimeAttempt(attemptKey);
		if (this.getOperation(attempt.operationId).node !== 'thinker_plan') return;
		const decision = frozenDecision(this.db,attempt.runId);
		if (!decision?.sealed) return;
		const policy = this.adaptiveBuild(attempt.runId);
		if (!policy) throw new Error('[adaptive_plan] policy missing');
		return compileRetained(this.dbPath, attempt, decision, policy);
	}

	priorAutomaticAttempt(operationId: string) {
		const prior = this.db.query<{attempt_key:string},[string]>(`SELECT attempt_key FROM runtime_attempts
			WHERE operation_id=? AND superseded_at IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(operationId);
		return prior && this.runtimeAttempt(prior.attempt_key);
	}

	automaticOperation(operation: OperationRow) {
		const sealed = frozenDecision(this.db,operation.run_id)?.sealed;
		if (!sealed) return;
		validateAuthority(sealed);
		if (sealed.environmentDigest !== environmentDigest(this.vmGeneration(operation.run_id)?.pin)) throw new Error('[adaptive_plan] VM environment changed');
		const plan = this.adaptivePlan(operation.run_id,operation.slice_id ?? '');
		if (!plan) throw new Error('[adaptive_plan] missing operation plan');
		const digest = verifyOperation(this.db,operation,plan);
		const repair = operation.fix_iteration > 0 || operation.round > 1;
		return {sealed, plan, digest, findings: repair ? this.repairFindings(operation, plan.slice) : undefined};
	}

	adaptivePlan(runId: string, sliceId: string) {
		const policy = this.adaptiveBuild(runId);
		if (!policy) return undefined;
		const rows = this.db.query<{ payload_json: string; attempt_key: string }, [string]>(`SELECT d.payload_json,a.attempt_key FROM runtime_decisions d
			JOIN runtime_attempts a ON a.attempt_key=d.attempt_key AND a.candidate_id=d.candidate_id
			JOIN operations o ON o.id=a.operation_id AND o.run_id=a.run_id
			WHERE o.run_id=? AND o.node='thinker_plan' AND d.decision='accepted'`).all(runId);
		if (rows.length !== 1) throw new Error('[adaptive_plan] missing or ambiguous decision');
		const row = rows[0]!;
		const payload = JSON.parse(row.payload_json);
		const decision = frozenDecision(this.db,runId);
		const marked = decision?.sealed && sealedLedger(decision.sealed);
		const design = marked ? retainedDesign(compileRetained(this.dbPath,this.runtimeAttempt(row.attempt_key),decision,policy), payload) : undefined;
		const plan = acceptedPlans(payload, policy, this.runInputs(runId)).find(p => p.slice.id === sliceId);
		if (!plan) throw new Error('[adaptive_plan] unknown slice');
		return { ...plan, ...(design ? { design } : {}) };
	}
	/** Later review rounds must not replace the report bound to an earlier assignment. */
	private repairFindings(operation: OperationRow, slice: CompiledSlice): string {
		const rows = this.db.query<{ payload_json: string | null }, [string]>(`SELECT d.payload_json FROM runtime_decisions d
			JOIN runtime_attempts a ON a.attempt_key=d.attempt_key AND d.candidate_id=a.candidate_id
			WHERE a.run_id=? AND d.decision='accepted' AND d.verdict IN ('FAIL','NOT_OK')
			ORDER BY d.rowid DESC`).all(operation.run_id);
		for (const row of rows) {
			const feedback: unknown = row.payload_json && JSON.parse(row.payload_json).feedback;
			if (typeof feedback === 'string' && feedback.trim() && operation.task === repairAssignment(slice, feedback)) return feedback;
		}
		throw new Error('[adaptive_plan] missing retained findings for this assignment');
	}

	adaptiveForDispatch(runId: string, operation: {round: number; fix_iteration: number}): AdaptiveBuild | undefined {
		const policy = this.adaptiveBuild(runId);
		if (policy && (process.env.PI_WAVE_VM_NETWORK ?? 'offline') !== 'offline') throw new Error('[adaptive_build] Offline dispatch required');
		if (policy && policy.offlineProjection !== true) throw new Error('[adaptive_build] Earlier experimental run; fresh opt-in required');
		const sealed = frozenDecision(this.db,runId)?.sealed;
		if (sealed) {
			if (!policy) throw new Error('[adaptive_build] missing frozen policy');
			validateAuthority(sealed);
		} else if (operation.round !== 1 || operation.fix_iteration !== 0) return undefined;
		return policy;
	}

	adaptiveBuild(runId: string): AdaptiveBuild | undefined {
		const row = this.db.query<{ definition_json: string; sha256: string }, [string]>("SELECT definition_json,sha256 FROM graphs WHERE run_id=?").get(runId);
		if (!row || createHash('sha256').update(row.definition_json).digest('hex') !== row.sha256) throw new Error('Conflicting adaptive graph definition');
		const definition: { adaptiveBuild?: AdaptiveBuild } = JSON.parse(row.definition_json);
		return definition.adaptiveBuild;
	}

	private buildTree(runId: string): BuildTree | null {
		const row = this.db.query<{ definition_json: string; sha256: string }, [string]>("SELECT definition_json,sha256 FROM graphs WHERE run_id=?").get(runId);
		if (!row) throw new Error('Missing build graph definition');
		const graph: { buildTree?: BuildTree | null } = JSON.parse(row.definition_json);
		if (graphHash(graph) !== row.sha256) throw new Error('Conflicting build graph definition');
		const tree = graph.buildTree;
		if (tree && (tree.source !== this.getRun(runId).dispatch_workspace_root || tree.path !== join(realpathSync(dirname(this.dbPath)), 'build-worktrees', runId))) throw new Error('build workspace binding changed');
		return tree ?? null;
	}

	buildWorkspace(runId: string, revision?: string): string | null {
		const tree = this.buildTree(runId);
		if (!tree) {
			if (revision && this.unboundBuild(runId)) throw new Error('build was initialized without a Git root; initialize a new run');
			return null;
		}
		if (this.getState(runId).status !== 'active') throw new Error('inactive build');
		return openBuildTree(tree);
	}

	/** The workspace model frozen at init; branch runs commit acceptances, so they never project. */
	workspaceModel(runId: string): 'projection' | 'branch' {
		return this.buildTree(runId)?.branch !== undefined ? 'branch' : 'projection';
	}

	private unboundBuild(runId: string): boolean {
		return Boolean(this.db.query("SELECT 1 FROM graphs WHERE run_id=? AND json_type(definition_json,'$.buildTree')='null'").get(runId));
	}

	buildPublication(runId: string) {
		if (this.getState(runId).status !== 'terminal') return null;
		const tree = this.buildTree(runId);
		if (!tree) return null;
		const audit = this.db.query<{ id: string; examined_revision: string | null }, [string]>(`SELECT o.id, a.examined_revision FROM operations o JOIN runtime_attempts a ON a.operation_id=o.id
			JOIN runtime_decisions d ON d.attempt_key=a.attempt_key AND d.candidate_id=a.candidate_id
			WHERE o.run_id=? AND o.node='audit' AND a.superseded_at IS NULL AND d.decision='accepted' AND d.verdict='PASS'
			AND NOT EXISTS (SELECT 1 FROM runtime_decision_corrections c WHERE c.attempt_key=a.attempt_key)`).get(runId);
		if (!audit) return null;
		if (tree.branch !== undefined) {
			// An already-proven publication stays applied after R moves on (US-012). The proof is
			// re-derived from Git on every read, so a replaced ref or rewritten commit revokes it.
			const proof = this.publicationProof(runId);
			if (proof && publicationProofValid(tree, proof)) return { operationId: audit.id, total: this.acceptedCandidateTotal(runId), state: "applied" };
			// Every required gate must cover the published revision, not just the audit (US-010).
			const gates = this.gateStatus(runId);
			if (gates && gates.blockers.length) return null;
			// A branch acceptance after the audit moved the tip: the PASS no longer covers the published state.
			const tip = execFileSync("git", ["-C", tree.path, "rev-parse", "--verify", "HEAD^{commit}"], { encoding: "utf8", timeout: 10_000 }).trim();
			if (audit.examined_revision !== tip) return null;
			const total = this.acceptedCandidateTotal(runId);
			// The frozen source ref decides publication, never the currently checked-out branch (US-003).
			// A historical definition without it cannot claim an applied publication.
			const published = tree.sourceRef !== undefined && execFileSync("git", ["-C", tree.source, "rev-parse", "--verify", tree.sourceRef], { encoding: "utf8", timeout: 10_000 }).trim() === tip;
			return { operationId: audit.id, total, state: published ? "applied" : total ? "pending" : "no-changes" };
		}
		const { total } = this.db.query<{ total: number }, [string]>(`SELECT count(*) AS total FROM runtime_attempts a
			JOIN runtime_decisions d ON d.attempt_key=a.attempt_key WHERE a.run_id=? AND d.decision='accepted'
			AND d.integration_id IS NOT NULL AND a.superseded_at IS NULL`).get(runId)!;
		const status = this.integrationStatusFor(tree.source, `publication:${runId}`);
		return { operationId: audit.id, total, state: status?.state ?? (total ? 'pending' : 'no-changes') };
	}

	publishBuild(runId: string) {
		const tree = this.buildTree(runId);
		if (!tree) return null;
		const publication = this.buildPublication(runId);
		if (!publication) {
			const gates = this.gateStatus(runId);
			if (gates?.blockers.length) throw new FreshRunRequiredError(`publication blocked: ${gates.blockers.join('; ')}; a fresh run is required to rerun the gates on the current tip`);
			throw new Error('publication requires terminal audit PASS');
		}
		if (!publication.total) { removeBuildTree(tree); return publication; }
		if (realpathSync(tree.source) !== tree.source) throw new Error('build source identity changed');
		if (tree.branch !== undefined) {
			// A proven publication is already applied: repeating it is a Git-derived no-op, never a
			// second move, rewind or merge of the operator's checkout (US-012).
			const existing = this.publicationProof(runId);
			if (existing && publicationProofValid(tree, existing)) return { id: `publication:${runId}`, state: 'applied' as const, direction: 'apply' as const, error: null, overrideReason: null };
			// Branch publication fast-forwards the operator's checkout; the worktree and branch survive
			// until prune so a repeated publication is a git-derived no-op, never a second move.
			// Effective authority: accepted, applied (never rolled back), change-bearing candidates of this
			// run, each with the attempt that produced it. A no-change or rolled-back candidate authorizes nothing.
			const accepted = this.db.query<{ candidate_id: string; attempt_key: string; integration_id: string }, [string]>(`SELECT a.candidate_id, a.attempt_key, i.id AS integration_id FROM runtime_attempts a
				JOIN runtime_decisions d ON d.attempt_key=a.attempt_key
				JOIN runtime_integrations i ON i.id=d.integration_id AND i.state='applied'
				WHERE a.run_id=? AND d.decision='accepted' AND a.superseded_at IS NULL
				AND NOT EXISTS (SELECT 1 FROM runtime_decision_corrections c WHERE c.attempt_key=a.attempt_key)`).all(runId)
				.map(row => ({ candidateId: row.candidate_id, attemptKey: row.attempt_key, integrationId: row.integration_id }));
			// Publication rechecks the proof it was authorized by: a decision recorded before the binding
			// existed, or whose commit left the branch, cannot fast-forward the operator's checkout (US-008).
			for (const candidate of accepted) {
				const proof = this.db.query<{ candidate_id: string; attempt_key: string; commit_oid: string }, [string]>("SELECT candidate_id,attempt_key,commit_oid FROM branch_acceptances WHERE integration_id=?").get(candidate.integrationId);
				if (!proof || proof.candidate_id !== candidate.candidateId || proof.attempt_key !== candidate.attemptKey || !acceptanceCommitReachable(tree, proof.commit_oid)) {
					return { id: `publication:${runId}`, state: 'needs_reconciliation' as const, direction: null, error: `accepted candidate ${candidate.candidateId} has no reachable acceptance commit proof; retry op=integrate`, overrideReason: null };
				}
			}
			const result = publishBranchTree(tree, runId, accepted);
			if (result.state === 'published') this.recordPublicationProof(runId, tree, result.tip, publication.total);
			return result.state === 'published'
				? { id: `publication:${runId}`, state: 'applied' as const, direction: 'apply' as const, error: null, overrideReason: null }
				: { id: `publication:${runId}`, state: 'needs_reconciliation' as const, direction: null, error: result.reason, overrideReason: null };
		}
		const journal = new RuntimeIntegration(this.dbPath);
		try {
			const result = journal.publishAccepted(runId, tree.path, tree.source, tree.revision, publication.total);
			if (result.state === 'applied') removeBuildTree(tree);
			return result;
		} finally { journal.close(); }
	}

	workflowCapsule(runId: string, operationId: string, audience: 'worker' | 'supervisor', expectedAttempt?: string, pages?: Record<string, string>) {
		this.db.exec('BEGIN');
		try {
			const run = this.getRun(runId);
			const op = this.getOperation(operationId);
			const attempt = this.db.query<{ attempt_key: string; examined_revision: string | null }, [string, string]>(
				'SELECT attempt_key,examined_revision FROM runtime_attempts WHERE run_id=? AND operation_id=? ORDER BY rowid DESC LIMIT 1').get(runId, operationId);
			const workflow = this.autonomousWorkflow(runId);
			if (op.run_id !== runId || !workflow || (expectedAttempt !== undefined && expectedAttempt !== attempt?.attempt_key)) {
				throw new Error('[workflow_stale_context] mismatched operation or attempt');
			}
			const journal = this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_integrations'").get();
			const facts = this.db.query<WorkflowRow, [string]>(`SELECT o.id,o.node,a.examined_revision AS revision,
				o.slice_id,o.owned_paths_json,o.command_json,
				CASE WHEN o.node IN ('search','source_search') THEN d.payload_json END AS annotations,
				CASE WHEN o.node='source_search' THEN json_extract(a.candidate_json,'$.checkpoint') END AS checkpoint,
				dense_rank() OVER (ORDER BY coalesce(d.decided_at,a.finished_at)) AS sequence,
				d.decision,d.verdict,d.reason AS feedback,
				CASE WHEN json_extract(a.outcome_json,'$.kind') IN ('failed','interrupted') THEN 1 ELSE 0 END AS failed,
				${journal ? "CASE WHEN d.decision='accepted' AND i.state='applied' THEN 1 ELSE 0 END" : '0'} AS applied
				FROM runtime_attempts a JOIN operations o ON o.id=a.operation_id AND o.run_id=a.run_id
				LEFT JOIN runtime_decisions d ON d.attempt_key=a.attempt_key AND d.candidate_id=a.candidate_id
				${journal ? 'LEFT JOIN runtime_integrations i ON i.id=d.integration_id' : ''}
				WHERE a.run_id=? AND (d.decision IS NOT NULL OR json_extract(a.outcome_json,'$.kind') IN ('failed','interrupted'))
				AND NOT EXISTS (SELECT 1 FROM runtime_decision_corrections c WHERE c.attempt_key=a.attempt_key)
				ORDER BY coalesce(d.decided_at,a.finished_at) DESC,o.id,a.attempt_key`).all(runId).map(workflowFact);
			const revision = attempt?.examined_revision ?? null;
			const inline = audience === 'worker' ? facts.map(fact => fact.feedback &&
				(op.task.includes(fact.feedback) || (fact.id === op.id && fact.decision === 'rejected'))
				? { ...fact, feedback: null } : fact) : facts;
			const capsule = renderCapsule(op, run.task, audience, revision, inline);
			if (pages && capsule.history.omitted.decisions) pages['@wave/history'] = JSON.stringify(facts);
			if (run.graph_name === 'build') return capsule;
			const sources = { frozenInputs: this.runInputs(runId).map(input => input.name), publicSources: workflow.sourceGrant?.keys ?? [] };
			const context = { ...capsule, sources, sliceId: op.slice_id };
			if (op.node !== 'source_search') return context;
			const candidate = audience === 'supervisor' ? this.runtimeAttemptByOperation(op.id)?.candidate : null;
			const outputs = sourceOutputs(op, candidate?.kind === 'operational' ? candidate.checkpoint : null);
			return { ...context, ownedPaths: outputs.destinations, checkpoint: outputs.checkpoint };
		} finally { this.db.exec('ROLLBACK'); }
	}

	autonomousWorkflow(runId: string) {
		const row = this.db.query<{ definition_json: string; sha256: string }, [string]>("SELECT definition_json,sha256 FROM graphs WHERE run_id=?").get(runId);
		if (!row || createHash('sha256').update(row.definition_json).digest('hex') !== row.sha256) {
			throw new Error('[dispatch_precondition] Missing or conflicting graph definition');
		}
		return readWorkflow(JSON.parse(row.definition_json));
	}

	vmGeneration(runId: string): VmGeneration | null {
		const row = this.db.query<{ definition_json: string; sha256: string }, [string]>("SELECT definition_json,sha256 FROM graphs WHERE run_id=?").get(runId);
		if (!row) throw new Error("Missing VM graph definition");
		const definition: { generation?: VmGeneration } = JSON.parse(row.definition_json);
		if (graphHash(definition) !== row.sha256) throw new Error("Conflicting VM graph definition");
		return definition.generation === undefined ? null : generationLease(this.dbPath, runId, definition.generation);
	}

	getRun(runId: string): RunRow {
		const row = this.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id=?").get(runId);
		if (!row) throw new Error(`unknown run ${runId}`);
		return row;
	}

	/** Returns the immutable frozen policy snapshot after verifying its stored digest. */
	policy(runId: string): FrozenPolicy {
		const run = this.getRun(runId);
		const resolved = this.parsePolicy(run.policy_json);
		const digest = policyDigest(resolved);
		if (!run.policy_digest || run.policy_digest !== digest) throw new Error(`frozen policy digest mismatch for ${runId}`);
		return { input: resolved.input, routes: resolved.routes, digest };
	}

	/** Returns the frozen route for a graph node's role, if the policy resolved one. */
	routeForNode(runId: string, node: NodeName): PolicyRoute | undefined {
		const role = roleForNode(node);
		return this.policy(runId).routes.find((route) => route.role === role);
	}

	private assertPolicy(policy: ResolvedPolicy): void {
		const input = policy?.input;
		if (!input || !["auto", "preset", "tier", "model"].includes(input.kind)) throw new Error("invalid model policy input");
		if (input.kind === "preset" && !["cheap", "balanced", "strong", "local", "long-context"].includes(input.preset)) {
			throw new Error(`invalid model policy preset ${input.preset}`);
		}
		if (input.kind === "tier" && !input.tier.trim()) throw new Error("tier policy requires a non-empty tier");
		if (input.kind === "model" && (!input.model.trim() || !input.reason.trim())) {
			throw new Error("exact model policy requires non-empty model and reason");
		}
		if (!Array.isArray(policy.routes)) throw new Error("resolved policy routes must be an array");
		const roles = new Set<string>();
		for (const route of policy.routes) {
			if (!route.role || roles.has(route.role)) throw new Error(`invalid or duplicate policy role ${route.role}`);
			roles.add(route.role);
			if (!Array.isArray(route.chain) || route.chain.some((model) => !model.trim())) throw new Error(`invalid model chain for ${route.role}`);
		}
	}

	private parsePolicy(raw: string): ResolvedPolicy {
		let parsed: ResolvedPolicy;
		try {
			parsed = JSON.parse(raw) as ResolvedPolicy;
		} catch (error) {
			throw new Error(`invalid frozen policy JSON: ${String(error)}`);
		}
		this.assertPolicy(parsed);
		return parsed;
	}

	private assertDispatchPolicy(runId: string, operation: OperationRow, input: RecordOperationInput): void {
		const policy = this.policy(runId);
		const route = policy.routes.find((candidate) => candidate.role === roleForNode(operation.node));
		const bindingSupplied = input.policyDigest !== undefined || input.modelPolicy !== undefined;
		if (route || bindingSupplied) {
			if (!input.policyDigest) throw new Error("dispatch requires the frozen policy digest from op=next");
			if (input.policyDigest !== policy.digest) throw new Error("dispatch policy digest conflicts with the frozen run policy");
			if (!input.modelPolicy) throw new Error("dispatch requires the frozen modelPolicy from op=next");
			if (stableStringify(input.modelPolicy) !== stableStringify(policy.input)) {
				throw new Error("dispatch modelPolicy conflicts with the frozen run policy");
			}
		}
		if (!route) return;
		const modelAttempt = input.modelAttempt ?? operation.model_attempt;
		if (!Number.isInteger(modelAttempt) || modelAttempt < 0 || modelAttempt >= route.chain.length) {
			throw new Error(`modelAttempt ${modelAttempt} is outside the frozen chain for ${route.role}`);
		}
		if (modelAttempt < operation.model_attempt || modelAttempt > operation.model_attempt + 1) {
			throw new Error(`modelAttempt must remain ${operation.model_attempt} or advance exactly once`);
		}
		const selectedModel = input.selectedModel;
		if (!selectedModel || selectedModel !== route.chain[modelAttempt]) {
			throw new Error(`selectedModel must match frozen chain model ${route.chain[modelAttempt]}`);
		}
		if (modelAttempt > operation.model_attempt) {
			if (policy.input.kind === "model") throw new Error("exact model policy cannot fall back");
			if (!input.fallbackReason?.trim()) throw new Error("cross-model fallback requires fallbackReason");
		} else if (input.fallbackReason) {
			throw new Error("fallbackReason requires an advanced modelAttempt");
		}
	}

	/** Frozen policy fields attached to dispatch, retry, and fallback events. */
	private policyEventContext(
		runId: string,
		node: NodeName,
		modelAttempt: number,
		retryAttempt = 0,
		retryReason: string | null = null,
		fallbackReason: string | null = null,
	): Record<string, unknown> {
		const policy = this.policy(runId);
		const route = policy.routes.find((candidate) => candidate.role === roleForNode(node));
		const chain = route?.chain ?? [];
		const selectedModel = chain[modelAttempt] ?? null;
		return {
			policyDigest: policy.digest,
			inputKind: policy.input.kind,
			preset: policy.input.kind === "preset" ? policy.input.preset : null,
			role: roleForNode(node),
			tier: route?.tier ?? null,
			selectedModel,
			modelAttempt,
			attempt: modelAttempt,
			retryAttempt,
			chainLength: chain.length,
			retryReason,
			fallbackReason,
			thinking: route?.thinking ?? null,
			session: route?.session ?? null,
			capabilityFloor: route?.capabilityFloor ?? null,
			selectionSource: route?.selectionSource ?? null,
			promotionReason: route?.promotionReason ?? null,
		};
	}

	getState(runId: string): RunState {
		const run = this.getRun(runId);
		const row = this.db.query<StateRow, [string]>("SELECT * FROM state WHERE run_id=?").get(runId);
		if (!row) throw new Error(`missing state for ${runId}`);
		return {
			runId,
			graph: run.graph_name,
			currentNode: row.current_node,
			round: row.round,
			fixIteration: row.fix_iteration,
			status: row.status,
		};
	}

	getOperation(operationId: string): OperationRow {
		const row = this.db.query<OperationRow, [string]>("SELECT * FROM operations WHERE id=?").get(operationId);
		if (!row) throw new Error(`unknown operation ${operationId}`);
		return row;
	}

	operations(runId: string, currentOnly = false): OperationRow[] {
		if (!currentOnly) {
			return this.db.query<OperationRow, [string]>("SELECT * FROM operations WHERE run_id=? ORDER BY created_at,id").all(runId);
		}
		const state = this.getState(runId);
		return this.db
			.query<OperationRow, [string, string, number, number]>(
				"SELECT * FROM operations WHERE run_id=? AND node=? AND round=? AND fix_iteration=? ORDER BY created_at,id",
			)
			.all(runId, state.currentNode, state.round, state.fixIteration);
	}

	/** Returns the current dispatchable operations, each with its frozen role route, plus the frozen policy. */
	next(runId: string): { state: RunState; operations: (OperationRow & { route?: PolicyRoute; runtimeAttempt?: RuntimeAttempt })[]; policy: FrozenPolicy } {
		const policy = this.policy(runId);
		const operations = this.operations(runId, true).map((operation) => ({
			...operation,
			route: policy.routes.find((route) => route.role === roleForNode(operation.node)),
			runtimeAttempt: this.runtimeAttemptForOperation(operation.id),
		}));
		return { state: this.getState(runId), operations, policy };
	}

	/** Supervisor only: supply the independently observed journal head, never a worker assertion. */
	retainWorkspacePin(runId: string, operationId: string, sourceAttemptKey: string, head: string): void {
		this.transaction(() => {
			const source = this.db.query<{ attempt_key: string }, [string, string, string]>(`
				SELECT a.attempt_key FROM runtime_attempts a
				JOIN operations o ON o.id=a.operation_id AND o.run_id=a.run_id
				JOIN graphs g ON g.run_id=a.run_id
				WHERE a.run_id=? AND a.operation_id=? AND a.attempt_key=? AND a.superseded_at IS NULL
				AND a.candidate_id IS NULL AND a.candidate_json IS NULL
				AND (a.outcome_json IS NULL OR json_extract(a.outcome_json,'$.kind')='interrupted')
				AND o.node='implement' AND o.read_only=0 AND o.command_json IS NULL
				AND json_extract(g.definition_json,'$.workspaceModel')='projection'
				AND json_type(g.definition_json,'$.adaptiveBuild') IS NULL AND json_type(g.definition_json,'$.review') IS NULL
				AND NOT EXISTS (SELECT 1 FROM events WHERE operation_id=o.id AND type='dispatch_claimed'
					AND json_array_length(payload_json,'$.services') IS NOT 0)
			`).get(runId, operationId, sourceAttemptKey);
			const tree = source && this.buildTree(runId);
			if (!tree || tree.branch !== undefined) throw new Error('Invalid workspace pin source');
			retainSupervisorHead(this.dbPath, runId, sourceAttemptKey, head);
		});
	}

	workspaceRecoveryPin(runId: string, operationId: string, replacementAttemptKey: string) {
		return recoveryPin(this, runId, operationId, replacementAttemptKey);
	}

	/** Eligibility only: the immediate retry edge identifies evidence, never a workspace grant. */
	workspaceRecoverySource(runId: string, operationId: string, replacementAttemptKey: string): string | null {
		// Use event order, not timestamps: a launch-only retry advances the route without registering an attempt.
		const source = this.db.query<{ attempt_key: string }, [string, string, string]>(`
			SELECT p.attempt_key FROM runtime_attempts a
			JOIN runs r ON r.id=a.run_id
			JOIN operations o ON o.id=a.operation_id AND o.run_id=r.id
			JOIN state s ON s.run_id=r.id AND s.current_node=o.node AND s.round=o.round AND s.fix_iteration=o.fix_iteration
			JOIN graphs g ON g.run_id=r.id
			JOIN events e ON e.run_id=r.id AND e.operation_id=o.id AND e.id=(
				SELECT MAX(id) FROM events WHERE operation_id=o.id AND type IN ('retry','model_fallback','resume'))
			JOIN runtime_attempts p ON p.run_id=r.id AND p.operation_id=o.id AND p.attempt_key=CASE e.type
				WHEN 'resume' THEN json_extract(e.payload_json,'$.previousAttempt.attemptKey')
				ELSE json_extract(e.payload_json,'$.previousAttemptKey') END
			WHERE r.id=? AND o.id=? AND a.attempt_key=? AND r.status='active' AND s.status='active'
			AND r.graph_name='build' AND r.workspace_root IS NULL AND r.dispatch_workspace_root IS NOT NULL
			AND json_extract(g.definition_json,'$.workspaceModel')='projection'
			AND json_type(g.definition_json,'$.adaptiveBuild') IS NULL AND json_type(g.definition_json,'$.review') IS NULL
			AND o.node='implement' AND o.status='running' AND o.read_only=0 AND o.command_json IS NULL
			AND a.superseded_at IS NULL AND a.outcome_json IS NULL AND a.finished_at IS NULL
			AND json_extract(a.identity_json,'$.identity.modelAttempt')=o.model_attempt
			AND json_extract(a.identity_json,'$.identity.transientAttempt')=o.transient_attempts
			AND p.superseded_at IS NOT NULL AND json_extract(p.outcome_json,'$.kind')='interrupted'
			AND p.candidate_id IS NULL AND p.candidate_json IS NULL
			AND ((e.type IN ('retry','resume') AND json_extract(p.identity_json,'$.identity.modelAttempt')=o.model_attempt
				AND json_extract(p.identity_json,'$.identity.transientAttempt')+1=o.transient_attempts)
				OR (e.type='model_fallback' AND json_extract(p.identity_json,'$.identity.modelAttempt')+1=o.model_attempt AND o.transient_attempts=0))
			AND NOT EXISTS (SELECT 1 FROM events WHERE operation_id=o.id AND type='dispatch_claimed'
				AND json_array_length(payload_json,'$.services') IS NOT 0)
		`).get(runId, operationId, replacementAttemptKey);
		if (!source) return null;
		const tree = this.buildTree(runId);
		return tree && tree.branch === undefined ? source.attempt_key : null;
	}

	private launchEvent(operationId: string, type: string) {
		return this.db.query<EventRow, [string,string]>("SELECT * FROM events WHERE operation_id=? AND type=? ORDER BY id DESC LIMIT 1").get(operationId, type);
	}

	dispatchInfo(operation: OperationRow) {
		const event = this.launchEvent(operation.id, "dispatch_claimed");
		const last: { modelAttempt: number; transientAttempt: number; services: string[] } | undefined = event && JSON.parse(event.payload_json);
		const claimed = last?.modelAttempt === operation.model_attempt && last.transientAttempt === operation.transient_attempts;
		const waiting = operation.retry_not_before !== null && !(Date.parse(operation.retry_not_before) <= this.now().getTime());
		return { claimed, waiting, services: last?.services ?? [] };
	}

	authorizedSuccessors(runId: string, session: string): string[] {
		const run = this.getRun(runId);
		if (!session || run.supervisor_session_id !== session || run.status !== "active") return [];
		return this.operations(runId, true).filter(op => op.status === "pending" && !op.model_attempt && !op.transient_attempts && !op.retry_not_before && this.launchEvent(op.id, "successor_authorized") && !this.launchEvent(op.id, "dispatch_claimed")).map(op => op.id);
	}

	/** A grant covers one exact retry identity, never an operator retry or a later launch failure. */
	authorizedReplacements(runId: string, session: string): string[] {
		const run = this.getRun(runId);
		if (!session || run.supervisor_session_id !== session || run.status !== "active") return [];
		return this.operations(runId, true).filter(op => {
			if (op.status !== "pending" || !op.retry_not_before) return false;
			const grant = this.launchEvent(op.id, "replacement_authorized");
			const stop = this.launchEvent(op.id, "replacement_blocked");
			if (!grant || (stop && stop.id > grant.id)) return false;
			const info = this.dispatchInfo(op);
			const bound = JSON.parse(grant.payload_json);
			return !info.claimed && !info.waiting && !info.services.length && bound.session === session && bound.modelAttempt === op.model_attempt && bound.transientAttempt === op.transient_attempts;
		}).map(op => op.id);
	}

	blockReplacement(runId: string, operationId: string, session: string): boolean {
		return this.transaction(() => {
			if (!this.authorizedReplacements(runId, session).includes(operationId)) return false;
			this.event({ runId, operationId, type: "replacement_blocked", payload: { session } });
			return true;
		});
	}

	/** Claim immediately before process launch. An uncertain launch is never replayed on restart. */
	claimDispatch(runId: string, operationId: string, modelAttempt: number, transientAttempt: number, services: string[], allowReplacement = false, replacementSession?: string): void {
		this.transaction(() => {
			const op = this.operations(runId, true).find(o => o.id === operationId);
			if (!op || this.getRun(runId).status !== "active" || op.status !== "pending" || op.model_attempt !== modelAttempt || op.transient_attempts !== transientAttempt) throw new Error("stale dispatch");
			const info = this.dispatchInfo(op);
			if (info.claimed || info.waiting) throw new Error("attempt already claimed or retry deadline not reached; reconcile before dispatch");
			if (info.services.some(name => !services.includes(name))) throw new Error("retry missing required host services");
			if (replacementSession !== undefined && (!allowReplacement || services.length || !this.authorizedReplacements(runId, replacementSession).includes(operationId))) throw new Error("stale replacement authorization");
			this.event({ runId, operationId, type: "dispatch_claimed", payload: { modelAttempt, transientAttempt, services, allowReplacement } });
		});
	}

	retainRuntimeContent(bytes: Uint8Array): RuntimeContent {
		return new RuntimeContentStore(this.dbPath).retain(bytes);
	}

	runtimeContentPath(content: RuntimeContent): string {
		return new RuntimeContentStore(this.dbPath).path(content);
	}

	/** The registered runtime attempt for an operation, if any; every public runtime op starts here. */
	runtimeAttemptByOperation(operationId: string): RuntimeAttempt | undefined {
		return this.runtimeAttemptForOperation(operationId);
	}

	private runtimeAttemptForOperation(operationId: string): RuntimeAttempt | undefined {
		const row = this.db.query<{ attempt_key: string }, [string]>("SELECT attempt_key FROM runtime_attempts WHERE operation_id=? AND superseded_at IS NULL").get(operationId);
		return row ? this.runtimeAttempt(row.attempt_key) : undefined;
	}

	/**
	 * The most recent rejected decision for an operation, including superseded attempts: the findings
	 * a retried worker must receive. Derived and read-only; never an input to a gate.
	 */
	latestRejection(operationId: string): { reason: string; decidedAt: string } | null {
		const row = this.db.query<{ reason: string; decided_at: string }, [string]>(
			`SELECT d.reason,d.decided_at FROM runtime_decisions d JOIN runtime_attempts a ON a.attempt_key=d.attempt_key
			 WHERE a.operation_id=? AND d.decision='rejected' ORDER BY d.decided_at DESC,d.rowid DESC LIMIT 1`,
		).get(operationId);
		return row ? { reason: row.reason, decidedAt: row.decided_at } : null;
	}
	/**
	 * Queues supervisor guidance for the operation's next attempt. The text is recorded byte-exact and
	 * reaches the worker as labelled data beside the frozen task; it never changes the task row, route,
	 * ownership or retry budget. Refused for settled operations, terminal or cancelled runs, and
	 * independent review, whose evidence prompt stays self-contained.
	 */
	recordOperationBrief(input: { runId: string; operationId: string; text: string }): { seq: number; sha256: string } {
		return this.transaction(() => {
			const run = this.getRun(input.runId);
			if (["terminal", "cancelled"].includes(run.status)) throw new Error(`run ${input.runId} is ${run.status}; briefs are refused`);
			if (this.review(input.runId)) throw new Error("independent review takes no briefs");
			const operation = this.getOperation(input.operationId);
			if (operation.run_id !== input.runId) throw new Error(`operation ${input.operationId} does not belong to run ${input.runId}`);
			if (["completed", "cancelled"].includes(operation.status)) throw new Error(`operation ${input.operationId} is ${operation.status}; briefs are refused`);
			if (!input.text.trim()) throw new Error("brief text must not be empty");
			const sha256 = createHash("sha256").update(input.text).digest("hex");
			const seq = (this.db.query<{ next: number }, [string]>("SELECT COALESCE(MAX(seq),0)+1 AS next FROM operation_briefs WHERE operation_id=?").get(input.operationId)?.next) ?? 1;
			this.db.query("INSERT INTO operation_briefs(run_id,operation_id,seq,text,sha256,created_at) VALUES (?,?,?,?,?,?)").run(input.runId, input.operationId, seq, input.text, sha256, this.iso());
			this.event({ runId: input.runId, operationId: input.operationId, type: "operation_brief_recorded", payload: { seq, sha256 } });
			return { seq, sha256 };
		});
	}
	/** Every brief queued for the operation, in recording order; the task assembly carries all of them. */
	operationBriefs(operationId: string): OperationBrief[] {
		return this.db.query<{ seq: number; text: string; sha256: string; created_at: string }, [string]>("SELECT seq,text,sha256,created_at FROM operation_briefs WHERE operation_id=? ORDER BY seq").all(operationId)
			.map(row => ({ seq: row.seq, text: row.text, sha256: row.sha256, createdAt: row.created_at }));
	}

	runtimeAttempt(attemptKey: string): RuntimeAttempt {
		const row = this.db.query<RuntimeAttemptRow, [string]>("SELECT * FROM runtime_attempts WHERE attempt_key=?").get(attemptKey);
		if (!row) throw new Error("unknown runtime attempt");
		const outcome = row.outcome_json === null ? null : parseRuntimeOutcome(JSON.parse(row.outcome_json));
		const candidate = row.candidate_json === null ? null : parseRuntimeCandidate(JSON.parse(row.candidate_json));
		const observation = row.observation_json === null ? null : parseRuntimeObservation(JSON.parse(row.observation_json));
		const decision = this.runtimeDecision(attemptKey);
		const acceptance: RuntimeAttempt["acceptance"] = decision ? decision.decision : candidate && this.getRun(row.run_id).status !== "cancelled" ? "pending" : "unavailable";
		return {
			attemptKey, runId: row.run_id, operationId: row.operation_id, agentId: row.agent_id, processState: outcome?.kind ?? "running", outcome, candidate,
			candidateId: row.candidate_id, observation, decision, cleanup: "pending", acceptance,
			startedAt: row.started_at, finishedAt: row.finished_at, supersededAt: row.superseded_at,
			briefsThroughSeq: row.briefs_through_seq,
		};
	}

	/**
	 * The runs a supervisor session initialized: the ownership the automatic collector reconciles, so a
	 * second session attached to the same database never collects another supervisor's workers.
	 */
	runsForSupervisor(sessionId: string): string[] {
		return this.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE supervisor_session_id=? ORDER BY created_at").all(sessionId).map((row) => row.id);
	}

	/**
	 * The first moment a completion signal was seen for this attempt, kept across every later sweep. The
	 * retry deadline is measured from it, so a crash cannot restart an attempt's retry budget.
	 */
	observeCollectionCandidate(attemptKey: string): CollectionState {
		return this.transaction(() => {
			this.db.query("UPDATE runtime_attempts SET collection_first_seen_at=COALESCE(collection_first_seen_at,?) WHERE attempt_key=?").run(this.iso(), attemptKey);
			return this.collectionState(attemptKey);
		});
	}

	/** Counts one attempted collection, so a retrying sweep stays inside its own bound. */
	countCollectionAttempt(attemptKey: string): CollectionState {
		return this.transaction(() => {
			this.db.query("UPDATE runtime_attempts SET collection_attempts=collection_attempts+1 WHERE attempt_key=?").run(attemptKey);
			return this.collectionState(attemptKey);
		});
	}

	/**
	 * Records that the supervisor has this attempt's outcome in hand, whether the sweep delivered it or the
	 * supervisor collected it itself. First write wins: a repeated delivery cannot re-open a notified attempt.
	 */
	markCollectionNotified(attemptKey: string): CollectionState {
		return this.transaction(() => {
			this.db.query("UPDATE runtime_attempts SET collection_notified_at=COALESCE(collection_notified_at,?) WHERE attempt_key=?").run(this.iso(), attemptKey);
			return this.collectionState(attemptKey);
		});
	}

	markRunCollectionNotified(runId: string): number {
		return this.transaction(() => {
			this.db.query("UPDATE runtime_attempts SET collection_notified_at=COALESCE(collection_notified_at,?) WHERE run_id=? AND collection_notified_at IS NULL").run(this.iso(), runId);
			return Number(this.db.query<{ changes: number }, []>("SELECT changes() AS changes").get()?.changes ?? 0);
		});
	}

	/** Reconciles leftover pending/running operation rows of a run that is already marked cancelled. */
	reconcileCancelledRunOperations(runId: string, reason: string): number {
		return this.transaction(() => {
			const cancelled = this.db.query("SELECT 1 FROM runs r JOIN state s ON s.run_id=r.id WHERE r.id=? AND r.status='cancelled' AND s.status='cancelled'").get(runId);
			if (!cancelled) throw new Error(`refusing to reconcile run ${runId}: cancellation not current`);
			const now = this.iso();
			const running = this.db.query<{ id: string; agent_id: string | null }, [string]>(
				"SELECT id,agent_id FROM operations WHERE run_id=? AND status IN ('pending','running')"
			).all(runId);
			for (const operation of running) {
				this.db.query("UPDATE operations SET status='cancelled',last_error=COALESCE(last_error,?),finished_at=COALESCE(finished_at,?) WHERE id=?").run(reason, now, operation.id);
				if (operation.agent_id) this.db.query("UPDATE agents SET status='cancelled',last_activity_at=? WHERE id=? AND run_id=? AND status='running'").run(now, operation.agent_id, runId);
			}
			this.db.query("UPDATE runtime_attempts SET collection_notified_at=COALESCE(collection_notified_at,?) WHERE run_id=? AND collection_notified_at IS NULL").run(now, runId);
			return running.length;
		});
	}

	/**
	 * Records that automatic collection gave up on this attempt, with the reason. The attempt is not settled:
	 * its outcome stays open so `op=collect` can still capture whatever the worker left. First write wins.
	 */
	recordCollectionFailure(attemptKey: string, reason: string): CollectionState {
		return this.transaction(() => {
			this.db.query("UPDATE runtime_attempts SET collection_failed_at=COALESCE(collection_failed_at,?), collection_failure=COALESCE(collection_failure,?) WHERE attempt_key=?").run(this.iso(), reason, attemptKey);
			return this.collectionState(attemptKey);
		});
	}

	/** The collector's record for one attempt: how to read an attempt's automatic collection without changing it. */
	collectionState(attemptKey: string): CollectionState {
		const row = this.db.query<{ collection_first_seen_at: string | null; collection_attempts: number; collection_notified_at: string | null; collection_failed_at: string | null; collection_failure: string | null }, [string]>(
			"SELECT collection_first_seen_at,collection_attempts,collection_notified_at,collection_failed_at,collection_failure FROM runtime_attempts WHERE attempt_key=?",
		).get(attemptKey);
		if (!row) throw new Error("unknown runtime attempt");
		return { firstSeenAt: row.collection_first_seen_at, attempts: row.collection_attempts, notifiedAt: row.collection_notified_at, failedAt: row.collection_failed_at, failure: row.collection_failure };
	}

	/**
	 * Attempts of these runs the owning supervisor has not been told about yet: captured ones, and ones whose
	 * collection gave up. This is what a crash between capture and delivery leaves behind, what a rejected
	 * wake-up leaves behind, and what a reattached supervisor replays.
	 * A superseded attempt is not pending: its replacement owns the outcome from then on.
	 */
	pendingCollectionNotifications(runIds: readonly string[]): CollectionNotificationTarget[] {
		if (!runIds.length) return [];
		const placeholders = runIds.map(() => "?").join(",");
		return this.db.query<{ run_id: string; operation_id: string; attempt_key: string; agent_name: string | null }, string[]>(
			`SELECT a.run_id,a.operation_id,a.attempt_key,g.name AS agent_name
			 FROM runtime_attempts a
			 LEFT JOIN agents g ON g.id=a.agent_id
			 WHERE a.run_id IN (${placeholders}) AND (a.outcome_json IS NOT NULL OR a.collection_failed_at IS NOT NULL) AND a.superseded_at IS NULL AND a.collection_notified_at IS NULL AND EXISTS (SELECT 1 FROM runs r WHERE r.id=a.run_id AND r.status != 'cancelled') AND NOT EXISTS (SELECT 1 FROM runtime_decisions d WHERE d.attempt_key=a.attempt_key)
			 ORDER BY a.started_at,a.attempt_key`,
		).all(...runIds).map((row) => ({ runId: row.run_id, operationId: row.operation_id, attemptKey: row.attempt_key, agentName: row.agent_name }));
	}

	/** Read under the same write lock as the notification or claim. Failure can leave the operation failed. */
	private parkedTarget(key: string) {
		return this.db.query<{ owner: string | null; settled: number }, [string]>(`
			SELECT r.supervisor_session_id AS owner, a.outcome_json IS NOT NULL AS settled
			FROM runtime_attempts a JOIN runs r ON r.id=a.run_id
			JOIN operations o ON o.id=a.operation_id AND o.run_id=r.id AND o.agent_id=a.agent_id
			JOIN state s ON s.run_id=r.id AND s.current_node=o.node AND s.round=o.round AND s.fix_iteration=o.fix_iteration
			JOIN agents g ON g.id=a.agent_id AND g.run_id=r.id AND g.acpx_attempt_key=a.attempt_key
			WHERE a.attempt_key=? AND a.superseded_at IS NULL AND a.collection_notified_at IS NULL
			AND r.status IN ('awaiting_user','blocked','deferred')
			AND (o.status='running' OR (o.status='failed' AND json_extract(a.outcome_json,'$.kind')='failed'))
			AND (a.outcome_json IS NOT NULL OR a.collection_failed_at IS NOT NULL)
			AND NOT EXISTS (SELECT 1 FROM runtime_decisions WHERE attempt_key=a.attempt_key)
		`).get(key);
	}

	markParkedCaptureNotice(key: string): boolean {
		return this.transaction(() => {
			if (this.parkedTarget(key)?.settled !== 0) return false;
			return !!this.db.query(`INSERT INTO parked_capture_notices(attempt_key) VALUES (?)
				ON CONFLICT DO NOTHING RETURNING attempt_key`).get(key);
		});
	}

	parkedAdvice(key: string): ParkedAdvice | null {
		const row = this.db.query<ParkedAdvice, [string]>(`SELECT state, claim_id AS claimId, reason_code AS reason
			FROM parked_advice WHERE attempt_key=?`).get(key);
		return row ? { ...row } : null;
	}

	/** Only creation warrants a local notice. Recovery of a dead sender never creates another notice. */
	ensureParkedAdvice(key: string, session: string | null): boolean {
		return this.transaction(() => {
			const target = this.parkedTarget(key);
			if (!target?.settled || target.owner !== session) return false;
			const inserted = this.db.query(`INSERT INTO parked_advice(attempt_key,state,updated_at) VALUES (?,'pending',?)
				ON CONFLICT DO NOTHING RETURNING attempt_key`).get(key, this.iso());
			if (inserted) return true;
			const holder = this.db.query<{ holder_pid: number; claim_id: string; state: "claimed" | "started" }, [string]>(`
				SELECT holder_pid,claim_id,state FROM parked_advice WHERE attempt_key=? AND state IN ('claimed','started')
				AND holder_pid>0 AND claim_id IS NOT NULL`).get(key);
			if (!holder) return false;
			try { process.kill(holder.holder_pid, 0); } catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) return false;
				if (holder.state === "claimed") this.recordAdviceEvent(key, holder.claim_id, "release");
				else this.recordAdviceEvent(key, holder.claim_id, "unavailable", "interrupted");
			}
			return false;
		});
	}

	claimParkedAdvice(key: string, session: string | null, claimId: string): boolean {
		return this.transaction(() => {
			const target = this.parkedTarget(key);
			if (!claimId.trim() || !target?.settled || target.owner !== session) return false;
			return !!this.db.query(`UPDATE parked_advice SET state='claimed',claim_id=?,holder_pid=?,updated_at=?
				WHERE attempt_key=? AND state='pending' RETURNING attempt_key`).get(claimId, process.pid, this.iso(), key);
		});
	}

	recordAdviceEvent(key: string, claimId: string, event: AdviceEvent, reason?: AdviceReason): boolean {
		const now = this.iso();
		const match = "WHERE attempt_key=? AND claim_id=?";
		switch (event) {
			case "started":
				return !!this.db.query(`UPDATE parked_advice SET state='started',started_at=?,updated_at=?
					${match} AND state='claimed' RETURNING attempt_key`).get(now, now, key, claimId);
			case "answered":
				return !!this.db.query(`UPDATE parked_advice SET state='answered',answered_at=?,updated_at=?,holder_pid=NULL
					${match} AND state='started' RETURNING attempt_key`).get(now, now, key, claimId);
			case "release":
				return !!this.db.query(`UPDATE parked_advice SET state='pending',claim_id=NULL,holder_pid=NULL,updated_at=?
					${match} AND state='claimed' RETURNING attempt_key`).get(now, key, claimId);
			case "unavailable":
				return !!this.db.query(`UPDATE parked_advice SET state='unavailable',reason_code=?,updated_at=?,holder_pid=NULL
					${match} AND state IN ('claimed','started') RETURNING attempt_key`).get(reason ?? "interrupted", now, key, claimId);
		}
	}

	private runtimeDecision(attemptKey: string): RuntimeDecision | null {
		const row = this.db.query<RuntimeDecisionRow, [string]>("SELECT * FROM runtime_decisions WHERE attempt_key=?").get(attemptKey);
		if (!row) return null;
		return { decision: parseRuntimeDecisionKind(row.decision), reason: row.reason, verdict: row.verdict, integrationId: row.integration_id, decidedAt: row.decided_at };
	}

	/**
	 * A derived, reconstructible view of a runtime-v1 run: every attempt with its identity, outcome,
	 * candidate references, observation, decision and supersession, plus the event ledger. It reads
	 * only; it cannot invalidate a candidate, settle an operation or advance a graph, and it is not
	 * consulted by any gate.
	 */
	runtimeLedger(runId: string): OperatorRuntimeLedger {
		const run = this.getRun(runId);
		const state = this.getState(runId);
		const policy = this.policy(runId);
		const operations = this.operations(runId).map((operation) => {
			const attempts = this.db.query<{ attempt_key: string; identity_json: string }, [string]>("SELECT attempt_key,identity_json FROM runtime_attempts WHERE operation_id=? ORDER BY started_at,attempt_key").all(operation.id)
				.map((row) => {
					const attempt = this.runtimeAttempt(row.attempt_key);
					const registered: unknown = JSON.parse(row.identity_json);
					const identity = isRecordValue(registered) && isRecordValue(registered.identity) ? registered.identity : {};
					return {
						attemptKey: attempt.attemptKey, modelAttempt: numberOr(identity.modelAttempt), transientAttempt: numberOr(identity.transientAttempt), selectedModel: stringOr(identity.selectedModel), agent: stringOr(identity.agent),
						agentId: attempt.agentId, startedAt: attempt.startedAt, finishedAt: attempt.finishedAt, supersededAt: attempt.supersededAt,
						processState: attempt.processState, outcome: attempt.outcome, candidateId: attempt.candidateId, candidateKind: attempt.candidate?.kind ?? null, checkpoint: attempt.candidate?.kind === "operational" ? attempt.candidate.checkpoint : null,
						contents: attempt.candidate ? candidateContents(attempt.candidate).map((content) => ({ digest: content.sha256, bytes: content.bytes })) : [],
						observation: attempt.observation, acceptance: attempt.acceptance, decision: attempt.decision,
					};
				});
			return { operationId: operation.id, node: operation.node, round: operation.round, fixIteration: operation.fix_iteration, status: operation.status, modelAttempt: operation.model_attempt, transientAttempts: operation.transient_attempts, selectedModel: operation.selected_model, classifierReason: operation.classifier_reason, retryReason: operation.retry_reason, fallbackReason: operation.fallback_reason, lastError: operation.last_error, retryNotBefore: operation.retry_not_before, attempts };
		});
		const events = this.events(runId, 10_000).map((event) => ({ id: event.id, ts: event.ts, type: event.type, node: event.node, operationId: event.operation_id, agentId: event.agent_id, verdict: event.verdict, payload: JSON.parse(event.payload_json) as unknown }));
		return { schemaVersion: 1, derived: true, derivedAt: this.iso(), runId, story: run.story, graph: run.graph_name, task: run.task, resultContract: "runtime-v1", status: state.status, currentNode: state.currentNode, round: state.round, fixIteration: state.fixIteration, policyDigest: policy.digest, inputs: this.runInputs(runId), operations, events };
	}

	/** Operator-only provenance; the worker projection explicitly drops source paths. */
	runInputs(runId: string): RunInput[] {
		return parseRunInputs(JSON.parse(this.getRun(runId).inputs_json));
	}

	workerRuntimeLedger(runId: string): RuntimeLedger {
		const ledger = this.runtimeLedger(runId);
		return { ...ledger, inputs: this.runInputs(runId).map(({ name, sha256, bytes }) => ({ name, sha256, bytes })) };
	}

	/** Registers the operation's active attempt; a replacement registers only with the identity retryRuntimeAttempt froze. */
	beginRuntimeAttempt(input: RuntimeAttemptInput): RuntimeAttempt {
		return this.transaction(() => {
			const identity = createAcpxAttemptIdentity({
				runId: input.identity.runId, operationId: input.identity.operationId, role: input.identity.role,
				modelAttempt: input.identity.modelAttempt, transientAttempt: input.identity.transientAttempt,
				selectedModel: input.identity.selectedModel, agent: input.identity.agent, presentation: input.identity.presentation,
			});
			if (canonical(identity) !== canonical(input.identity)) throw new Error("runtime attempt identity mismatch");
			const run = this.getRun(identity.runId);
			if (run.status !== "active") throw new Error(`run is ${run.status}`);
			const operation = this.getOperation(identity.operationId);
			const state = this.getState(run.id);
			if (operation.run_id !== run.id || operation.node !== state.currentNode || operation.round !== state.round || operation.fix_iteration !== state.fixIteration) throw new Error("stale runtime operation");
			if (!input.sessionId.trim() || (input.requestId !== null && !input.requestId.trim())) throw new Error("runtime session and request identity required");
			if (input.agentId !== undefined) {
				const agent = this.db.query<{ run_id: string }, [string]>("SELECT run_id FROM agents WHERE id=?").get(input.agentId);
				if (!agent || agent.run_id !== run.id) throw new Error("runtime attempt agent does not belong to run");
			}
			if (identity.role !== roleForNode(operation.node) || identity.modelAttempt !== operation.model_attempt || identity.transientAttempt !== operation.transient_attempts) throw new Error("runtime attempt identity conflicts with operation");
			if (selectAcpAgent(identity.selectedModel) !== identity.agent) throw new Error("runtime agent conflicts with selected model");
			const policy = this.policy(run.id);
			if (input.policyDigest !== policy.digest) throw new Error("runtime policy digest mismatch");
			const route = policy.routes.find((route) => route.role === identity.role);
			if (!route || route.chain[identity.modelAttempt] !== identity.selectedModel) throw new Error("runtime model conflicts with frozen policy");
			if (policy.input.kind === "model" && policy.input.model !== identity.selectedModel) throw new Error("runtime model conflicts with exact lock");
			const identityJson = canonical({ identity: input.identity, sessionId: input.sessionId, requestId: input.requestId, policyDigest: input.policyDigest });
			const previous = this.db.query<RuntimeAttemptRow, [string]>("SELECT * FROM runtime_attempts WHERE operation_id=? AND superseded_at IS NULL").get(operation.id);
			if (previous) {
				if (previous.identity_json !== identityJson) throw new Error("conflicting runtime attempt identity");
				if (input.agentId !== undefined && previous.agent_id !== null && previous.agent_id !== input.agentId) throw new Error("conflicting runtime attempt agent");
				if (input.agentId !== undefined && previous.agent_id === null) {
					this.db.query("UPDATE runtime_attempts SET agent_id=? WHERE attempt_key=?").run(input.agentId, previous.attempt_key);
					this.db.query("UPDATE operations SET agent_id=? WHERE id=?").run(input.agentId, operation.id);
				}
				return this.runtimeAttempt(previous.attempt_key);
			}
			if (operation.status !== "pending") throw new Error("runtime operation must be pending");
			const now = this.iso();
			this.db.query("INSERT INTO runtime_attempts(attempt_key,run_id,operation_id,identity_json,started_at,agent_id,briefs_through_seq) VALUES (?,?,?,?,?,?,?)").run(identity.attemptKey, run.id, operation.id, identityJson, now, input.agentId ?? null, input.briefsThroughSeq ?? 0);
			const examinedTree = this.buildTree(run.id);
			if (examinedTree?.branch !== undefined) {
				// The worker examines the branch tip at registration; record it once so verdict staleness is decidable (US-002).
				const tip = execFileSync("git", ["-C", examinedTree.path, "rev-parse", "--verify", "HEAD^{commit}"], { encoding: "utf8", timeout: 10_000 }).trim();
				this.db.query("UPDATE runtime_attempts SET examined_revision=? WHERE attempt_key=?").run(tip, identity.attemptKey);
			}
			this.db.query("UPDATE operations SET status='running',started_at=?,selected_model=?,agent_id=COALESCE(?,agent_id) WHERE id=?").run(now, identity.selectedModel, input.agentId ?? null, operation.id);
			if (input.agentId !== undefined) this.db.query("UPDATE agents SET status='running',policy_digest=?,selected_model=?,model_attempt=?,last_activity_at=? WHERE id=?").run(policy.digest, identity.selectedModel, identity.modelAttempt, now, input.agentId);
			this.event({ runId: run.id, operationId: operation.id, type: "runtime_attempt_registered", payload: { attemptKey: identity.attemptKey } });
			return this.runtimeAttempt(identity.attemptKey);
		});
	}

	/** Commits facts only. No report, ledger, verdict, retry or graph transition is inferred. */
	settleRuntimeAttempt(input: RuntimeSettlementInput): RuntimeAttempt {
		return this.transaction(() => {
			const current = this.runtimeAttempt(input.attemptKey);
			const outcome = parseRuntimeOutcome(input.outcome);
			const candidate = input.candidate === undefined ? null : parseRuntimeCandidate(input.candidate);
			const observation = input.observation === undefined ? null : parseRuntimeObservation(input.observation);
			if (candidate) for (const content of candidateContents(candidate)) new RuntimeContentStore(this.dbPath).verify(content);
			if (observation?.manifest && (!candidate || (candidate.kind !== "coding" && candidate.kind !== "operational") || !candidate.artifacts.some((item) => canonical(item) === canonical(observation.manifest)))) throw new Error("observed manifest must be a retained coding or operational artifact");
			if (current.outcome !== null) {
				if (canonical(current.outcome) !== canonical(outcome) || canonical(current.candidate) !== canonical(candidate) || canonical(current.observation) !== canonical(observation)) throw new Error("conflicting runtime settlement");
				return current;
			}
			const candidateId = candidate ? runtimeDigest({ attemptKey: input.attemptKey, candidate }) : null;
			// A notice for an exhausted capture did not deliver this newly recovered outcome.
			this.db.query(`UPDATE runtime_attempts SET outcome_json=?,candidate_json=?,candidate_id=?,observation_json=?,finished_at=?,
				collection_notified_at=CASE WHEN collection_failed_at IS NULL THEN collection_notified_at END
				WHERE attempt_key=? AND outcome_json IS NULL`)
				.run(canonical(outcome), candidate ? canonical(candidate) : null, candidateId, observation ? canonical(observation) : null, this.iso(), input.attemptKey);
			if (outcome.kind === "failed" && !candidate && !current.supersededAt) {
				// last_error belongs to the previous retry's classifier; the current cause lives on the attempt.
				this.db.query("UPDATE operations SET status='failed' WHERE id=? AND status='running'").run(current.operationId);
			}
			if (current.agentId) this.db.query("UPDATE agents SET status=?,last_activity_at=? WHERE id=?").run(outcome.kind === "exited" ? "completed" : outcome.kind === "cancelled" ? "cancelled" : "failed", this.iso(), current.agentId);
			// Capture once, before collection discards the attempt directory. A missing pin blocks replay, not settlement.
			const replayPin = !candidate && (outcome.kind === 'failed' || outcome.kind === 'interrupted')
				? captureReplayPin(this, input.attemptKey) : undefined;
			this.event({ runId: current.runId, operationId: current.operationId, type: "runtime_attempt_settled", payload: { attemptKey: input.attemptKey, processState: outcome.kind, candidateId, ...(replayPin ? {replayPin} : {}) } });
			return this.runtimeAttempt(input.attemptKey);
		});
	}

	/** Reserves a checkpoint for a retained coding candidate; never applies or accepts it. */
	prepareRuntimeIntegration(attemptKey: string, manifestReference: RuntimeContent, overrideReason?: string): IntegrationStatus {
		return this.prepareIntegration(attemptKey, manifestReference, false, overrideReason);
	}

	/**
	 * The sibling operations of this attempt's own node, round and fix iteration whose worker is still live.
	 *
	 * Integrating writes into the shared workspace, and a live worker's settlement audit compares its overlay
	 * against that same tree: a file the integration wrote is a change that worker does not own, which its
	 * audit refuses permanently. The window is exactly "dispatched and not yet settled". A sibling that has
	 * already settled has run its audit and cannot be harmed, even though its operation stays `running` until
	 * `op=decide`; a sibling not yet dispatched will build its overlay from the integrated tree, so the file
	 * is part of its base rather than an unowned change.
	 */
	liveSiblingOperations(operationId: string): OperationRow[] {
		const operation = this.getOperation(operationId);
		return this.db
			.query<OperationRow, [string, string, number, number, string]>(
				`SELECT operations.* FROM operations
					JOIN runtime_attempts ON runtime_attempts.operation_id = operations.id
					WHERE operations.run_id=? AND operations.node=? AND operations.round=? AND operations.fix_iteration=?
						AND operations.status='running' AND operations.id!=?
						AND runtime_attempts.outcome_json IS NULL AND runtime_attempts.superseded_at IS NULL
					ORDER BY operations.created_at, operations.id`,
			)
			.all(operation.run_id, operation.node, operation.round, operation.fix_iteration, operation.id);
	}

	/** Only a rollback may touch a superseded attempt's integration: the historical recovery route after replacement. */
	/** Records the branch tip a dispatched attempt examines; write-once until settlement (branch-model runs). */
	recordExaminedRevision(attemptKey: string, revision: string): void {
		this.transaction(() => {
			const row = this.db.query<{ run_id: string; outcome_json: string | null; examined_revision: string | null }, [string]>("SELECT run_id,outcome_json,examined_revision FROM runtime_attempts WHERE attempt_key=?").get(attemptKey);
			if (!row) throw new Error("runtime attempt not registered");
			if (this.buildTree(row.run_id)?.branch === undefined) throw new Error("examined revision applies to branch-model runs only");
			if (row.outcome_json !== null) throw new Error("runtime attempt already settled");
			if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("examined revision must be a full commit hash");
			if (row.examined_revision !== null && row.examined_revision !== revision) throw new Error("examined revision already recorded");
			this.db.query("UPDATE runtime_attempts SET examined_revision=? WHERE attempt_key=?").run(revision, attemptKey);
		});
	}

	/**
	 * The build gates that must cover the published revision, each bound to the revision its own
	 * worker examined. The latest effective accepted decision on the graph path wins, so a
	 * superseded verdict stays readable history without vetoing a fresh passing chain (US-010).
	 */
	gateStatus(runId: string): { tip: string; gates: { node: string; attemptKey: string | null; examinedRevision: string | null; verdict: string | null; state: 'fresh' | 'stale' | 'missing' }[]; blockers: string[] } | null {
		const tree = this.buildTree(runId);
		if (!tree || tree.branch === undefined) return null;
		const tip = execFileSync("git", ["-C", tree.path, "rev-parse", "--verify", "HEAD^{commit}"], { encoding: "utf8", timeout: 10_000 }).trim();
		const gates = (["review", "test", "audit"] as const).map(node => {
			const row = this.db.query<{ attempt_key: string; examined_revision: string | null; verdict: string | null }, [string, string]>(`SELECT a.attempt_key, a.examined_revision, d.verdict
				FROM runtime_attempts a JOIN operations o ON o.id=a.operation_id
				JOIN runtime_decisions d ON d.attempt_key=a.attempt_key AND d.candidate_id=a.candidate_id
				WHERE a.run_id=? AND o.node=? AND a.superseded_at IS NULL AND d.decision='accepted' AND d.verdict IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM runtime_decision_corrections c WHERE c.attempt_key=a.attempt_key)
				ORDER BY o.round DESC, o.fix_iteration DESC, a.started_at DESC LIMIT 1`).get(runId, node);
			const examinedRevision = row?.examined_revision ?? null;
			const state = !row || examinedRevision === null ? 'missing' as const : examinedRevision === tip ? 'fresh' as const : 'stale' as const;
			return { node, attemptKey: row?.attempt_key ?? null, examinedRevision, verdict: row?.verdict ?? null, state };
		});
		const blockers = gates.filter(gate => gate.state !== 'fresh').map(gate => gate.state === 'missing'
			? `${gate.node} gate has ${gate.attemptKey ? 'no recorded examined revision' : 'no accepted verdict'}`
			: `${gate.node} gate examined ${gate.examinedRevision!.slice(0, 12)} but the tip is ${tip.slice(0, 12)}`);
		return { tip, gates, blockers };
	}

	/** Accepted gate verdicts the branch tip has moved past; each needs a fresh gate before publication (US-002). */
	staleVerdicts(runId: string): { attemptKey: string; node: string; examinedRevision: string }[] {
		const tree = this.buildTree(runId);
		if (!tree || tree.branch === undefined) return [];
		const tip = execFileSync("git", ["-C", tree.path, "rev-parse", "--verify", "HEAD^{commit}"], { encoding: "utf8", timeout: 10_000 }).trim();
		return this.db.query<{ attemptKey: string; node: string; examinedRevision: string }, [string, string]>(`SELECT a.attempt_key AS attemptKey, o.node AS node, a.examined_revision AS examinedRevision
			FROM runtime_decisions d JOIN runtime_attempts a ON a.attempt_key=d.attempt_key JOIN operations o ON o.id=a.operation_id
			WHERE a.run_id=? AND d.decision='accepted' AND d.verdict IS NOT NULL AND a.superseded_at IS NULL
			AND a.examined_revision IS NOT NULL AND a.examined_revision != ? AND o.node IN ('review','test','audit','source_search')`).all(runId, tip);
	}

	/** Owned paths of a proposed write overlapping another running writer in the same run; the supervisor serializes those (US-002). */
	parallelWriteOverlap(runId: string, operationId: string, ownedPaths: readonly string[]): string[] {
		const rows = this.db.query<{ owned_paths_json: string }, [string, string]>(`SELECT o.owned_paths_json FROM operations o JOIN runtime_attempts a ON a.operation_id=o.id
			WHERE o.run_id=? AND o.id!=? AND o.node='implement' AND o.status='running' AND a.superseded_at IS NULL AND a.finished_at IS NULL`).all(runId, operationId);
		const other = rows.flatMap(row => JSON.parse(row.owned_paths_json) as string[]);
		const norm = (path: string) => path.replace(/\/+$/, "");
		return ownedPaths.map(norm).filter(path => other.some(item => { const owned = norm(item); return owned === path || owned.startsWith(`${path}/`) || path.startsWith(`${owned}/`); }));
	}

	private prepareIntegration(attemptKey: string, manifestReference: RuntimeContent, historicalRollback: boolean, overrideReason?: string): IntegrationStatus {
		const attempt = this.runtimeAttempt(attemptKey);
		if (!historicalRollback) this.verifyCodingScope(this.getOperation(attempt.operationId));
		if (attempt.supersededAt && !historicalRollback) throw new Error("integration refused: the attempt was superseded by a replacement; only rollback remains available");
		const override = overrideReason?.trim();
		if (overrideReason !== undefined && !override) throw new Error("an integration override requires a reason");
		const candidate = attempt.candidate;
		if (!attempt.outcome || !candidate || (candidate.kind !== "coding" && candidate.kind !== "operational") || !attempt.candidateId) throw new Error("integration requires a settled coding or operational candidate");
		// Only the act of creating an integration writes into the shared workspace, so that is what the guard
		// covers: re-reading one that already exists stays idempotent, and a rollback restores the workspace
		// rather than writing a candidate into it, which makes it the recovery route out of this state.
		if (!historicalRollback && !override && !this.outstandingIntegrationFor(attempt.candidateId)) {
			const live = this.liveSiblingOperations(attempt.operationId);
			if (live.length) {
				throw new Error(
					`integration refused: ${live.length} sibling operation(s) of this node and round still have a live worker (${live.map((item) => item.id).join(", ")}); ` +
					"integrating now writes into the workspace their settlement audits read, which fails them permanently as unowned changes; " +
					"collect them first, or supply an override reason if you know they are dead",
				);
			}
		}
		if (!candidate.artifacts.some((item) => canonical(item) === canonical(manifestReference))) throw new Error("candidate does not retain this staging manifest");
		const content = new RuntimeContentStore(this.dbPath);
		const manifest = parseRuntimeStagingManifest(JSON.parse(content.read(manifestReference, 16 * 1024 * 1024).toString("utf8")));
		if (manifest.attemptKey !== attemptKey || manifest.baseRevision !== candidate.baseRevision || manifest.readOnly) throw new Error("staging manifest conflicts with candidate identity");
		if (this.unboundBuild(attempt.runId)) throw new Error('no pinned Git root for build');
		const tree = this.buildTree(attempt.runId);
		const baseBinding = tree && (tree.branch === undefined ? manifest.baseRevision === tree.revision : isBranchDescendant(tree, manifest.baseRevision));
		if (tree && (!manifest.vmRepository || manifest.workspace !== tree.path || !baseBinding || openBuildTree(tree) !== tree.path)) throw new Error('build staging binding changed');
		if (realpathSync(manifest.workspace) !== manifest.workspace) throw new Error("staging workspace identity changed");
		for (const change of manifest.changes) {
			if (change.after && !candidate.artifacts.some((item) => canonical(item) === canonical(change.after))) throw new Error("candidate does not retain staged file");
		}
		const journal = new RuntimeIntegration(this.dbPath);
		try {
			return journal.prepare({ vmRepository: manifest.vmRepository, workspace: manifest.workspace, baseRevision: manifest.baseRevision, candidateId: attempt.candidateId, ownedPaths: manifest.ownedPaths, changes: manifest.changes, gitChecks: candidate.kind === "coding" && this.getRun(attempt.runId).workspace_root === null, branchModel: tree?.branch !== undefined ? true : undefined, overrideReason: override ?? null }, () => {
				const run = this.getRun(attempt.runId);
				const operation = this.getOperation(attempt.operationId);
				// Rollback restores the workspace and writes no candidate into it: like undo, it stays available
				// whatever the run or graph has done since, because an approved retry on a parked run demands it
				// first and is the only transition that reactivates the run. Apply keeps every guard.
				if (!historicalRollback && (run.status !== "active" || operation.status === "cancelled")) throw new Error(`runtime integration unavailable: ${run.status === "active" ? operation.status : run.status}`);
				const state = this.getState(run.id);
				const current = this.runtimeAttempt(attemptKey);
				if (current.candidateId !== attempt.candidateId) throw new Error("stale integration candidate");
				if (!historicalRollback && (operation.node !== state.currentNode || operation.round !== state.round || operation.fix_iteration !== state.fixIteration)) throw new Error("stale integration candidate");
				if (current.supersededAt && !historicalRollback) throw new Error("integration refused: the attempt was superseded during preparation");
				for (const reference of candidateContents(candidate)) content.verify(reference);
			});
		} finally { journal.close(); }
	}

	/**
	 * Undoes a placement made without Git checks after it was applied, whatever the graph or the run has
	 * done since: undoing is the operator's decision, and its point is to be available after the run
	 * moved on. Returns null when the candidate has no applied placement, so the caller falls back to the
	 * ordinary rollback. Changes no graph state and records `integration_undone`.
	 */
	undoRuntimeIntegration(attemptKey: string, manifestReference: RuntimeContent): IntegrationStatus | null {
		const attempt = this.runtimeAttempt(attemptKey);
		const candidate = attempt.candidate;
		if (!candidate || (candidate.kind !== "coding" && candidate.kind !== "operational") || !attempt.candidateId) return null;
		if (!candidate.artifacts.some((item) => canonical(item) === canonical(manifestReference))) throw new Error("candidate does not retain this staging manifest");
		const content = new RuntimeContentStore(this.dbPath);
		const staging = parseRuntimeStagingManifest(JSON.parse(content.read(manifestReference, 16 * 1024 * 1024).toString("utf8")));
		const journal = new RuntimeIntegration(this.dbPath);
		try {
			const found = journal.forCandidate(staging.workspace, attempt.candidateId);
			if (!found || found.state !== "applied") return null;
			for (const reference of candidateContents(candidate)) content.verify(reference);
			const tree = this.buildTree(attempt.runId);
			// The impossible rollback is refused here, before the journal or the checkout moves: an
			// earlier acceptance is still covered by a later one (US-009).
			const plan = tree?.branch !== undefined
				? planBranchRollback(tree, attempt.runId, attempt.candidateId, attemptKey, staging.changes)
				: null;
			if (plan) this.recordRollbackIntent(found.id, attempt.runId, attempt.candidateId, attemptKey, plan, manifestReference);
			let status: IntegrationStatus;
			try {
				status = journal.undo(found.id);
			} catch (error) {
				if (plan) this.parkRollbackIntent(found.id, error instanceof Error ? error.message : String(error));
				throw error;
			}
			if (tree?.branch !== undefined && attempt.candidateId) {
				undoBranchAcceptance(tree, attempt.runId, attempt.candidateId, attemptKey, staging.changes, plan ?? undefined);
				if (plan) this.completeRollbackIntent(found.id);
			}
			this.transaction(() => this.event({ runId: attempt.runId, type: "integration_undone", operationId: attempt.operationId, payload: { integrationId: found.id, attemptKey, state: status.state } }));
			return status;
		} finally { journal.close(); }
	}

	/** Applies a prepared candidate integration to completion, or rolls it back; each file step is journaled. */
	applyRuntimeIntegration(attemptKey: string, manifest: RuntimeContent, direction: "apply" | "rollback" = "apply", overrideReason?: string): IntegrationStatus {
		if (direction === "rollback") {
			const undone = this.undoRuntimeIntegration(attemptKey, manifest);
			if (undone) return undone;
		}
		const prepared = this.prepareIntegration(attemptKey, manifest, direction === "rollback", overrideReason);
		const journal = new RuntimeIntegration(this.dbPath);
		try {
			const status = direction === "apply" ? journal.apply(prepared.id) : journal.rollback(prepared.id);
			if (direction === "apply" && status.state === "applied") {
				const attempt = this.runtimeAttempt(attemptKey);
				const tree = this.buildTree(attempt.runId);
				if (tree?.branch !== undefined) {
					if (!attempt.candidateId) throw new Error('acceptance commit requires a settled candidate');
					// The commit carries exactly the applied manifest's approved outputs, never whatever else
					// the worktree happens to hold (US-007).
					const applied = parseRuntimeStagingManifest(JSON.parse(new RuntimeContentStore(this.dbPath).read(manifest, 16 * 1024 * 1024).toString('utf8')));
					const commit = commitBranchAcceptance(tree, attempt.runId, attempt.candidateId, attemptKey, applied.changes);
					// The decision is authorized by this binding, never by the journal row alone: a commit
					// that failed leaves the placement applied and the acceptance unproved (US-008).
					this.db.query(`INSERT INTO branch_acceptances(integration_id,run_id,candidate_id,attempt_key,commit_oid,manifest_sha256,created_at) VALUES (?,?,?,?,?,?,?)
						ON CONFLICT(integration_id) DO UPDATE SET commit_oid=excluded.commit_oid, manifest_sha256=excluded.manifest_sha256`)
						.run(status.id, attempt.runId, attempt.candidateId, attemptKey, commit, manifest.sha256, this.iso());
				}
			}
			return status;
		}
		finally { journal.close(); }
	}

	/**
	 * A branch acceptance is authorized only by a recorded commit proof that still sits on the run
	 * branch. An applied journal row alone proves placement, never the accepted delta (US-008).
	 */
	private assertBranchAcceptanceProof(runId: string, candidateId: string, attemptKey: string, integrationId: string): void {
		const tree = this.buildTree(runId);
		if (tree?.branch === undefined) return;
		const proof = this.db.query<{ candidate_id: string; attempt_key: string; commit_oid: string }, [string]>(
			"SELECT candidate_id,attempt_key,commit_oid FROM branch_acceptances WHERE integration_id=?",
		).get(integrationId);
		if (!proof || proof.candidate_id !== candidateId || proof.attempt_key !== attemptKey) throw new Error("branch acceptance requires a recorded acceptance commit proof; retry op=integrate for this candidate");
		if (!acceptanceCommitReachable(tree, proof.commit_oid)) throw new Error(`acceptance commit proof ${proof.commit_oid} is no longer on the run branch; retry op=integrate for this candidate`);
	}

	/** An integration that has touched or reserved the workspace for this candidate and has not been rolled back. */
	private outstandingIntegrationFor(candidateId: string): IntegrationStatus | null {
		if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_integrations'").get()) return null;
		const row = this.db.query<{ id: string; state: IntegrationStatus["state"]; direction: IntegrationStatus["direction"]; error: string | null; override_reason: string | null }, [string]>(
			"SELECT id,state,direction,error,override_reason FROM runtime_integrations WHERE json_extract(manifest_json,'$.candidateId')=? AND state IN ('prepared','applying','applied','needs_reconciliation')",
		).get(candidateId);
		return row ? { id: row.id, state: row.state, direction: row.direction, error: row.error, overrideReason: row.override_reason } : null;
	}

	private integrationStatusFor(workspace: string, candidateId: string): IntegrationStatus | null {
		// The journal creates its own table on first use; before that nothing can have been prepared.
		if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_integrations'").get()) return null;
		const row = this.db.query<{ id: string; state: IntegrationStatus["state"]; direction: IntegrationStatus["direction"]; error: string | null; override_reason: string | null }, [string, string]>(
			"SELECT id,state,direction,error,override_reason FROM runtime_integrations WHERE workspace=? AND json_extract(manifest_json,'$.candidateId')=?",
		).get(workspace, candidateId);
		return row ? { id: row.id, state: row.state, direction: row.direction, error: row.error, overrideReason: row.override_reason } : null;
	}

	/**
	 * Records the caller's explicit acceptance or rejection of a settled candidate. Acceptance completes the
	 * operation through the same join and transition logic as legacy completion; rejection parks the run for
	 * the user with the candidate retained. Duplicate identical decisions return the recorded outcome.
	 */
	decideRuntimeCandidate(input: RuntimeDecisionInput): RuntimeDecisionResult {
		return this.transaction(() => {
			const decision = parseRuntimeDecisionKind(input.decision);
			const reason = input.reason.trim();
			if (!reason) throw new Error("runtime decision requires a reason");
			const attempt = this.runtimeAttempt(input.attemptKey);
			const verdict = input.verdict?.trim().toUpperCase() || null;
			const review = this.review(attempt.runId);
			if (review && decision === "accepted") {
				this.checkReview(attempt.runId);
				const answer = attempt.candidate?.answer;
				if (!answer) throw new Error("review requires retained evidence");
				const lines = new RuntimeContentStore(this.dbPath).read(answer, 16 * 1024 * 1024).toString().trim().split(/\r?\n/).map(line => line.trim());
				if (lines.filter(line => line.startsWith("REVISION:")).length !== 1 || !lines.includes(`REVISION: ${review.revision}`) || lines.filter(line => line.startsWith("VERDICT:")).length !== 1 || lines.at(-1) !== `VERDICT: ${verdict}`) throw new Error("missing or conflicting revision or verdict evidence");
			}
			const reviewing = this.getOperation(attempt.operationId).node === 'review';
			if (reviewing) this.reviewPolicy(attempt.runId);
			const report = reviewing && decision === 'accepted' ? this.checkedReview(attempt) : undefined;
			if (report && attempt.decision && report.verdict !== verdict) throw new Error('conflicting runtime decision');
			const result = () => ({ attempt: this.runtimeAttempt(input.attemptKey), state: this.getState(attempt.runId), operation: this.getOperation(attempt.operationId) });
			let payload = input.payload;
			if (decision === 'accepted' && this.getOperation(attempt.operationId).node === 'thinker_plan') {
				const automatic = frozenDecision(this.db,attempt.runId);
				if (automatic?.sealed) payload = acceptedPayload(automatic,this.previewAutomaticPlan(input.attemptKey)!,payload);
				if (this.v1Specifications(attempt.runId) && canonical(this.previewV1(input.attemptKey).payload) !== canonical(payload ?? {})) throw new Error('SPEC_BINDING_STALE');
				if (this.ordinaryMarked(attempt.runId)) {
					const plan = this.previewOrdinary(input.attemptKey);
					if (canonical(payload ?? {}) !== canonical({slices:plan.slices,digest:plan.digest})) throw new Error('SPEC_BINDING_STALE');
				}
			}
			if (decision === 'accepted') this.verifyCodingScope(this.getOperation(attempt.operationId));
			if (attempt.decision) {
				if (attempt.decision.decision !== decision || attempt.decision.reason !== reason || attempt.decision.verdict !== verdict) throw new Error("conflicting runtime decision");
				return result();
			}
			if (attempt.supersededAt) throw new Error("runtime decision refused: the attempt was superseded by a replacement");
			if (!attempt.outcome || !attempt.candidate || !attempt.candidateId) throw new Error("runtime decision requires a settled candidate");
			const run = this.getRun(attempt.runId);
			if (run.status !== "active") throw new Error(`run is ${run.status}`);
			const state = this.getState(run.id);
			const operation = this.getOperation(attempt.operationId);
			if (operation.node !== state.currentNode || operation.round !== state.round || operation.fix_iteration !== state.fixIteration) throw new Error("operation is stale for current graph state");
			if (operation.status !== "running") throw new Error(`cannot decide operation from ${operation.status}`);
			this.assertDecisionVerdict(run.id, operation, decision, verdict, attempt.candidateId);
			if (report && report.verdict !== verdict) throw new Error('[review_report] caller verdict conflicts with retained report');
			const requiredCheckpoint = operation.node === 'source_search' && decision === 'accepted' && verdict === 'DONE'
				? commandPaths(operation).declared : null;
			const observed = attempt.candidate.kind === 'operational' ? attempt.candidate.checkpoint : null;
			if (requiredCheckpoint && observed?.path !== requiredCheckpoint) throw new Error('DONE requires the declared checkpoint');
			let integrationId: string | null = null;
			if (decision === "accepted" && (attempt.candidate.kind === "coding" || attempt.candidate.kind === "operational")) {
				const manifestReference = attempt.observation?.manifest ?? null;
				if (!manifestReference) throw new Error(`${attempt.candidate.kind} acceptance requires the observed staging manifest`);
				const content = new RuntimeContentStore(this.dbPath);
				const manifest = parseRuntimeStagingManifest(JSON.parse(content.read(manifestReference, 16 * 1024 * 1024).toString("utf8")));
				if (manifest.attemptKey !== input.attemptKey || manifest.baseRevision !== attempt.candidate.baseRevision) throw new Error("staging manifest conflicts with candidate identity");
				if (requiredCheckpoint && observed) {
					const file = manifest.changes.find(change => change.path === requiredCheckpoint)?.after;
					if (!file || canonical(file) !== canonical(observed.content)) throw new Error('DONE requires matching staged checkpoint content');
				}
				// Settlement no longer mints such a candidate, but rows written before that change still exist: accepting one
				// would advance the graph on a worker that produced neither an answer nor a change.
				if (!attempt.candidate.answer && !manifest.changes.length) throw new Error("empty candidate: the attempt retained no answer and staged no change; reject it, then resume the operation with a retry");
				if (manifest.changes.length) {
					const status = this.integrationStatusFor(manifest.workspace, attempt.candidateId);
					if (!status || status.state !== "applied") throw new Error(`${attempt.candidate.kind} acceptance requires an applied integration (${status?.state ?? "not prepared"})`);
					this.assertBranchAcceptanceProof(attempt.runId, attempt.candidateId, input.attemptKey, status.id);
					integrationId = status.id;
				}
			}
			if (decision === 'accepted' && (verdict === 'FAIL' || verdict === 'NOT_OK') && ((report && !review) || frozenDecision(this.db,run.id)?.sealed)) {
				const answer = attempt.candidate.answer;
				if (!answer) throw new Error('[adaptive_plan] repair needs retained findings');
				const feedback = new RuntimeContentStore(this.dbPath).read(answer,128 * 1024).toString('utf8');
				if (feedback.trimEnd().split('\n').at(-1)?.trim() !== `VERDICT: ${verdict}`) throw new Error('[adaptive_plan] conflicting findings');
				payload = {...payload,feedback};
			}
			const now = this.iso();
			this.db.query("INSERT INTO runtime_decisions(attempt_key,candidate_id,decision,verdict,reason,integration_id,payload_json,decided_at) VALUES (?,?,?,?,?,?,?,?)")
				.run(input.attemptKey, attempt.candidateId, decision, verdict, reason, integrationId, payload ? canonical(payload) : null, now);
			this.event({ runId: run.id, operationId: operation.id, agentId: attempt.agentId ?? undefined, type: "runtime_candidate_decided", node: operation.node, payload: { attemptKey: input.attemptKey, candidateId: attempt.candidateId, decision, verdict, reason, integrationId, revision: review?.revision } });
			if (decision === "rejected") {
				this.db.query("UPDATE operations SET status='failed',classifier_reason='candidate-rejected',last_error=?,finished_at=? WHERE id=?").run(reason, now, operation.id);
				if (attempt.agentId) this.db.query("UPDATE agents SET status='failed',last_activity_at=? WHERE id=?").run(now, attempt.agentId);
				this.setState(run.id, state.currentNode, state.round, state.fixIteration, "awaiting_user");
				this.event({ runId: run.id, type: "operation_failed", node: operation.node, operationId: operation.id, agentId: attempt.agentId ?? undefined, fromAgent: roleForNode(operation.node), toAgent: "user", replyTo: "user", payload: { classification: "candidate-rejected", error: reason } });
				return result();
			}
			this.completeOperation(state, operation, { verdict: verdict ?? undefined, payload, agentName: undefined, settlingWhileParked: false });
			if (review) this.checkReview(run.id);
			if (input.dispatchSession) {
				if (run.supervisor_session_id !== input.dispatchSession) throw new Error("successor dispatch requires the owning session");
				const advanced = this.getState(run.id);
				if (advanced.status === "active" && advanced.currentNode !== state.currentNode) {
					for (const successor of this.operations(run.id, true)) {
						if (successor.node === 'search' && this.autonomousWorkflow(run.id)?.sourceGrant) continue;
						if (successor.status === "pending" && successor.read_only === 1) this.event({ runId: run.id, operationId: successor.id, type: "successor_authorized", payload: { decision: input.attemptKey } });
					}
				}
			}
			return result();
		});
	}

	/**
	 * A verdict is checked before the decision row, the operation status or the graph advance are
	 * written, so a malformed call is inert: the caller can retype it and nothing has to be undone.
	 * Rejection never needs a verdict because it judges the report, not the implementation, and a
	 * node outside the vocabulary requires none at all.
	 */
	private assertDecisionVerdict(runId: string, operation: OperationRow, decision: RuntimeDecisionKind, verdict: string | null, candidateId: string): void {
		const guidance = verdictGuidance(operation.node, runId, operation.id, candidateId);
		if (!guidance) return;
		const accepted = guidance.choices.map((choice) => `${choice.verdict}: ${choice.effect}`).join(" ");
		if (verdict && !guidance.choices.some((choice) => choice.verdict === verdict)) {
			throw new Error(`runtime decision refused: ${operation.node} takes ${guidance.choices.map((choice) => choice.verdict).join("|")}, not ${verdict}. Nothing was recorded. ${guidance.acceptedCall}. ${accepted}`);
		}
		if (decision === "accepted" && !verdict) {
			throw new Error(`runtime decision requires a verdict at ${operation.node}: accepted takes ${guidance.choices.map((choice) => choice.verdict).join("|")}. Nothing was recorded. ${guidance.acceptedCall}. ${accepted} ${guidance.rejection}`);
		}
	}

	/**
	 * Repairs one shape and only that shape: a run blocked by an accepted decision that carried no
	 * verdict, where the operation is already completed and no successor exists. It appends a
	 * correction beside the original decision and advances through the ordinary transition, so the
	 * fix cap, the round cap and successor creation behave exactly as they do on a first decision.
	 */
	correctRuntimeDecision(input: RuntimeDecisionCorrectionInput): RuntimeDecisionCorrectionResult {
		return this.transaction(() => {
			const reason = input.reason.trim();
			if (!reason) throw new Error("runtime decision correction requires a reason");
			const verdict = input.verdict.trim().toUpperCase();
			if (!verdict) throw new Error("runtime decision correction requires a verdict");
			const run = this.getRun(input.runId);
			if (run.status === "cancelled") throw new Error("runtime decision correction refused: the run is cancelled");
			if (run.status !== "blocked") throw new Error(`runtime decision correction refused: the run is ${run.status}, not blocked`);
			const state = this.getState(run.id);
			const operation = this.getOperation(input.operationId);
			if (operation.run_id !== run.id) throw new Error(`runtime decision correction refused: operation ${operation.id} does not belong to run ${run.id}`);
			if (operation.status !== "completed") throw new Error(`runtime decision correction refused: the operation is ${operation.status}, not completed`);
			if (operation.node !== state.currentNode || operation.round !== state.round || operation.fix_iteration !== state.fixIteration) throw new Error("runtime decision correction refused: the operation is not the run's current operation");
			const attempt = this.runtimeAttemptByOperation(operation.id);
			if (!attempt || !attempt.decision) throw new Error("runtime decision correction refused: the operation has no recorded decision");
			if (attempt.decision.decision !== "accepted") throw new Error("runtime decision correction refused: only an accepted decision can be corrected");
			if (attempt.decision.verdict !== null) throw new Error("runtime decision correction refused: the decision already carries a verdict");
			if (attempt.candidateId !== input.candidateId) throw new Error(`runtime decision correction refused: candidate ${input.candidateId} does not match the decided candidate ${attempt.candidateId ?? "none"}`);
			if (operation.node === 'review' && this.reviewPolicy(run.id) && this.checkedReview(attempt)?.verdict !== verdict) throw new Error('[review_report] manual correction cannot override a bound review decision');
			const guidance = verdictGuidance(operation.node, run.id, operation.id);
			if (!guidance) throw new Error(`runtime decision correction refused: ${operation.node} takes no verdict`);
			if (!guidance.choices.some((choice) => choice.verdict === verdict)) throw new Error(`runtime decision correction refused: ${operation.node} takes ${guidance.choices.map((choice) => choice.verdict).join("|")}, not ${verdict}`);
			const corrected = this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM runtime_decision_corrections WHERE attempt_key=?").get(attempt.attemptKey)?.n ?? 0;
			if (corrected > 0) throw new Error("runtime decision correction refused: this decision was already corrected");
			// A successor means the decision did reach the graph after all, so this is not the stranded
			// shape and the ordinary transitions own it.
			const successors = this.db.query<{ n: number }, [string, number, number, number]>("SELECT COUNT(*) AS n FROM operations WHERE run_id=? AND (round > ? OR (round = ? AND fix_iteration > ?))").get(run.id, operation.round, operation.round, operation.fix_iteration)?.n ?? 0;
			if (successors > 0) throw new Error("runtime decision correction refused: the run already has a successor operation");
			const transition = decideTransition({ ...state, verdict, allComplete: true });
			if (transition.kind === "blocked" && /cap reached/.test(transition.reason)) throw new Error(`runtime decision correction refused: ${transition.reason}`);
			const now = this.iso();
			this.db.query("INSERT INTO runtime_decision_corrections(run_id,operation_id,attempt_key,candidate_id,original_decision,verdict,reason,created_at) VALUES (?,?,?,?,?,?,?,?)").run(run.id, operation.id, attempt.attemptKey, input.candidateId, "accepted", verdict, reason, now);
			this.event({ runId: run.id, operationId: operation.id, agentId: attempt.agentId ?? undefined, type: "runtime_decision_corrected", node: operation.node, payload: { attemptKey: attempt.attemptKey, candidateId: input.candidateId, originalDecision: "accepted", verdict, reason, correctedAt: now } });
			const advanced = this.completeOperation(state, operation, { verdict, payload: undefined, agentName: undefined, settlingWhileParked: false });
			return { correction: { attemptKey: attempt.attemptKey, candidateId: input.candidateId, originalDecision: "accepted", verdict, reason, createdAt: now }, state: advanced.state, operation: advanced.operation };
		});
	}

	/**
	 * Fenced attempt replacement under the frozen policy. Automatic mode classifies the active attempt's own
	 * recorded failure (or a launch failure when no attempt exists) exactly as legacy record does: same-model
	 * budget of three, then the next frozen chain model, then awaiting_user. Approved mode is the operator's
	 * retry from awaiting_user. Neither path decides a candidate or advances the graph.
	 */
	retryRuntimeAttempt(input: RuntimeRetryInput, automatic?: { session: string; attemptKey: string }): RuntimeRetryResult {
		return this.replaceAttempt(input, automatic);
	}

	/** Only the supervisor handling an exited launcher can supply its private preflight directory. */
	retryPreflight(input: RuntimeRetryInput, directory: string): RuntimeRetryResult {
		verifyUnlaunched(this.dbPath, directory, input.runId, input.operationId);
		return this.replaceAttempt(input, undefined, directory);
	}

	private replaceAttempt(input: RuntimeRetryInput, automatic?: { session: string; attemptKey: string }, preflight?: string): RuntimeRetryResult {
		return this.transaction(() => {
			const run = this.getRun(input.runId);
			const operation = this.getOperation(input.operationId);
			if (operation.run_id !== run.id) throw new Error("operation does not belong to run");
			const state = this.getState(run.id);
			if (operation.node !== state.currentNode || operation.round !== state.round || operation.fix_iteration !== state.fixIteration) throw new Error("operation is stale for current graph state");
			const activeRow = this.db.query<{ attempt_key: string }, [string]>("SELECT attempt_key FROM runtime_attempts WHERE operation_id=? AND superseded_at IS NULL").get(operation.id);
			const previous = activeRow ? this.runtimeAttempt(activeRow.attempt_key) : null;
			const now = this.iso();
			const role = roleForNode(operation.node);
			if (automatic) {
				const claim = this.launchEvent(operation.id, "dispatch_claimed");
				const info = this.dispatchInfo(operation);
				if (!automatic.session || automatic.session !== run.supervisor_session_id || !run.dispatch_workspace_root || run.workspace_root || run.graph_name === "operations" || this.review(run.id) || operation.command_json ||
					input.approved || !previous || previous.attemptKey !== automatic.attemptKey || previous.candidate || this.collectionState(previous.attemptKey).notifiedAt ||
					!info.claimed || info.services.length || !claim || JSON.parse(claim.payload_json).allowReplacement !== true) throw new Error("automatic replacement not authorized");
			}
			const result = (retry: RuntimeRetryResult["retry"], classification: string | null, exhausted: boolean): RuntimeRetryResult => {
				// Check the proposed edge before commit. Refusal rolls back the counter, supersession and event together.
				if (retry && operation.node === 'implement') requireReplacement(this, this.getOperation(operation.id));
				if (automatic && retry) this.event({ runId: run.id, operationId: operation.id, type: "replacement_authorized", payload: { ...automatic, modelAttempt: retry.modelAttempt, transientAttempt: retry.attempt } });
				return { state: this.getState(run.id), operation: this.getOperation(operation.id), previousAttempt: previous ? this.runtimeAttempt(previous.attemptKey) : null, classification, retry, exhausted };
			};
			const supersede = () => {
				if (!previous) return;
				this.db.query("UPDATE runtime_attempts SET superseded_at=? WHERE attempt_key=? AND superseded_at IS NULL").run(now, previous.attemptKey);
				this.event({ runId: run.id, operationId: operation.id, agentId: previous.agentId ?? undefined, type: "runtime_attempt_superseded", node: operation.node, payload: { attemptKey: previous.attemptKey, processState: previous.processState } });
			};

			if (input.approved) {
				if (input.error !== undefined) throw new Error("an approved retry carries no failure text");
				// awaiting_user and deferred park a failed operation; an escalated run is blocked with an explicitly blocked operation, and the operator may resume either.
				if (state.status !== "awaiting_user" && state.status !== "deferred" && state.status !== "blocked") throw new Error("run is not awaiting a recovery decision");
				if (state.status === "blocked" && operation.status !== "blocked") throw new Error("recovery requires an explicitly blocked operation");
				if (operation.status !== "failed" && operation.status !== "blocked") throw new Error("operation is not awaiting recovery");
				if (previous && !previous.outcome) throw new Error("runtime attempt is still running");
				if (previous?.candidateId) {
					const outstanding = this.outstandingIntegrationFor(previous.candidateId);
					if (outstanding) throw new Error(`runtime retry refused: the candidate's integration is ${outstanding.state}; roll it back first`);
				}
				supersede();
				const retryReason = input.retryReason?.trim() || "operator-approved-retry";
				// The transient counter advances rather than resetting: attempt keys derive from it, and a
				// superseded key must never be minted twice. The same-model budget is not restored.
				const attempt = operation.transient_attempts + 1;
				this.db.query("UPDATE operations SET status='pending',agent_id=NULL,transient_attempts=?,classifier_reason=NULL,last_error=NULL,retry_reason=?,fallback_reason=NULL,retry_not_before=NULL,started_at=NULL,finished_at=NULL WHERE id=?").run(attempt, retryReason, operation.id);
				const unresolved = this.db.query<CountRow, [string, string, number, number]>(
					// A collected failure is retryable without operator approval until retry policy parks it.
					"SELECT COUNT(*) AS count FROM operations WHERE run_id=? AND node=? AND round=? AND fix_iteration=? AND (status='blocked' OR (status='failed' AND finished_at IS NOT NULL))",
				).get(run.id, operation.node, operation.round, operation.fix_iteration);
				this.setState(run.id, operation.node, operation.round, operation.fix_iteration, unresolved?.count ? "awaiting_user" : "active");
				this.event({ runId: run.id, type: "resume", node: operation.node, operationId: operation.id, agentId: previous?.agentId ?? undefined, toAgent: role, replyTo: role, payload: {
					previousAttempt: previous ? { attemptKey: previous.attemptKey, processState: previous.processState, acceptance: previous.acceptance, error: operation.last_error } : { error: operation.last_error },
				} });
				const selectedModel = operation.selected_model ?? this.policy(run.id).routes.find((route) => route.role === role)?.chain[operation.model_attempt] ?? "";
				return result({ attempt, modelAttempt: operation.model_attempt, selectedModel, delayMs: 0, notBefore: now }, null, false);
			}

			if (run.status !== "active") throw new Error(`run is ${run.status}`);
			let error: string;
			if (previous) {
				if (!previous.outcome) throw new Error("runtime attempt is still running; collect it before retrying");
				if (input.error !== undefined) throw new Error("a settled runtime attempt is retried from its own recorded outcome, not caller text");
				if (previous.decision) throw new Error(`runtime attempt was already ${previous.decision.decision}`);
				// An exited worker whose capture produced no candidate (empty or incomplete answer) is a transient failure, the
				// runtime analogue of a silent legacy turn; an exited worker with a candidate is decided, never retried.
				if (previous.outcome.kind === "exited" && previous.candidate) throw new Error("an exited runtime attempt with a candidate must be decided, not retried");
				if (previous.outcome.kind === "cancelled") throw new Error("a cancelled runtime attempt cannot be retried");
				if (operation.status !== "running" && !(operation.status === "failed" && previous.outcome.kind === "failed" && !previous.candidate)) throw new Error(`cannot retry operation from ${operation.status}`);
				if (previous.candidateId) {
					const outstanding = this.outstandingIntegrationFor(previous.candidateId);
					if (outstanding) throw new Error(`runtime retry refused: the candidate's integration is ${outstanding.state}; roll it back first`);
				}
				error = previous.outcome.kind === "failed" ? previous.outcome.error
					: previous.outcome.kind === "interrupted" ? previous.outcome.reason
					: `runtime worker exited without a candidate (capture ${previous.observation?.captureStatus ?? "unrecorded"})`;
			} else {
				if (operation.status !== "pending") throw new Error(`cannot retry operation from ${operation.status} without an active attempt`);
				error = input.error?.trim() ?? "";
				if (!error) throw new Error("retrying an unlaunched runtime operation requires the launch failure text");
				// A launch failure is fenced to the identity that was dispatched; a replayed or stale report cannot spend the budget twice.
				if (!input.launched) throw new Error("retrying an unlaunched runtime operation requires the launched modelAttempt and transientAttempt");
				if (input.launched.modelAttempt !== operation.model_attempt || input.launched.transientAttempt !== operation.transient_attempts) throw new Error(`stale launch failure: operation is at model attempt ${operation.model_attempt}, transient attempt ${operation.transient_attempts}`);
			}

			const classification = classifyFailure(error);
			const preflightClaim = preflight && this.launchEvent(operation.id, 'dispatch_claimed');
			if (preflight && (!preflightClaim || previous || !this.dispatchInfo(operation).claimed || classification.reason !== 'worker-credential-preflight')) {
				throw new Error('[adaptive_replay] no matching preflight claim');
			}
			if (automatic && (!this.canRetryFailedAttempt(run.id, operation, error) ||
				!(previous?.outcome?.kind === "exited" || (previous?.outcome?.kind === "failed" && automaticTransportFailure(error))))) throw new Error("failure not eligible for automatic replacement");
			const policyFields = (modelAttempt: number, transientAttempt: number, retryReason: string, fallbackReason: string | null) =>
				({ ...this.policyEventContext(run.id, operation.node, modelAttempt, transientAttempt, retryReason, fallbackReason),
					...(preflightClaim ? {preflightClaim: preflightClaim.id} : {}) });
			// A failed `sessions ensure` happens before any model is called, so when it repeats identically neither the
			// same-model budget nor the frozen chain can change the result: the operator gets it, with the evidence.
			// classifier_reason and last_error describe the previous automatic retry; an operator retry clears both.
			if (classification.reason === "worker-startup-failure" && operation.classifier_reason === "worker-startup-failure" && operation.last_error !== null && startupFailureSignature(operation.last_error) === startupFailureSignature(error)) {
				const evidenceDirectories = this.startupFailureEvidence(operation.id);
				const parked = `${error}\nrepeated identical worker startup failure, parked for the operator: ${evidenceDirectories.length ? `retained startup evidence: ${evidenceDirectories.join("; ")}` : "no startup evidence was retained"}`;
				this.db.query("UPDATE operations SET status='failed',classifier_reason=?,last_error=?,finished_at=? WHERE id=?").run(classification.reason, parked, now, operation.id);
				if (previous?.agentId) this.db.query("UPDATE agents SET status='failed',last_activity_at=? WHERE id=?").run(now, previous.agentId);
				this.setState(run.id, state.currentNode, state.round, state.fixIteration, "awaiting_user");
				this.event({ runId: run.id, type: "startup_failure_repeated", node: operation.node, operationId: operation.id, agentId: previous?.agentId ?? undefined, fromAgent: role, toAgent: "user", replyTo: "user", payload: { ...policyFields(operation.model_attempt, operation.transient_attempts, classification.reason, null), classification: classification.reason, error, evidenceDirectories, attemptKey: previous?.attemptKey ?? null } });
				return result(null, classification.reason, true);
			}
			if ((classification.kind === "transient" || (previous?.observation?.recovered === true && !automatic && !input.approved)) && operation.transient_attempts < 3) {
				const attempt = operation.transient_attempts + 1;
				const retryReason = input.retryReason?.trim() || classification.reason;
				const delayMs = retryDelayMs(operation.transient_attempts, this.random);
				const notBefore = new Date(this.now().getTime() + delayMs).toISOString();
				supersede();
				this.db.query("UPDATE operations SET status='pending',agent_id=NULL,transient_attempts=?,classifier_reason=?,retry_reason=?,last_error=?,retry_not_before=?,started_at=NULL,finished_at=NULL WHERE id=?")
					.run(attempt, classification.reason, retryReason, error, notBefore, operation.id);
				const fields = policyFields(operation.model_attempt, attempt, retryReason, null);
				this.event({ runId: run.id, type: "retry", node: operation.node, operationId: operation.id, agentId: previous?.agentId ?? undefined, fromAgent: role, toAgent: role, replyTo: role, payload: { ...fields, attempt, delayMs, notBefore, classification: classification.reason, reasonCode: retryReason, error, previousAttemptKey: previous?.attemptKey ?? null, policy: fields } });
				const selectedModel = operation.selected_model ?? this.policy(run.id).routes.find((route) => route.role === role)?.chain[operation.model_attempt] ?? "";
				return result({ attempt, modelAttempt: operation.model_attempt, selectedModel, delayMs, notBefore }, classification.reason, false);
			}
			const fallback = classification.kind === "transient" ? this.modelFallbackFor(run.id, operation, error) : null;
			if (fallback?.advance) {
				const delayMs = retryDelayMs(0, this.random);
				const notBefore = new Date(this.now().getTime() + delayMs).toISOString();
				supersede();
				this.db.query("UPDATE operations SET status='pending',agent_id=NULL,model_attempt=?,selected_model=?,transient_attempts=0,classifier_reason=?,retry_reason=?,fallback_reason=?,last_error=?,retry_not_before=?,started_at=NULL,finished_at=NULL WHERE id=?")
					.run(fallback.attempt, fallback.model, classification.reason, classification.reason, fallback.fallbackReason, error, notBefore, operation.id);
				this.event({ runId: run.id, type: "model_fallback", node: operation.node, operationId: operation.id, agentId: previous?.agentId ?? undefined, fromAgent: "supervisor", toAgent: role, replyTo: "supervisor", payload: { ...policyFields(fallback.attempt, 0, classification.reason, fallback.fallbackReason), fromModelAttempt: operation.model_attempt, fromModel: operation.selected_model, reasonCode: fallback.fallbackReason, notBefore, previousAttemptKey: previous?.attemptKey ?? null } });
				return result({ attempt: 0, modelAttempt: fallback.attempt, selectedModel: fallback.model, delayMs, notBefore }, classification.reason, false);
			}
			this.db.query("UPDATE operations SET status='failed',classifier_reason=?,last_error=?,finished_at=? WHERE id=?").run(classification.reason, error, now, operation.id);
			if (previous?.agentId) this.db.query("UPDATE agents SET status='failed',last_activity_at=? WHERE id=?").run(now, previous.agentId);
			this.setState(run.id, state.currentNode, state.round, state.fixIteration, "awaiting_user");
			this.event({ runId: run.id, type: classification.kind === "transient" ? "retry_exhausted" : "operation_failed", node: operation.node, operationId: operation.id, agentId: previous?.agentId ?? undefined, fromAgent: role, toAgent: "user", replyTo: "user", payload: { ...policyFields(operation.model_attempt, operation.transient_attempts, classification.reason, null), classification: classification.reason, error, attemptKey: previous?.attemptKey ?? null } });
			return result(null, classification.reason, true);
		});
	}

	/** The startup-failure evidence directories that exist for an operation's two most recent attempts, oldest first. */
	private startupFailureEvidence(operationId: string): string[] {
		const rows = this.db.query<{ run_id: string; identity_json: string }, [string]>("SELECT run_id,identity_json FROM runtime_attempts WHERE operation_id=? ORDER BY rowid DESC LIMIT 2").all(operationId);
		return rows.reverse().flatMap((row) => {
			const registered: unknown = JSON.parse(row.identity_json);
			const identity = isRecordValue(registered) && isRecordValue(registered.identity) ? registered.identity : {};
			if (typeof identity.transientAttempt !== "number" || typeof identity.selectedModel !== "string") return [];
			const directory = startupFailureEvidenceDirectory(dirname(this.dbPath), row.run_id, operationId, identity.transientAttempt, identity.selectedModel);
			return existsSync(directory) ? [directory] : [];
		});
	}

	registerAgent(input: AgentRegistration): string {
		const transport = parseWorkerTransportKind(input.transport);
		if (transport === "herdr" && (!input.herdrAgent?.trim() || !input.tabId?.trim() || !input.herdrPaneId?.trim())) throw new Error("Herdr agent registration requires agent, tab, and pane identity");
		if (transport === "headless" && (input.herdrAgent !== undefined || input.tabId !== undefined || input.herdrPaneId !== undefined)) throw new Error("headless agent registration cannot contain Herdr identity");
		const acpxValues = [input.acpAgent, input.acpxRecordId, input.acpxSessionId, input.acpxState, input.acpxAttemptKey, input.agentFsSessionId, input.agentFsDbPath, input.acpxCancelScript];
		const hasAcpx = acpxValues.some((value) => value !== undefined);
		if (hasAcpx && acpxValues.some((value) => typeof value !== "string" || !value.trim())) {
			throw new Error("agent registration requires complete ACPX provenance");
		}
		if (hasAcpx) {
			parseAcpAgent(input.acpAgent);
			parseAcpxState(input.acpxState);
		}
		// A run directory is recorded only after the ownership check, and only when the worker's cancel
		// script sits inside it; a refused path throws RunDirectoryError and registers nothing.
		if (input.runDirectory !== undefined) runDirectoryOfAgent(this.dbPath, { run_directory: input.runDirectory, acpx_cancel_script: input.acpxCancelScript ?? null });
		const id = input.id ?? `agent_${randomUUID()}`;
		const now = this.iso();
		this.transaction(() => {
			this.db
				.query(`INSERT INTO agents(id,run_id,name,node,role,transport,herdr_agent,tab_id,policy_digest,selected_model,model_attempt,acp_agent,acpx_record_id,acpx_session_id,acpx_state,acpx_attempt_key,agentfs_session_id,agentfs_db_path,herdr_pane_id,acpx_cancel_script,run_directory,status,current_task,created_at,last_activity_at)
					VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
				.run(
					id,
					input.runId,
					input.name,
					input.node,
					input.role,
					transport,
					input.herdrAgent ?? null,
					input.tabId ?? null,
					input.policyDigest ?? null,
					input.selectedModel ?? null,
					input.modelAttempt ?? 0,
					input.acpAgent ?? null,
					input.acpxRecordId ?? null,
					input.acpxSessionId ?? null,
					input.acpxState ?? null,
					input.acpxAttemptKey ?? null,
					input.agentFsSessionId ?? null,
					input.agentFsDbPath ?? null,
					input.herdrPaneId ?? null,
					input.acpxCancelScript ?? null,
					input.runDirectory ?? null,
					"pending",
					input.currentTask,
					now,
					now,
				);
			this.event({ runId: input.runId, type: "agent_registered", node: input.node, agentId: id, toAgent: input.name, replyTo: input.name });
		});
		return id;
	}

	private allCurrentComplete(state: RunState): boolean {
		const row = this.db
			.query<CountRow, [string, string, number, number]>(
				"SELECT COUNT(*) AS count FROM operations WHERE run_id=? AND node=? AND round=? AND fix_iteration=? AND status!='completed'",
			)
			.get(state.runId, state.currentNode, state.round, state.fixIteration);
		return row?.count === 0;
	}

	private previousSlices(runId: string, round: number): SliceSpec[] {
		const maxFix = this.db
			.query<{ fix: number | null }, [string, number]>("SELECT MAX(fix_iteration) AS fix FROM operations WHERE run_id=? AND node='implement' AND round=?")
			.get(runId, round)?.fix;
		if (maxFix === null || maxFix === undefined) throw new Error("no implementation slices available for retry");
		return this.db
			.query<SliceRow, [string, number, number]>(
				"SELECT slice_id,task,owned_paths_json FROM operations WHERE run_id=? AND node='implement' AND round=? AND fix_iteration=? ORDER BY slice_id",
			)
			.all(runId, round, maxFix)
			.map((row, index) => ({
				id: row.slice_id ?? `slice-${index + 1}`,
				name: row.slice_id ?? `slice-${index + 1}`,
				task: row.task,
				ownedPaths: JSON.parse(row.owned_paths_json) as string[],
			}));
	}

	private createNextOperations(
		state: RunState,
		nextNode: NodeName,
		payload: Record<string, unknown> | undefined,
		round: number,
		fixIteration: number,
	): void {
		if (nextNode === "terminal") return;
		if (nextNode === "implement" || nextNode === "search") {
			let slices: SliceSpec[];
			if (state.currentNode === "thinker_plan" || state.currentNode === "thinker_split") {
				slices = slicesFromPayload(payload);
				if (nextNode === "implement") {
					assertDisjointOwnership(slices);
					const adaptive = this.adaptiveBuild(state.runId);
					if (adaptive) acceptedPlans(payload, adaptive, this.runInputs(state.runId));
				}
				if (nextNode === "search") slices = slices.map((slice) => ({ ...slice, readOnly: true, ownedPaths: [] }));
			} else {
				slices = this.previousSlices(state.runId, state.round);
			}
			const feedback = typeof payload?.feedback === "string" ? payload.feedback : undefined;
			const automatic = nextNode === 'implement' && frozenDecision(this.db,state.runId)?.sealed;
			for (const slice of slices) {
				const compiled = automatic ? this.adaptivePlan(state.runId,slice.id) : undefined;
				// An adaptive repair carries a bounded assignment bound to the @wave/report-repair page, not the findings inline.
				const task = feedback
					? compiled ? repairAssignment(compiled.slice, feedback) : `${slice.task}\n\nRequired feedback:\n${feedback}`
					: slice.task;
				if (automatic && compiled && feedback) {
					const policy = this.adaptiveBuild(state.runId);
					if (!policy) throw new Error('[adaptive_plan] policy missing');
					const repair = preflightRepair({slice: compiled.slice, manifest: compiled.manifest, authority: automatic.authority,
						policy, inputs: this.runInputs(state.runId), assignment: task,
						findings: compiled.design ? markedRepairSelectionText(compiled.design, slice.id, feedback) : feedback});
					if (compiled.design && canonical(findingUnits(compiled.design, slice.id, feedback)) !== canonical(repair.invalidated))
						throw new Error('SPEC_SOURCE_AMBIGUOUS');
				}
				const id = this.insertOperation(state.runId, nextNode, task, round, fixIteration, slice.id, slice.ownedPaths);
				if (automatic) {
					bindOperation(this.db,this.getOperation(id),compiled);
				}
			}
			return;
		}
		const taskByNode: Partial<Record<NodeName, string>> = {
			review: "Review all current implementation outputs against the frozen thinker plan.",
			test: "Test the implementation against the frozen thinker plan and current reviewer comments.",
			audit: "Audit the evidence ledger and current accepted revision.",
			thinker_synthesize: "Synthesize every search report into one evidence-bearing answer.",
		};
		this.insertOperation(state.runId, nextNode, taskByNode[nextNode] ?? nextNode, round, fixIteration);
	}

	private setState(runId: string, currentNode: NodeName, round: number, fixIteration: number, status: RunStatus): void {
		const now = this.iso();
		this.db.query("UPDATE state SET current_node=?,round=?,fix_iteration=?,status=?,updated_at=? WHERE run_id=?").run(
			currentNode,
			round,
			fixIteration,
			status,
			now,
			runId,
		);
		this.db.query("UPDATE runs SET status=?,updated_at=? WHERE id=?").run(status, now, runId);
	}

	/** Read-only recovery hint; the retry transaction rechecks the frozen budget. */
	canRetryFailedAttempt(runId: string, operation: OperationRow, error: string): boolean {
		if (this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM runtime_attempts WHERE operation_id=? AND superseded_at IS NULL AND candidate_json IS NOT NULL").get(operation.id)?.n) return false;
		const failure = classifyFailure(error);
		if (failure.kind !== "transient") return false;
		if (failure.reason === "worker-startup-failure" && operation.classifier_reason === failure.reason && operation.last_error && startupFailureSignature(operation.last_error) === startupFailureSignature(error)) return false;
		return operation.transient_attempts < 3 || this.modelFallbackFor(runId, operation, error).advance;
	}

	/** Returns the next frozen chain model for a transiently exhausted attempt, or a non-advancing decision at chain end. */
	private modelFallbackFor(runId: string, operation: OperationRow, error: string): ModelFallbackDecision {
		const policy = this.policy(runId);
		const route = policy.routes.find((candidate) => candidate.role === roleForNode(operation.node));
		if (!route) return { kind: "permanent", reason: "no-frozen-route", advance: false, attempt: operation.model_attempt, model: operation.selected_model ?? "", fallbackReason: null };
		return selectModelFallback(route.chain, operation.model_attempt, error, { exactLock: policy.input.kind === "model" });
	}

	/**
	 * The operator's cancel-all: every running operation of the current node is marked cancelled and the run
	 * leaves `active` for `cancelled` in one transaction. Worker processes are the caller's concern and are
	 * stopped before this is recorded; the reason names any that could not be confirmed stopped.
	 */
	cancelRunningOperations(runId: string, reason: string): { state: RunState; operations: OperationRow[] } {
		return this.transaction(() => {
			const state = this.getState(runId);
			if (state.status === "cancelled") return { state, operations: [] };
			if (state.status === "terminal") throw new Error(`run ${runId} is terminal; nothing to cancel`);
			const now = this.iso();
			const running = this.operations(runId).filter(operation => operation.status === "running" || operation.status === "pending");
			for (const operation of running) {
				this.db.query("UPDATE operations SET status='cancelled',last_error=?,finished_at=? WHERE id=?").run(reason, now, operation.id);
				if (operation.agent_id) this.db.query("UPDATE agents SET status='cancelled',last_activity_at=? WHERE id=?").run(now, operation.agent_id);
				this.event({ runId, type: "operation_cancelled", node: operation.node, operationId: operation.id, toAgent: "user", replyTo: "user", payload: { reason } });
			}
			this.setState(runId, state.currentNode, state.round, state.fixIteration, "cancelled");
			this.event({ runId, type: "run_cancelled", node: state.currentNode, toAgent: "user", replyTo: "user", payload: { reason, operations: running.map((operation) => operation.id) } });
			return { state: this.getState(runId), operations: running.map((operation) => this.getOperation(operation.id)) };
		});
	}

	/** Records one operation transition and atomically advances the graph when its join is complete. */
	/** The only remaining record transition: cancellation of the current operation (report settlement was removed with legacy-v1). */
	record(input: RecordOperationInput): RecordOperationResult {
		return this.transaction(() => {
			if (input.status !== "cancelled") throw new Error(`unsupported record status ${input.status}: runtime attempts settle through collect and advance through decide`);
			const state = this.getState(input.runId);
			const operation = this.getOperation(input.operationId);
			if (operation.run_id !== input.runId) throw new Error("operation does not belong to run");
			if (operation.node !== state.currentNode || operation.round !== state.round || operation.fix_iteration !== state.fixIteration) {
				throw new Error("operation is stale for current graph state");
			}
			if (state.status !== "active") throw new Error(`run ${input.runId} is ${state.status}; resolve it before recording operations`);
			const now = this.iso();
			this.db.query("UPDATE operations SET status='cancelled',last_error=?,finished_at=? WHERE id=?").run(input.error ?? null, now, operation.id);
			if (operation.agent_id) this.db.query("UPDATE agents SET status='cancelled',last_activity_at=? WHERE id=?").run(now, operation.agent_id);
			this.setState(input.runId, state.currentNode, state.round, state.fixIteration, "cancelled");
			this.event({ runId: input.runId, type: "operation_cancelled", node: operation.node, operationId: operation.id, toAgent: "user", replyTo: "user" });
			return { state: this.getState(input.runId), operation: this.getOperation(operation.id) };
		});
	}

	/** Completes one running operation and atomically advances the graph when its join is complete. Caller holds the transaction. */
	private completeOperation(state: RunState, operation: OperationRow, input: { verdict?: string; payload?: Record<string, unknown>; agentName?: string; settlingWhileParked: boolean }): RecordOperationResult {
		const now = this.iso();
		this.db
			.query("UPDATE operations SET status='completed',verdict=?,finished_at=?,retry_not_before=NULL WHERE id=?")
			.run(input.verdict?.toUpperCase() ?? null, now, operation.id);
		if (operation.agent_id) this.db.query("UPDATE agents SET status='completed',last_activity_at=? WHERE id=?").run(now, operation.agent_id);

		const allComplete = this.allCurrentComplete(state);
		// Only the join uses the aggregate. The operation and its result event keep their own verdict.
		const blockedSource = allComplete && operation.node === "source_search" &&
			this.operations(state.runId, true).some(source => source.verdict !== "DONE");
		const transition = operation.node === "review" && this.review(state.runId)
			? { kind: "terminal" as const, nextNode: "terminal" as const, replyTo: "user" as const, round: state.round, fixIteration: state.fixIteration, reason: "independent review recorded" }
			: decideTransition({ ...state, verdict: blockedSource ? "BLOCKED" : input.verdict, allComplete });
		this.event({
			runId: state.runId,
			type: "result",
			node: operation.node,
			operationId: operation.id,
			agentId: operation.agent_id ?? undefined,
			fromAgent: input.agentName ?? roleForNode(operation.node),
			toAgent: transition.replyTo,
			replyTo: transition.replyTo,
			fromNode: state.currentNode,
			toNode: transition.nextNode,
			verdict: input.verdict?.toUpperCase(),
			payload: { ...input.payload },
		});

		if (input.settlingWhileParked || transition.kind === "stay") return { state, operation: this.getOperation(operation.id) };
		if (transition.kind === "terminal") {
			this.setState(state.runId, "terminal", transition.round, transition.fixIteration, "terminal");
		} else if (transition.kind === "blocked") {
			this.setState(state.runId, state.currentNode, transition.round, transition.fixIteration, "blocked");
			this.event({
				runId: state.runId,
				type: "capsule",
				fromNode: state.currentNode,
				toAgent: "user",
				replyTo: "user",
				payload: { reason: transition.reason, round: transition.round, fixIteration: transition.fixIteration },
			});
		} else {
			this.setState(state.runId, transition.nextNode, transition.round, transition.fixIteration, "active");
			this.createNextOperations(state, transition.nextNode, input.payload, transition.round, transition.fixIteration);
		}
		this.event({
			runId: state.runId,
			type: "handoff",
			fromAgent: roleForNode(state.currentNode),
			toAgent: transition.replyTo,
			replyTo: transition.replyTo,
			fromNode: state.currentNode,
			toNode: transition.nextNode,
			payload: { reason: transition.reason, round: transition.round, fixIteration: transition.fixIteration },
		});
		return { state: this.getState(state.runId), operation: this.getOperation(operation.id) };
	}

	private projectAgent(row: AgentDbRow): AgentRow {
		const transport = parseWorkerTransportKind(row.transport);
		const presentationIdentity = transport === "headless"
			? headlessPresentationIdentity()
			: row.herdr_agent && row.tab_id && row.herdr_pane_id
				? herdrPresentationIdentity(row.herdr_agent, row.tab_id, row.herdr_pane_id)
				: null;
		return { ...row, transport, presentation_identity: presentationIdentity };
	}

	agents(runId?: string): AgentRow[] {
		const rows = runId
			? this.db.query<AgentDbRow, [string]>("SELECT * FROM agents WHERE run_id=? ORDER BY created_at,id").all(runId)
			: this.db.query<AgentDbRow, []>("SELECT * FROM agents ORDER BY created_at,id").all();
		return rows.map((row) => this.projectAgent(row));
	}

	events(runId: string, limit = 50, agent?: string): EventRow[] {
		if (agent) {
			return this.db
				.query<EventRow, [string, string, string, number]>(
					"SELECT * FROM events WHERE run_id=? AND (from_agent=? OR to_agent=?) ORDER BY id DESC LIMIT ?",
				)
				.all(runId, agent, agent, limit)
				.reverse();
		}
		return this.db.query<EventRow, [string, number]>("SELECT * FROM events WHERE run_id=? ORDER BY id DESC LIMIT ?").all(runId, limit).reverse();
	}

	/** Applies an explicit recovery choice to the current failed or blocked operation. */
	/** Applies defer, abort or escalate to the current failed or blocked operation; retry is the fenced runtime replacement. */
	resolveExhaustion(runId: string, operationId: string, decision: "defer" | "abort" | "escalate", deferredUntil?: string): RunState {
		return this.transaction(() => {
			if ((decision as string) === "retry") throw new Error("retry a runtime attempt with retryRuntimeAttempt");
			const state = this.getState(runId);
			if (state.status !== "awaiting_user" && state.status !== "deferred" && state.status !== "blocked") throw new Error("run is not awaiting a recovery decision");
			const operation = this.getOperation(operationId);
			if (operation.run_id !== runId) throw new Error("operation does not belong to run");
			if (operation.node !== state.currentNode || operation.round !== state.round || operation.fix_iteration !== state.fixIteration) {
				throw new Error("operation is stale for current graph state");
			}
			if (state.status === "blocked" && operation.status !== "blocked") throw new Error("recovery requires an explicitly blocked operation");
			if (operation.status !== "blocked" && operation.status !== "failed") throw new Error("operation is not awaiting recovery");
			if (decision === "defer") {
				if (!deferredUntil) throw new Error("deferredUntil is required");
				this.setState(runId, operation.node, operation.round, operation.fix_iteration, "deferred");
				this.event({ runId, type: "deferral", node: operation.node, operationId, toAgent: roleForNode(operation.node), replyTo: roleForNode(operation.node), payload: { deferredUntil } });
			} else {
				const status: RunStatus = decision === "abort" ? "cancelled" : "blocked";
				const operationStatus: OperationStatus = decision === "abort" ? "cancelled" : "blocked";
				this.db.query("UPDATE operations SET status=?,finished_at=? WHERE id=?").run(operationStatus, this.iso(), operationId);
				this.setState(runId, operation.node, operation.round, operation.fix_iteration, status);
				this.event({ runId, type: decision, node: operation.node, operationId, toAgent: "user", replyTo: "user" });
			}
			return this.getState(runId);
		});
	}

	/** Retains a private post-mortem bundle beside the graph database for a run whose worker never registered. */
	retainRunDiagnostic(runId: string, name: string, payload: Record<string, unknown>): string {
		const path = join(dirname(this.dbPath), "failures", runId, name);
		ensurePrivatePath(path);
		writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
		chmodSync(path, 0o600);
		return path;
	}

	/**
	 * Retain one record an operation produced, under the durable home rather than the transient run
	 * directory, so removing that directory cannot lose it. Bytes are copied verbatim: a capture stream
	 * is NDJSON read back as written, and re-serializing it would change what it reports.
	 */
	retainRunEvidence(runId: string, name: string, content: string | Buffer): string {
		const path = join(dirname(this.dbPath), "evidence", runId, basename(name));
		ensurePrivatePath(path);
		writeFileSync(path, content, { mode: 0o600 });
		chmodSync(path, 0o600);
		return path;
	}

	/**
	 * Append one story ledger entry, with its claims and aggregates, in a single transaction.
	 *
	 * The sequence is computed inside that transaction, which is what replaces the file ledger's
	 * `.sequence-lock`: two writers cannot read the same maximum and insert the same number, because
	 * `BEGIN IMMEDIATE` serializes them and the unique index refuses the loser rather than a gap.
	 */
	recordLedgerEntry(input: LedgerEntryInput): LedgerEntryRow {
		if (!input.story.trim()) throw new Error("ledger entry requires a story");
		if (!input.topic.trim()) throw new Error("ledger entry requires a topic");
		if (!LEDGER_OUTCOMES.includes(input.outcome)) throw new Error(`unsupported ledger outcome ${input.outcome}`);
		for (const claim of input.claims ?? []) {
			if (!LEDGER_CLAIM_STATUSES.includes(claim.status)) throw new Error(`unsupported ledger claim status ${claim.status}`);
		}
		const id = randomUUID();
		const dispatchedAt = input.dispatchedAt ?? this.iso();
		const claims: LedgerClaimRow[] = (input.claims ?? []).map((claim, index) => ({ position: index + 1, claim: claim.claim, evidence: claim.evidence, status: claim.status }));
		const aggregates: LedgerAggregateRow[] = (input.aggregates ?? []).map((aggregate, index) => ({ position: index + 1, ...aggregate }));
		return this.transaction(() => {
			const sequence = this.db.query<{ next: number }, [string]>("SELECT COALESCE(MAX(sequence),0)+1 AS next FROM ledger_entries WHERE story=?").get(input.story)?.next ?? 1;
			this.db.query("INSERT INTO ledger_entries(id,story,sequence,topic,run_id,tier,model,outcome,dispatched_at,task) VALUES (?,?,?,?,?,?,?,?,?,?)")
				.run(id, input.story, sequence, input.topic, input.runId, input.tier, input.model, input.outcome, dispatchedAt, input.task);
			for (const claim of claims) {
				this.db.query("INSERT INTO ledger_claims(entry_id,position,claim,evidence,status) VALUES (?,?,?,?,?)")
					.run(id, claim.position, claim.claim, claim.evidence, claim.status);
			}
			for (const aggregate of aggregates) {
				this.db.query("INSERT INTO ledger_aggregates(entry_id,position,name,numerator,denominator,percentage) VALUES (?,?,?,?,?,?)")
					.run(id, aggregate.position, aggregate.name, aggregate.numerator, aggregate.denominator, aggregate.percentage);
			}
			return { id, story: input.story, sequence, topic: input.topic, runId: input.runId, tier: input.tier, model: input.model, outcome: input.outcome, dispatchedAt, task: input.task, claims, aggregates };
		});
	}

	/** One story's execution record in sequence order, read back through the store rather than a file. */
	storyLedger(story: string): LedgerEntryRow[] {
		const entries = this.db
			.query<{ id: string; story: string; sequence: number; topic: string; run_id: string; tier: string; model: string; outcome: LedgerEntryRow["outcome"]; dispatched_at: string; task: string }, [string]>(
				"SELECT id,story,sequence,topic,run_id,tier,model,outcome,dispatched_at,task FROM ledger_entries WHERE story=? ORDER BY sequence")
			.all(story);
		return entries.map((entry) => ({
			id: entry.id,
			story: entry.story,
			sequence: entry.sequence,
			topic: entry.topic,
			runId: entry.run_id,
			tier: entry.tier,
			model: entry.model,
			outcome: entry.outcome,
			dispatchedAt: entry.dispatched_at,
			task: entry.task,
			claims: this.db.query<LedgerClaimRow, [string]>("SELECT position,claim,evidence,status FROM ledger_claims WHERE entry_id=? ORDER BY position").all(entry.id)
				.map((claim) => ({ position: claim.position, claim: claim.claim, evidence: claim.evidence, status: claim.status })),
			aggregates: this.db.query<LedgerAggregateRow, [string]>("SELECT position,name,numerator,denominator,percentage FROM ledger_aggregates WHERE entry_id=? ORDER BY position").all(entry.id)
				.map((aggregate) => ({ position: aggregate.position, name: aggregate.name, numerator: aggregate.numerator, denominator: aggregate.denominator, percentage: aggregate.percentage })),
		}));
	}

	/**
	 * Audit one story's record. The aggregate is recomputed from its own components rather than trusted,
	 * because a stored percentage that disagrees with its numerator and denominator is exactly the defect
	 * this check exists to surface, and imported history may hold one.
	 */
	auditStoryLedger(story: string): StoryLedgerAudit {
		const entries = this.storyLedger(story);
		const findings: LedgerFinding[] = [];
		if (!entries.length) findings.push({ entry: story, code: "LEDGER_EMPTY", message: "no ledger entries for this story" });
		entries.forEach((entry, index) => {
			if (entry.sequence !== index + 1) findings.push({ entry: entry.id, code: "SEQUENCE_GAP", message: `sequence ${entry.sequence} sits at position ${index + 1}` });
			for (const aggregate of entry.aggregates) {
				if (!aggregate.name.trim() || !Number.isFinite(aggregate.numerator) || !Number.isFinite(aggregate.denominator) || aggregate.denominator === 0 || !Number.isFinite(aggregate.percentage)) {
					findings.push({ entry: entry.id, code: "AGGREGATE_INVALID", message: `aggregate ${aggregate.position} incomplete or has a zero denominator` });
					continue;
				}
				const expected = aggregate.numerator / aggregate.denominator * 100;
				if (Math.abs(expected - aggregate.percentage) > 1e-9) {
					findings.push({ entry: entry.id, code: "AGGREGATE_MISMATCH", message: `${aggregate.name}: recorded ${aggregate.percentage}, computed ${expected}` });
				}
			}
		});
		return { story, entries: entries.length, valid: findings.length === 0, findings };
	}

	/**
	 * Delete settled runs older than the cutoff, and reclaim what those runs left on disk: their retained
	 * evidence, their never-dispatched diagnostics, and the transient run directory of every operation
	 * that registered a worker.
	 *
	 * A story's ledger entries are deliberately untouched. They hold no foreign key to `runs`, so a record
	 * outlives the run that produced it, which is why the record survives while this evidence does not:
	 * the entry is the story's history, the evidence files are the run's working residue. As a
	 * consequence a settled outcome in the database names a path that stops resolving once its run is
	 * pruned, which the storage documentation states rather than hides.
	 *
	 * The directories are resolved from `agents.acpx_cancel_script` before the rows are deleted, which is
	 * exact — `cancel-acpx.sh` sits three levels below its run directory — rather than guessing at
	 * `/tmp` names. Filesystem removal runs after the commit, so a failure there cannot resurrect a row
	 * that a rollback would have kept while its files were already gone.
	 *
	 * A row is not trusted to name a directory. A cancel script that is not at `<run>/acpx/<worker>/`
	 * inside the run root names no run directory, and its row is pruned while its files are left alone
	 * (lib/run-directory.ts). A run id that is not a single path component removes no evidence either.
	 */
	prune(days: number): number {
		if (!Number.isFinite(days) || days < 0) throw new Error("days must be non-negative");
		const cutoff = new Date(this.now().getTime() - days * 86_400_000).toISOString();
		const directories = new Map<string, Set<string>>();
		const rows = this.db
			.query<{ id: string }, [string]>("SELECT id FROM runs WHERE status IN ('terminal','blocked','cancelled') AND updated_at < ?")
			.all(cutoff).filter(({ id }) => {
				try {
				// Check before worktree disposal as well as row and evidence deletion.
				const paths = new Set<string>();
				const workers = this.db.query<{ run_directory: string | null; acpx_cancel_script: string | null }, [string]>("SELECT run_directory,acpx_cancel_script FROM agents WHERE run_id=?").all(id);
				for (const worker of workers) {
					if (!worker.run_directory && !worker.acpx_cancel_script) continue;
					try {
						paths.add(assertRunDirectory(this.dbPath, runDirectoryOfAgent(this.dbPath, worker)));
					} catch (error) {
						if (!(error instanceof RunDirectoryError)) throw error;
						if (this.db.query('SELECT 1 FROM graphs WHERE run_id=?').get(id) && this.adaptiveBuild(id)) return false;
					}
				}
				for (const path of paths) checkRunRemoval(path);
				directories.set(id, paths);
				if (!this.db.query('SELECT 1 FROM graphs WHERE run_id=?').get(id)) return true;
				const tree = this.buildTree(id);
				if (!tree) return true;
				const publication = this.buildPublication(id);
				if (publication && !['applied', 'no-changes'].includes(publication.state)) return false;
				if (tree.branch !== undefined) {
					if (this.branchRetentionReason(id, tree, publication) !== null) return false;
					const proof = this.publicationProof(id);
					let tip: string;
					try {
						tip = proof?.tip ?? execFileSync('git', ['-C', tree.source, 'rev-parse', '--verify', `refs/heads/${tree.branch}`], { encoding: 'utf8', timeout: 10_000 }).trim();
					} catch { return false; }
					removeBuildTree(tree);
					// Compare-and-delete: a moved or absent ref is left alone, never another branch.
					try { execFileSync('git', ['-C', tree.source, 'update-ref', '-d', `refs/heads/${tree.branch}`, tip], { encoding: 'utf8', timeout: 10_000 }); } catch { /* ref moved or gone */ }
					return true;
				}
				removeBuildTree(tree);
				return true;
				} catch { return false; /* an unreadable repository or worktree is uncertain: retain it */ }
			});
		const runDirectories = new Set(rows.flatMap(row => [...(directories.get(row.id) ?? [])]));
		this.transaction(() => {
			for (const row of rows) this.db.query("DELETE FROM runs WHERE id=?").run(row.id);
		});
		const home = dirname(this.dbPath);
		for (const row of rows) {
			removeNamedChild(join(home, "evidence"), row.id);
			removeNamedChild(join(home, "failures"), row.id);
		}
		for (const directory of runDirectories) {
			try {
				removeRunDirectory(this.dbPath, directory);
			} catch (error) {
				if (!(error instanceof RunDirectoryError)) throw error;
			}
		}
		return rows.length;
	}

	/**
	 * Why this branch run must survive prune, or null when it is safely reclaimable. Unpublished
	 * accepted work, an applied claim whose proof no longer verifies, and an unreadable or moved
	 * branch ref are all retained with a run-specific reason (US-012, US-013).
	 */
	private branchRetentionReason(runId: string, tree: BuildTree, publication: ReturnType<GraphStore['buildPublication']>): string | null {
		const proof = this.publicationProof(runId);
		if (proof) {
			let tipNow: string;
			try { tipNow = execFileSync('git', ['-C', tree.source, 'rev-parse', '--verify', `refs/heads/${tree.branch}`], { encoding: 'utf8', timeout: 10_000 }).trim(); }
			catch { return `run branch ${tree.branch} is missing or unreadable`; }
			if (tipNow !== proof.tip) return `run branch ${tree.branch} moved past its published tip`;
			if (!publicationProofValid(tree, proof)) return `the published tip is no longer contained in ${tree.sourceRef ?? 'the source'}`;
			return null;
		}
		if (publication?.state !== 'no-changes' && this.acceptedCandidateTotal(runId) > 0) return 'accepted work has not been published';
		if (publication?.state === 'applied') return `the applied publication claim has no proof that verifies against ${tree.sourceRef ?? 'the source'}`;
		try { execFileSync('git', ['-C', tree.source, 'rev-parse', '--verify', `refs/heads/${tree.branch}`], { encoding: 'utf8', timeout: 10_000 }); }
		catch { return `run branch ${tree.branch} is missing or unreadable`; }
		return null;
	}

	/** Read-only retention report for the runs prune would consider: no mutation, no deletion. */
	pruneRetentionDiagnostics(days: number): { runId: string; reason: string }[] {
		if (!Number.isFinite(days) || days < 0) throw new Error("days must be non-negative");
		const cutoff = new Date(this.now().getTime() - days * 86_400_000).toISOString();
		const out: { runId: string; reason: string }[] = [];
		for (const { id } of this.db.query<{ id: string }, [string]>("SELECT id FROM runs WHERE status IN ('terminal','blocked','cancelled') AND updated_at < ?").all(cutoff)) {
			if (!this.db.query('SELECT 1 FROM graphs WHERE run_id=?').get(id)) continue;
			let reason: string | null;
			let branch: string | undefined;
			try {
				const tree = this.buildTree(id);
				if (!tree || tree.branch === undefined) continue;
				branch = tree.branch;
				// A broken worktree HEAD must not hide the branch-specific reason: the proof is checked
				// against the operator repository, which is still readable.
				let publication: ReturnType<GraphStore['buildPublication']>;
				try { publication = this.buildPublication(id); } catch { publication = null; }
				reason = this.branchRetentionReason(id, tree, publication);
			} catch (error) {
				reason = `${branch ? `run branch ${branch}: ` : ''}repository or worktree is unreadable: ${error instanceof Error ? error.message : String(error)}`;
			}
			if (reason) out.push({ runId: id, reason });
		}
		return out;
	}

	close(): void {
		this.db.close();
	}
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function numberOr(value: unknown): number | null { return typeof value === "number" ? value : null; }
function stringOr(value: unknown): string | null { return typeof value === "string" ? value : null; }
