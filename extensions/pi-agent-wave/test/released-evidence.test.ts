import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphStore, roleForNode } from '../store.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { publicEvidence } from '../lib/public-evidence.ts';
import { releasedEvidence } from '../lib/released-evidence.ts';

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'wave-release-'));
	const graph = new GraphStore({ dbPath: join(root, 'graph.db') });
	t.after(() => { graph.close(); rmSync(root, { recursive: true, force: true }); });
	const model = 'openai-codex/gpt-5.6-sol';
	const { runId } = graph.initRun('release', 'research', 'Collect', {
		input: { kind: 'model', model, reason: 'offline' },
		routes: ['thinker', 'searcher'].map(role => ({ role, tier: 'exact', chain: [model], thinking: 'high',
			session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })),
	}, undefined);
	function settle() {
		const next = graph.next(runId);
		const op = next.operations[0]!;
		const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleForNode(op.node),
			modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
		graph.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: next.policy.digest });
		const answer = graph.retainRuntimeContent(Buffer.from('finding'));
		return graph.settleRuntimeAttempt({ attemptKey: identity.attemptKey, outcome: { kind: 'exited', exitCode: 0 },
			candidate: { kind: 'research', answer, sources: [] }, observation: { sessionId: identity.sessionName,
				requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: null } });
	}
	const plan = settle();
	graph.decideRuntimeCandidate({ attemptKey: plan.attemptKey, decision: 'accepted', reason: 'one source',
		payload: { slices: [{ id: 'a', name: 'a', task: 'collect' }] } });
	const producer = settle();
	const scope = { runId, profileDigest: 'a'.repeat(64) };
	let time = 100;
	const revoked = new Set<string>();
	const now = () => time;
	const evidence = publicEvidence(scope, { now, freshnessMs: 1000, canRead: reader => !revoked.has(reader), canDiscover: () => false });
	const put = (itemKey: string) => evidence.put(scope, { sourceKey: 'catalog', itemKey, safeUrl: 'https://catalog.example/',
		fetchedUtc: new Date(time).toISOString(), mode: 'json', status: 'complete', excerpt: 'café', locator: 'name', omissions: [] });
	const evidenceId = put('item');
	const otherId = put('other');
	evidence.release(scope, evidenceId, producer.attemptKey);
	evidence.release(scope, otherId, plan.attemptKey);
	const request = { producerId: producer.operationId, candidateId: producer.candidateId!, evidenceId, expires: 200 };
	const sharing = (recipients: string[]) => releasedEvidence(graph, evidence, scope, recipients, now);
	function accept(grantRecipient = true) {
		graph.decideRuntimeCandidate({ attemptKey: producer.attemptKey, decision: 'accepted', reason: 'reviewed' });
		const recipient = graph.next(runId).operations[0]!.id;
		if (grantRecipient) {
			evidence.release(scope, evidenceId, recipient);
			evidence.release(scope, otherId, recipient);
		}
		return recipient;
	}
	return { runId, request, otherId, sharing, accept, plan, settle,
		revoke: (reader = producer.attemptKey) => revoked.add(reader), expire: () => { time = 200; } };
}

test('M28: only the declared current successor can read the original public snapshot', t => {
	const f = fixture(t);
	const recipient = f.accept();
	const broker = f.sharing([recipient]);
	const ref = broker.release(f.request, recipient);
	const reader = { runId: f.runId, operationId: recipient };
	const citation = broker.read(ref, reader);
	assert.equal(citation.excerpt, 'café');
	assert.equal(ref.size, Buffer.byteLength(citation.excerpt));
	assert.equal(ref.contentDigest, citation.contentDigest);
	assert.equal(ref.classification, 'public');
	assert.ok(Object.isFrozen(ref) && Object.isFrozen(citation) && Object.isFrozen(citation.omissions));
	assert.throws(() => broker.read({ ...ref }, reader), /source_denied/);
	assert.throws(() => broker.read(Object.freeze({ ...ref, contentDigest: '0'.repeat(64) }), reader), /source_denied/);
	assert.throws(() => broker.read(ref, { ...reader, runId: 'other' }), /source_denied/);
	assert.throws(() => broker.read(ref, { ...reader, operationId: f.request.producerId }), /source_denied/);
	f.expire();
	assert.throws(() => broker.read(ref, reader), /source_denied/);
	assert.throws(() => broker.release(f.request, recipient), /source_denied/);
});

test('M28: require acceptance, declared edge, exact candidate and current public permission', t => {
	const f = fixture(t);
	assert.throws(() => f.sharing(['future']).release(f.request, 'future'), /source_denied/);
	const recipient = f.accept();
	const recipients: string[] = [];
	const denied = f.sharing(recipients);
	recipients.push(recipient);
	assert.throws(() => denied.release(f.request, recipient), /source_denied/);
	const broker = f.sharing(recipients);
	assert.throws(() => broker.release({ ...f.request, candidateId: f.plan.candidateId! }, recipient), /source_denied/);
	assert.throws(() => broker.release({ ...f.request, producerId: f.plan.operationId, candidateId: f.plan.candidateId! }, recipient), /source_denied/);
	assert.throws(() => broker.release({ ...f.request, evidenceId: '/mutable' }, recipient), /source_denied/);
	assert.throws(() => broker.release({ ...f.request, evidenceId: f.otherId }, recipient), /source_denied/);
	const ref = broker.release(f.request, recipient);
	f.revoke();
	assert.throws(() => broker.read(ref, { runId: f.runId, operationId: recipient }), /source_denied/);
});

test('M28: declaring a recipient does not grant access to producer evidence', t => {
	const f = fixture(t);
	const recipient = f.accept(false);
	assert.throws(() => f.sharing([recipient]).release(f.request, recipient), /source_denied/);
});

test('M28: recipient-only revocation blocks subsequent reads and new releases', t => {
	const f = fixture(t);
	const recipient = f.accept();
	const broker = f.sharing([recipient]);
	const reader = { runId: f.runId, operationId: recipient };
	const ref = broker.release(f.request, recipient);
	assert.equal(broker.read(ref, reader).excerpt, 'café');
	f.revoke(recipient);
	assert.throws(() => broker.read(ref, reader), /source_denied/);
	assert.throws(() => broker.release(f.request, recipient), /source_denied/);
});

test('M28: a settled consumer cannot reuse its handle', t => {
	const f = fixture(t);
	const recipient = f.accept();
	const broker = f.sharing([recipient]);
	const ref = broker.release(f.request, recipient);
	f.settle();
	assert.throws(() => broker.read(ref, { runId: f.runId, operationId: recipient }), /source_denied/);
});
