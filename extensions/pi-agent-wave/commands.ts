import { automaticView } from './lib/adaptive/automatic-view.ts';
import type { VmProgress } from './lib/vm-progress.ts';
import { projectWorkerProgress, progressFactsFor } from './lib/worker-progress-projection.ts';
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GraphStore } from "./store.ts";
import { modelPolicyLabel } from "./herdr.ts";
import { classifyFailure } from "./retry.ts";
import { turnEndFor } from "./lib/turn-end.ts";
import { attemptDiagnosis, blockerFor, workerLifecycle } from "./lib/worker-lifecycle.ts";
import { ORPHAN_RECOVERY, readProcessTable, runLiveness, workerLiveness } from "./lib/liveness.ts";
import { candidateArgument, verdictGuidance } from "./graph-core.ts";

const TASK_PREVIEW_CHARS = 120;

/**
 * The op=correct call for a run blocked on an accepted decision that carried no verdict, or null. This is the
 * only stranded shape `correctRuntimeDecision` accepts: the operation is completed, nothing follows it, and the
 * supervisor is offered the verdicts its node takes instead of being sent back to op=decide, which cannot move a
 * completed operation. It appears wherever a supervisor looks for the next action: the collect brief, op=status
 * and op=next.
 */
export function strandedCorrectionCall(store: GraphStore, runId: string): Record<string, unknown> | null {
	const state = store.getState(runId);
	if (state.status !== "blocked") return null;
	const current = store.operations(runId, true);
	if (current.length !== 1) return null;
	const operation = current[0]!;
	if (operation.status !== "completed") return null;
	const attempt = store.runtimeAttemptByOperation(operation.id);
	if (!attempt || attempt.decision?.decision !== "accepted" || attempt.decision.verdict !== null) return null;
	const guidance = verdictGuidance(operation.node, runId, operation.id);
	if (!guidance) return null;
	return {
		op: "correct",
		runId,
		operationId: operation.id,
		candidateId: attempt.candidateId,
		verdict: `<${guidance.choices.map((choice) => choice.verdict).join("|")}>`,
		reason: "<why the recorded report supports this verdict>",
		note: "This run is blocked on an accepted decision that carried no verdict, so no operation can advance it. Send op=correct with the candidate id above: the original decision stays in the audit history, the correction is recorded beside it, and the graph advances exactly once.",
	};
}

/** A fixed-size stand-in for a task: its SHA-256 over the stored UTF-8 text, its size, and a one-line preview. */
export function taskSummary(task: string | null | undefined): string {
	if (!task) return "-";
	const digest = createHash("sha256").update(task).digest("hex");
	const line = task.replace(/\s+/g, " ").trim();
	const preview = line.length > TASK_PREVIEW_CHARS ? `${line.slice(0, TASK_PREVIEW_CHARS)}…` : line;
	return `task sha256=${digest} bytes=${Buffer.byteLength(task)} "${preview.replaceAll("|", "/")}"`;
}

function cell(value: unknown): string {
	return value === null || value === undefined || value === "" ? "-" : String(value);
}

interface PolicyEvent {
	policyDigest?: string;
	inputKind?: string;
	preset?: string;
	role?: string;
	tier?: string;
	selectedModel?: string;
	attempt?: number;
	chainLength?: number;
	fallbackReason?: string;
}

function eventPolicy(payload: Record<string, unknown>): PolicyEvent | undefined {
	const value = payload.policy;
	if (value && typeof value === "object") return value as PolicyEvent;
	return "selectedModel" in payload || "policyDigest" in payload ? (payload as PolicyEvent) : undefined;
}

export interface UncollectedFinishedOperation {
	readonly operationId: string;
	readonly node: string;
	readonly agentName: string;
	readonly attemptKey: string;
	readonly evidence: "result-file-present" | "worker-process-gone";
}

/**
 * Unsettled operations whose worker has already finished (result file present) or provably exited
 * (`worker-process-gone`) without this session having captured them. Reporting only: never settles anything.
 */
