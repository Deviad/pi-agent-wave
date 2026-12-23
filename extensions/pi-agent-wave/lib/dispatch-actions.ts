import type { GraphStore } from "../store.ts";

export function dispatchPage(store: GraphStore, next: ReturnType<GraphStore["next"]>, after?: string) {
	const { state, policy, operations } = next;
	const revision = store.review(state.runId)?.revision ?? null;
	const sourceGrant = operations.some(op => op.node === 'search' || op.node === 'source_search') && store.autonomousWorkflow(state.runId)?.sourceGrant;
	const actions = [];
	const blockers: string[] = [];
	let remaining = 12000;
	const start = after ? operations.findIndex(op => op.id === after) + 1 : 0;
	if (after && !start) throw new Error("stale action cursor; request next again");
	if (state.status === "active") for (const op of operations.slice(start)) {
		const selectedModel = op.route?.chain[op.model_attempt];
		const { claimed, waiting, services } = store.dispatchInfo(op);
		if (op.status !== "pending" || !selectedModel || claimed || waiting) {
			if (blockers.length < 4) blockers.push(`${op.id}: ${op.status !== "pending" ? op.runtimeAttempt?.candidate ? "decide" : op.status : claimed ? "reconcile launch" : waiting ? op.retry_not_before : "missing route"}`);
			continue;
		}
		// Even on retry, the previous collection attachment is a requirement, not a grant.
		const requiresCollection = sourceGrant && (op.node === 'search' || op.node === 'source_search');
		const dispatch = {
			op: "dispatch" as const, runId: state.runId, operationId: op.id, modelPolicy: policy.input, policyDigest: policy.digest,
			selectedModel, modelAttempt: op.model_attempt, transientAttempt: op.transient_attempts,
			...(op.retry_reason ? { retryReason: op.retry_reason } : {}), ...(op.fallback_reason ? { fallbackReason: op.fallback_reason } : {}),
			...(services.length && !requiresCollection ? { hostServices: services } : {}),
		};
		const requirement = requiresCollection ? { requiredHostService: 'wave-collection' } : {};
		const action = { node: op.node, revision, ...requirement, dispatch };
		const size = Buffer.byteLength(JSON.stringify(action, null, 2));
		if (size > remaining && actions.length) return { actions, after: actions.at(-1)!.dispatch.operationId, blockers, revision };
		if (size > remaining) throw new Error(`dispatch for ${op.id} exceeds the action page limit`);
		actions.push(action);
		remaining -= size;
	}
	return { actions, after: null, blockers, revision };
}
