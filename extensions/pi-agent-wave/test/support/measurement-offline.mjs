/** Copied as index.ts ONLY into the disposable CLI rehearsal package. No worker launcher. */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GraphStore } from './store.ts';
import { createHeadlessAcpxAttemptIdentity } from './lib/acpx-types.ts';
import { selectAcpAgent } from './lib/acpx-select.ts';

export default function register(pi) {
	const dbPath = process.env.DELEGATE_GRAPH_DB;
	const root = dirname(dbPath);
	const workers = new Map();
	const model = process.argv[process.argv.indexOf('--model') + 1];
	const policy = { input: { kind: 'model', model, reason: 'offline' }, routes: ['thinker', 'searcher'].map(role => ({ role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })) };
	function invoke(store, { op, runId, operationId, story, task, verdict, payload }) {
		appendFileSync(join(process.env.HOME, 'trace'), JSON.stringify({ root, op }) + '\n');
		if (op === 'init') return { state: store.initRun(story, 'research', task, policy) };
		if (op === 'next') return store.next(runId);
		const operation = store.getOperation(operationId);
		if (op === 'dispatch') {
			const role = operation.node === 'search' ? 'searcher' : 'thinker';
			const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role, modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: selectAcpAgent(model) });
			const runDirectory = join(root, 'runs', `delegate-graph-herdr-${operationId}`);
			const dir = join(runDirectory, 'acpx', 'fake');
			mkdirSync(dir, { recursive: true });
			const policyDigest = store.policy(runId).digest;
			const agentId = store.registerAgent({ runId, name: operationId, node: operation.node, role, transport: 'headless', policyDigest, selectedModel: model, modelAttempt: 0, currentTask: task ?? operation.task,
				acpAgent: identity.agent, acpxRecordId: operationId, acpxSessionId: operationId, acpxState: 'alive', acpxAttemptKey: identity.attemptKey,
				agentFsSessionId: operationId, agentFsDbPath: join(dir, 'delta.db'), acpxCancelScript: join(dir, 'cancel-acpx.sh'), runDirectory });
			store.beginRuntimeAttempt({ identity, sessionId: operationId, requestId: null, policyDigest, agentId });
			workers.set(operationId, runDirectory);
			return { dispatched: true };
		}
		const { attemptKey } = store.runtimeAttemptByOperation(operationId);
		if (op === 'decide') return store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'offline', verdict, payload });
		rmSync(workers.get(operationId), { recursive: true });
		if (op === 'cancel') {
			store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'cancelled', signal: null } });
			store.cancelRunningOperations(runId, 'offline');
			return { status: store.getState(runId).status, failed: [], cancelled: [operationId] };
		}
		if (op !== 'collect') throw new Error('unexpected operation');
		const binding = createHash('sha256').update(attemptKey).digest('hex');
		const dir = join(root, 'evidence', runId);
		mkdirSync(dir, { recursive: true });
		const diagnostic = { version: 1, binding, calls: 1, validatedReplies: 1, rejectedReplies: 0, events: [], correction: null };
		writeFileSync(join(dir, `proposal-${binding}.json`), JSON.stringify({ version: 1, binding, runId, operationId, diagnostic, coverage: 'complete' }), { mode: 0o600 });
		if (process.env.SCENARIO === 'summary' && process.argv.includes('--evidence-dir')) {
			const path = process.argv[process.argv.indexOf('--evidence-dir') + 1];
			writeFileSync(join(path, 'summary.md'), 'PRIVATE_MARKER', { mode: 0o600 });
		}
		const answer = store.retainRuntimeContent(Buffer.from('PRIVATE_MARKER'));
		if (process.env.SCENARIO === 'failure' && operation.node === 'thinker_synthesize') {
			store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'failed', error: 'PRIVATE_MARKER', exitCode: 1 } });
		} else store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, candidate: { kind: 'research', answer, sources: [] }, observation: { sessionId: operationId, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: null } });
		return { attempt: store.runtimeAttemptByOperation(operationId) };
	}
	pi.registerTool({ async execute(_id, params) {
		const store = new GraphStore({ dbPath });
		try { return { content: [{ text: JSON.stringify(invoke(store, params)) }] }; }
		catch (error) { console.error(error); throw error; }
		finally { store.close(); }
	} });
}