export function uncollectedFinishedOperations(
	store: GraphStore,
	runId: string,
	options: { processes?: () => readonly string[] | null; nowMs?: number } = {},
): UncollectedFinishedOperation[] {
	const out: UncollectedFinishedOperation[] = [];
	const agents = store.agents(runId);
	const processes = options.processes ?? readProcessTable;
	const nowMs = options.nowMs ?? Date.now();
	for (const operation of store.operations(runId, true)) {
		// Match manual collection's registration guard; pending operations cannot be collected.
		if (operation.status !== "running") continue;
		const attempt = store.runtimeAttemptByOperation(operation.id);
		if (!attempt || attempt.runId !== runId || attempt.agentId !== operation.agent_id || attempt.outcome || attempt.supersededAt) continue;
		if (store.collectionState(attempt.attemptKey).failedAt !== null) continue;
		const agent = agents.find((row) => row.id === attempt.agentId && row.acpx_attempt_key === attempt.attemptKey);
		if (!agent || typeof agent.acpx_cancel_script !== "string" || !agent.acpx_cancel_script) continue;
		const resultPath = join(dirname(agent.acpx_cancel_script), "worker-result.json");
		if (existsSync(resultPath)) {
			out.push({ operationId: operation.id, node: operation.node, agentName: agent.name, attemptKey: attempt.attemptKey, evidence: "result-file-present" });
			continue;
		}
		const liveness = workerLiveness(agent, processes, nowMs);
		if (liveness.state === "orphaned") {
			out.push({ operationId: operation.id, node: operation.node, agentName: agent.name, attemptKey: attempt.attemptKey, evidence: "worker-process-gone" });
		}
	}
	return out;
}

/**
 * Renders the on-demand supervisor dashboard without starting timers or polling. Its size follows the
 * run's progress, not its tasks: each task is a `taskSummary`, and `taskOf` appends one operation's full text.
 */
