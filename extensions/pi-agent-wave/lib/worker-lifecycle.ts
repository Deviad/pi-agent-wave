import type { GraphStore } from '../store.ts';
import { failureDiagnostic } from './failure-diagnostic.ts';
import type { Liveness } from './liveness.ts';
import type { RuntimeAttempt } from './runtime-results.ts';

interface Snapshot {
	runStatus: string;
	operationStatus: string;
	attempt: {
		outcome: { kind: string; exitCode?: number | null } | null;
		candidateId: string | null;
		decision: { decision: string } | null;
		supersededAt: string | null;
	} | null;
	collection: { failedAt: string | null; notifiedAt?: string | null } | null;
	diagnosis?: string;
	liveness?: Liveness;
	advice: { state: string; claimId?: string | null; reason?: string | null } | null;
	blocker: string;
}

export function rejectedBlocker(id: string, slice: string | null): string {
	const safe = (value: string) => /^[\w.-]{1,128}$/.test(value) ? value : 'unknown';
	return `rejected ${safe(id)}${slice ? ` slice=${safe(slice)}` : ''}`;
}

export function blockerFor(store: GraphStore, runId: string): string {
	const rejected = store.operations(runId, true).find(op => (op.status === 'failed' || op.status === 'blocked') && op.classifier_reason === 'candidate-rejected');
	return rejected ? rejectedBlocker(rejected.id, rejected.slice_id) : 'unknown';
}

export function workerLifecycle({ runStatus, operationStatus, attempt, collection, liveness, advice, blocker, diagnosis }: Snapshot) {
	const parked = ['blocked', 'awaiting_user', 'deferred'].includes(runStatus);
	const summary = advice?.state === 'answered' || advice?.state === 'unavailable' ? advice.state
		: parked && !collection?.notifiedAt && attempt?.outcome && !attempt.decision && !attempt.supersededAt &&
			(operationStatus === 'running' || (operationStatus === 'failed' && attempt.outcome.kind === 'failed')) ? 'pending' : 'none';
	function show(label: string, viewer: 'refresh' | 'dismiss' | 'close', visible = true, reason = '') {
		const detail = `run=${runStatus} | blocker=${blocker} | summary=${summary}${reason ? ` | ${reason}` : ''}`;
		return { label, timer: label === 'Running', refresh: viewer === 'refresh', visible, viewer, detail };
	}
	const outcome = attempt?.outcome;
	const captured = outcome?.kind === 'exited' && attempt?.candidateId;
	if (attempt?.supersededAt) return show('Superseded', captured ? 'close' : 'dismiss', false);
	if (outcome?.kind === 'cancelled' || operationStatus === 'cancelled' || runStatus === 'cancelled') return show('Cancelled', 'dismiss', false);
	if (attempt?.decision) return show(attempt.decision.decision === 'accepted' ? 'Accepted' : 'Rejected', captured ? 'close' : 'dismiss', false);
	if (captured) return show('Saved — awaiting decision', 'close');
	if (outcome) {
		const reason = outcome.kind === 'exited' ? 'exit without retained candidate'
			: typeof outcome.exitCode === 'number' ? `worker exit code ${outcome.exitCode}` : 'see retained failure evidence';
		return show(outcome.kind === 'interrupted' ? 'Interrupted' : 'Failed', 'dismiss', true, diagnosis ? `${reason} | ${diagnosis}` : reason);
	}
	if (collection?.failedAt) return show('Capture failed', 'dismiss', true, 'op=collect to recover');
	if (liveness?.state === 'awaiting-collect') return show('Finished — awaiting capture', 'refresh');
	if (liveness?.state === 'orphaned') return show('Worker missing — checking outcome', 'refresh', true, liveness.reason);
	if (attempt && collection && liveness?.state === 'alive') return show('Running', 'refresh');
	return show('Unknown', 'refresh', true, liveness?.state === 'unknown' ? liveness.reason : 'missing worker evidence');
}

export function attemptDiagnosis(dbPath: string, attempt: RuntimeAttempt): string | undefined {
	return attempt.outcome?.kind === 'failed'
		? `${failureDiagnostic(dbPath, attempt, attempt.outcome.error)} | attempt=${attempt.attemptKey}` : undefined;
}

export function lifecycleFor(store: GraphStore, attempt: RuntimeAttempt, liveness?: Liveness) {
	return workerLifecycle({ runStatus: store.getState(attempt.runId).status, operationStatus: store.getOperation(attempt.operationId).status,
		attempt, collection: store.collectionState(attempt.attemptKey), liveness, advice: store.parkedAdvice(attempt.attemptKey),
		diagnosis: attemptDiagnosis(store.dbPath, attempt), blocker: blockerFor(store, attempt.runId) });
}
