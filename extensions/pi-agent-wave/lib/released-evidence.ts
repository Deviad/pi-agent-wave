import { decideTransition } from '../graph-core.ts';
import type { GraphStore } from '../store.ts';
import { denied } from './collection-profile.ts';
import type { publicEvidence } from './public-evidence.ts';

type Evidence = ReturnType<typeof publicEvidence>;
type Release = Readonly<{ producerId: string; candidateId: string; evidenceId: string; expires: number }>;
type Reader = Readonly<{ runId: string; operationId: string }>;
export type EvidenceRef = Release & Reader & Readonly<{
	classification: 'public'; contentDigest: string; size: number;
}>;

/** Host-only, per frozen run/profile. The gateway records the producing attempt as reader.
 * Only the supervisor releases; bind read's reader from the broker, never worker arguments. */
export function releasedEvidence(graph: GraphStore, evidence: Pick<Evidence, 'lookup'>,
	{ runId, profileDigest }: Parameters<Evidence['lookup']>[0], recipients: readonly string[], now: () => number) {
	const declared = new Set(recipients);
	const issued = new WeakSet<EvidenceRef>();

	function checked({ producerId, candidateId, evidenceId, expires }: Release, recipient: string) {
		if (!declared.has(recipient) || !Number.isSafeInteger(expires) || !(now() < expires)) denied();
		const state = graph.getState(runId);
		const producer = graph.getOperation(producerId);
		const attempt = graph.runtimeAttemptByOperation(producerId);
		if (state.status !== 'active' || producer.run_id !== runId || producer.status !== 'completed' ||
			attempt?.acceptance !== 'accepted' || attempt.processState !== 'exited' || !attempt.candidateId ||
			attempt.candidateId !== candidateId) denied();
		const edge = decideTransition({ ...state, currentNode: producer.node, round: producer.round,
			fixIteration: producer.fix_iteration, allComplete: true, verdict: producer.verdict ?? undefined });
		if (edge.kind !== 'advance' || edge.nextNode !== state.currentNode || edge.round !== state.round ||
			edge.fixIteration !== state.fixIteration) denied();
		const consumer = graph.operations(runId, true).find(op => op.id === recipient);
		const active = graph.runtimeAttemptByOperation(recipient);
		if (!consumer || (consumer.status !== 'pending' && consumer.status !== 'running') ||
			(active && active.processState !== 'running')) denied();
		const scope = { runId, profileDigest };
		if (!evidence.lookup(scope, evidenceId, attempt.attemptKey)) denied();
		return evidence.lookup(scope, evidenceId, recipient) ?? denied();
	}

	return {
		release({ producerId, candidateId, evidenceId, expires }: Release, operationId: string): EvidenceRef {
			const request = { producerId, candidateId, evidenceId, expires };
			const citation = checked(request, operationId);
			const ref: EvidenceRef = Object.freeze({ ...request, runId, operationId, classification: 'public',
				contentDigest: citation.contentDigest, size: Buffer.byteLength(citation.excerpt) });
			issued.add(ref);
			return ref;
		},
		read(ref: EvidenceRef, reader: Reader) {
			if (!issued.has(ref) || reader.runId !== runId || reader.operationId !== ref.operationId) denied();
			const citation = checked(ref, ref.operationId);
			if (citation.contentDigest !== ref.contentDigest || Buffer.byteLength(citation.excerpt) !== ref.size) denied();
			return citation;
		},
	};
}