export function renderStatus(store: GraphStore, runId: string, options: { taskOf?: string; processes?: () => readonly string[] | null; audience?: 'display' | 'model' } = {}): string {
	const state = store.getState(runId);
	const frozen = store.policy(runId);
	const policy = modelPolicyLabel(frozen.input);
	const { workspace_root: workspace, supervisor_session_id: supervisorSessionId } = store.getRun(runId);
	const agents = store.agents(runId);
	// One captured instant per draw so every progress line ages the same snapshot identically.
	const now = Date.now();
	let independentReview = false;
	try { independentReview = store.review(runId) !== undefined; } catch { /* review identity unreadable */ }
	const operations = store.next(runId).operations;
	const liveness = runLiveness(store, runId, options.processes ?? readProcessTable);
	const originalBlocker = blockerFor(store, runId);
	const byAgent = new Map<string, string>();
	const byOperation = new Map<string, string>();
	const latestByAgent = new Map<string, PolicyEvent>();
	for (const event of store.events(runId, 10_000)) {
		const selected = eventPolicy(JSON.parse(event.payload_json) as Record<string, unknown>);
		if (event.agent_id && selected) latestByAgent.set(event.agent_id, selected);
	}
	const lines = [
		`run ${runId} | graph=${state.graph} | node=${state.currentNode} | status=${state.status} | round=${state.round} | fix=${state.fixIteration} | policy=${policy} | digest=${frozen.digest}${workspace ? ` | workspace=home:${workspace}` : ""}`,
		"agent | node | transport | policy | tier | model | attempt | status | current task | last activity",
	];
	const publication = state.status === 'terminal' && state.graph === 'build' ? store.buildPublication(runId) : null;
	const gates = state.graph === 'build' ? store.gateStatus(runId) : null;
	if (gates) {
		const rendered = gates.gates.map(gate => `${gate.node}=${gate.state}${gate.examinedRevision ? `@${gate.examinedRevision.slice(0, 12)}` : '@missing'}`).join(' ');
		const action = gates.blockers.length ? ` | next=fresh run required: ${gates.blockers.join('; ')}` : '';
		lines.splice(1, 0, `gates tip=${gates.tip.slice(0, 12)} | ${rendered}${action}`);
	}
	if (publication) {
		const retry = ['applied', 'no-changes'].includes(publication.state) ? '' : ` | retry op=integrate runId=${runId} operationId=${publication.operationId}${candidateArgument(store.runtimeAttemptByOperation(publication.operationId)?.candidateId ?? null)}`;
		lines.splice(1, 0, `checkout publication=${publication.state}${retry}`);
	}
	if (state.graph === 'build') lines.splice(1, 0, `review policy and evidence: ${JSON.stringify(store.reviewSummary(runId))}`);
	const review = store.reviewStatus(runId);
	if (review) lines.splice(1, 0, `independent review ${review.revision} | ${review.current ? "current" : "historical, not approval"} | verdict=${review.verdict ?? "pending"}${review.blocker ? ` | ${review.blocker}` : ""}`);
	if (!operations.length) {
		const plan = automaticView(store.automaticView?.(runId));
		if (plan) lines.push(plan);
	} else {
		for (const operation of operations) {
			let progress: VmProgress | undefined;
			const attempt = operation.runtimeAttempt;
			if (attempt?.outcome?.kind === "failed" && !attempt.candidate) {
				const { error } = attempt.outcome;
				const reason = error.startsWith('ACPX worker failed while prompting') ? 'ACPX worker failed while prompting' : classifyFailure(error).reason;
				const action = state.status === 'active' ? (store.canRetryFailedAttempt(runId, operation, error) ? 'retry' : 'cancel') : null;
				lines.push(`${operation.id} | failure=${reason}${action ? ` | next=op=${action}` : ''}`);
			}
			if (attempt) {
				const collection = store.collectionState(attempt.attemptKey);
				const worker = agents.find(agent => agent.id === attempt.agentId);
				const live = liveness.get(operation.id);
				const evidence = live?.state === 'awaiting-collect' && !turnEndFor(worker?.acpx_cancel_script).ended ? undefined : live;
				const lifecycle = workerLifecycle({ runStatus: state.status, operationStatus: operation.status, attempt, collection,
					liveness: evidence, advice: store.parkedAdvice(attempt.attemptKey), blocker: originalBlocker, diagnosis: attemptDiagnosis(store.dbPath, attempt, options.audience) });
				byOperation.set(operation.id, lifecycle.label);
				if (attempt.agentId) byAgent.set(attempt.agentId, lifecycle.label);
				if (worker?.transport === 'headless' && worker.run_directory && lifecycle.timer) {
					const view = projectWorkerProgress(progressFactsFor(worker, attempt, independentReview, { supervisorSessionId }), now);
					lines.push(`${operation.id} | ${view.summary}`);
					if (options.audience !== 'model') progress = view.progress;
				}
				lines.push(`${operation.id} | process=${lifecycle.label} | acceptance=${attempt.acceptance}${lifecycle.compact ? '\n' : ' | '}${lifecycle.detail} | cleanup=${attempt.cleanup} | candidate=${attempt.candidateId ?? "-"} | capture=${attempt.observation?.captureStatus ?? "-"} | notify=${collection.notifiedAt ?? "-"} | collect=${collection.attempts} | session=${attempt.observation?.sessionOrigin ?? "-"} | decision=${attempt.decision?.decision ?? "-"}`);
			}
			const plan = automaticView(store.automaticView?.(runId, operation.id), progress);
			if (plan) lines.push(`${operation.id} | ${plan}`);
		}
	}
	for (const input of store.runInputs(runId)) lines.push(`input ${input.name} | sha256=${input.sha256} | bytes=${input.bytes} | source=${input.sourcePath}`);
	if (agents.length === 0) lines.push("(no agents registered)");
	for (const agent of agents) {
		const route = store.routeForNode(runId, agent.node);
		const selected = latestByAgent.get(agent.id);
		const attempt = selected?.attempt ?? 0;
		const chainLength = selected?.chainLength ?? route?.chain.length ?? 0;
		const model = selected?.selectedModel ?? agent.selected_model ?? route?.chain[Math.min(attempt, Math.max(0, chainLength - 1))];
		lines.push(
			[
				agent.name,
				agent.node,
				agent.transport,
				policy,
				selected?.tier ?? route?.tier,
				model,
				chainLength ? `${attempt + 1}/${chainLength}` : "-",
				byAgent.get(agent.id) ?? agent.status,
				taskSummary(agent.current_task),
				agent.last_activity_at,
			]
				.map(cell)
				.join(" | "),
		);
	}
	if (operations.length > 0) {
		let orphaned = 0;
		lines.push("", "current operations:");
		for (const operation of operations) {
			const route = store.routeForNode(runId, operation.node);
			const label = byOperation.get(operation.id);
			const blocker = !label && (operation.status === "failed" || operation.status === "blocked") && operation.last_error ? ` | blocker=${operation.last_error}` : "";
			const live = liveness.get(operation.id);
			const missing = live?.state === "orphaned" && label === 'Worker missing — checking outcome';
			if (missing) orphaned += 1;
			const shown = label ? `${missing ? `orphaned (${live.reason}) | ` : ''}${label} | graph=${operation.status}` : operation.status;
			const briefs = store.operationBriefs(operation.id).length;
			lines.push(`${operation.id} | ${operation.node} | ${shown}${blocker}${briefs ? ` | briefs=${briefs}` : ""} | policy=${policy} | tier=${cell(route?.tier)} | chain=${cell(route?.chain.join(","))} | ${taskSummary(operation.task)}`);
		}
		if (orphaned) lines.push(`orphaned workers: ${orphaned}; ${ORPHAN_RECOVERY}`);
	}
	if (options.taskOf) {
		const operation = store.getOperation(options.taskOf);
		if (operation.run_id !== runId) throw new Error(`operation ${options.taskOf} does not belong to run ${runId}`);
		lines.push("", `task ${operation.id} sha256=${createHash("sha256").update(operation.task).digest("hex")}:`, operation.task);
	}
	const correction = strandedCorrectionCall(store, runId);
	if (correction) {
		lines.push("", `stranded: ${correction.note}`, `op=correct runId=${runId} operationId=${correction.operationId} candidateId=${correction.candidateId} verdict=${correction.verdict} reason="${correction.reason}"`);
	}
	const uncollected = uncollectedFinishedOperations(store, runId, { processes: options.processes });
	if (uncollected.length > 0) {
		lines.push("", "uncollected worker results (finished; this session does not capture them automatically):");
		for (const item of uncollected) {
			lines.push(`${item.operationId} | node=${item.node} | agent=${item.agentName} | evidence=${item.evidence} | next=call delegate_graph with op="collect" runId="${runId}" operationId="${item.operationId}", then review with op="status" and record op="decide"`);
		}
	}
	return lines.join("\n");
}

/** Renders a timestamped message and operation timeline. */
export function renderLog(store: GraphStore, runId: string, limit = 50, agent?: string): string {
	const rows = store.events(runId, limit, agent);
	if (rows.length === 0) return `(no events for ${runId})`;
	const frozenLabel = modelPolicyLabel(store.policy(runId).input);
	return rows
		.map((row) => {
			const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
			const selected = eventPolicy(payload);
			const message = payload.task ?? payload.error ?? payload.reason;
			const fallbackReason = selected?.fallbackReason ?? payload.fallbackReason ?? payload.classification;
			return [
				row.ts,
				row.type,
				`${cell(row.from_agent ?? row.from_node)} -> ${cell(row.to_agent ?? row.to_node)}`,
				`reply_to=${cell(row.reply_to)}`,
				`policy=${selected?.preset ? modelPolicyLabel({ kind: "preset", preset: selected.preset }) : selected?.inputKind ?? frozenLabel}`,
				selected?.tier ? `tier=${selected.tier}` : "",
				selected?.selectedModel ? `model=${selected.selectedModel}` : "",
				selected?.chainLength ? `attempt=${(selected.attempt ?? 0) + 1}/${selected.chainLength}` : "",
				selected?.policyDigest ? `digest=${selected.policyDigest}` : "",
				fallbackReason ? `fallback=${cell(fallbackReason)}` : "",
				message ? `message=${cell(message)}` : "",
				row.verdict ? `verdict=${row.verdict}` : "",
			]
				.filter(Boolean)
				.join(" | ");
		})
		.join("\n");
}
