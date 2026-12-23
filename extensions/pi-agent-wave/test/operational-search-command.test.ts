import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decisionBrief } from "../index.ts";
import { stageVmDelta } from "../lib/runtime-staging.ts";
import { RuntimeContentStore } from "../lib/runtime-content.ts";
import { GraphStore, roleForNode } from "../store.ts";
import type { OperationalCommandSpec, ResolvedPolicy } from "../types.ts";
import { createHeadlessAcpxAttemptIdentity } from "../lib/acpx-types.ts";
import { selectAcpAgent } from "../lib/acpx-select.ts";

const MODEL = "openai-codex/gpt-5.6-sol";
const policy = { input: { kind: "model", model: MODEL, reason: "test" }, routes: ["searcher", "thinker", "auditor"].map((role) => ({ role, tier: "exact", chain: [MODEL], thinking: "high", session: true, capabilityFloor: "planning", selectionSource: "model", promoted: false, promotionReason: null })) } as unknown as ResolvedPolicy;

/** Registers, settles and accepts a runtime attempt for a pending operation, the way dispatch, collect and decide do. */
function runOperation(store: GraphStore, runId: string, operationId: string, verdict: string): void {
	const next = store.next(runId);
	const operation = next.operations.find((candidate) => candidate.id === operationId);
	if (!operation) throw new Error(`operation ${operationId} is not pending`);
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId, role: roleForNode(operation.node), modelAttempt: operation.model_attempt, transientAttempt: operation.transient_attempts, selectedModel: MODEL, agent: selectAcpAgent(MODEL) });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: next.policy.digest });
	const answer = store.retainRuntimeContent(Buffer.from(`answer\n\nVERDICT: ${verdict}\n`));
	store.settleRuntimeAttempt({ attemptKey: identity.attemptKey, outcome: { kind: "exited", exitCode: 0 }, candidate: { kind: "research", answer, sources: [] }, observation: { sessionId: identity.sessionName, requestId: "1", sessionOrigin: "created", captureStatus: "complete", manifest: null } });
	store.decideRuntimeCandidate({ attemptKey: identity.attemptKey, decision: "accepted", reason: "test", verdict });
}

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): GraphStore {
	const dir = mkdtempSync(join(tmpdir(), "operational-command-"));
	dirs.push(dir);
	return new GraphStore({ dbPath: join(dir, "graph.db") });
}

function command(id: string, ownedPaths: string[]): OperationalCommandSpec {
	return {
		id,
		name: `Source ${id}`,
		command: { executable: "node", args: ["/opt/search.mjs", "--source", id], cwd: "/work" },
		ownedPaths,
	};
}

describe("operational command persistence", () => {
	test("initializes one writable operation per structured command", () => {
		const store = fixture();
		const input = [command("linkedin", ["/tmp/linkedin-results.json"]), command("indeed", ["/tmp/indeed-results.json"])];
		const state = store.initRun("source sweep", "operations", "Run exact sources", undefined, input);
		const operations = store.next(state.runId).operations;
		assert.equal(operations.length, 2);
		assert.equal(operations.every((operation) => operation.node === "source_search" && operation.read_only === 0), true);
		const linkedin = operations.find((operation) => operation.slice_id === "linkedin");
		assert.deepEqual(JSON.parse(linkedin!.command_json!), input[0]!.command);
		assert.deepEqual(JSON.parse(linkedin!.owned_paths_json), input[0]!.ownedPaths);
		store.close();
	});

	test("rejects missing commands and overlapping writable ownership", () => {
		const store = fixture();
		assert.throws(() => store.initRun("missing", "operations", "Run", undefined, []), /at least one structured command/);
		assert.throws(
			() => store.initRun("overlap", "operations", "Run", undefined, [command("linkedin", ["/tmp/shared.sqlite"]), command("indeed", ["/tmp/shared.sqlite"])]),
			/owned by both/,
		);
		store.close();
	});

	test("joins every source before creating synthesis and audit operations", () => {
		const store = fixture();
		const state = store.initRun("join", "operations", "Run", policy, [command("linkedin", ["/tmp/linkedin.json"]), command("indeed", ["/tmp/indeed.json"])]);
		const sources = store.next(state.runId).operations;
		runOperation(store, state.runId, sources[0]!.id, "DONE");
		assert.equal(store.getState(state.runId).currentNode, "source_search");
		runOperation(store, state.runId, sources[1]!.id, "DONE");
		assert.equal(store.getState(state.runId).currentNode, "thinker_synthesize");
		const synthesis = store.next(state.runId).operations[0]!;
		runOperation(store, state.runId, synthesis.id, "DONE");
		assert.equal(store.getState(state.runId).currentNode, "audit");
		store.close();
	});

	for (const first of ["BLOCKED", "DONE"]) test(`a blocked source prevents synthesis even when the first reply is ${first}`, () => {
		const store = fixture();
		try {
			const { runId } = store.initRun("partial", "operations", "Run both", policy, [command("a", ["a.json"]), command("b", ["b.json"])]);
			const [a, b] = store.next(runId).operations;
			const last = first === "DONE" ? "BLOCKED" : "DONE";
			runOperation(store, runId, a.id, first);
			assert.equal(store.getState(runId).status, "active");
			assert.deepEqual(store.next(runId).operations.filter(op => op.status === "pending").map(op => op.id), [b.id]);
			runOperation(store, runId, b.id, last);
			assert.equal(store.getState(runId).status, "blocked");
			assert.equal(store.getState(runId).currentNode, "source_search");
			assert.deepEqual([store.getOperation(a.id).verdict, store.getOperation(b.id).verdict], [first, last]);
			assert.ok(store.operations(runId).every(op => op.node === "source_search"));
		} finally { store.close(); }
	});

	for (const observed of ['missing', 'wrong content', 'matched']) test(`only a staged matching checkpoint supports DONE: ${observed}`, () => {
		const store = fixture();
		try {
			const cwd = dirname(store.dbPath);
			const path = 'out/check.json';
			const source = { id: 's', name: 'Report', command: { cwd, executable: 'python3', args: ['-c', 'private program'] }, ownedPaths: [join(cwd, 'out')], checkpoint: join(cwd, path) };
			const { runId } = store.initRun('checked', 'operations', 'Observe results', policy, [source]);
			const start = () => {
				const [op] = store.next(runId).operations;
				const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleForNode(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: selectAcpAgent(MODEL) });
				const sessionId = identity.sessionName;
				store.beginRuntimeAttempt({ identity, sessionId, requestId: null, policyDigest: store.policy(runId).digest });
				return { op, attemptKey: identity.attemptKey, observation: { sessionId, requestId: '1', sessionOrigin: 'created' as const, captureStatus: 'complete' as const } };
			};
			const { op, attemptKey, observation } = start();
			const baseRevision = 'vm-create-only';
			const input = { baseDir: cwd, attemptKey, baseRevision, ownedPaths: ['out'] };
			const staged = stageVmDelta(input, { ...input, edits: { [path]: '{"jobsSaved":0,"status":"empty"}' } }, new RuntimeContentStore(store.dbPath));
			const outcome = { kind: 'exited' as const, exitCode: 0 };
			const answer = store.retainRuntimeContent(Buffer.from('empty\nVERDICT: DONE'));
			const checkpoint = observed === 'missing' ? null : { path, content: observed === 'matched' ? staged.files[0] : answer, jobsSaved: 0, status: 'empty' };
			store.settleRuntimeAttempt({ attemptKey, outcome, candidate: { kind: 'operational', answer, artifacts: [staged.manifest, ...staged.files], baseRevision, checkpoint }, observation: { ...observation, manifest: staged.manifest } });
			const current = store.workflowCapsule(runId, op.id, 'supervisor', attemptKey);
			assert.deepEqual(current.ownedPaths, ['out']);
			assert.ok(!JSON.stringify(current).includes(cwd) && !JSON.stringify(current).includes('private program'));
			assert.deepEqual(current.checkpoint, { declared: path, observed: checkpoint });
			assert.equal(current.history.decisions.length, 0);
			store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
			const done = { attemptKey, decision: 'accepted' as const, verdict: 'DONE', reason: 'inspected', payload: { coverage: 'complete', conflicts: [] } };
			if (observed !== 'matched') {
				assert.throws(() => store.decideRuntimeCandidate(done), /checkpoint/);
				assert.equal(store.runtimeAttempt(attemptKey).decision, null);
				return;
			}
			store.decideRuntimeCandidate(done);
			const synth = start();
			assert.equal(synth.op.node, 'thinker_synthesize');
			const sourceFact = { sliceId: 's', coverage: 'complete', conflicts: [], destinations: ['out'], checkpoint: current.checkpoint };
			assert.deepEqual(store.workflowCapsule(runId, synth.op.id, 'worker').history.decisions[0].source, sourceFact);
			const quoted = store.retainRuntimeContent(Buffer.from('observations\nVERDICT: PASS'));
			const attempt = store.settleRuntimeAttempt({ attemptKey: synth.attemptKey, outcome, candidate: { kind: 'research', answer: quoted, sources: [] }, observation: { ...synth.observation, manifest: null } });
			const brief = decisionBrief(store, runId, synth.op.id, attempt);
			assert.equal(brief.verdict, null);
			assert.deepEqual(brief.decide, { op: 'decide', runId, operationId: synth.op.id, candidateId: attempt.candidateId, decision: 'accepted | rejected', reason: '<required: why the answer is accepted or rejected>', verdict: 'DONE' });
			store.decideRuntimeCandidate({ ...done, attemptKey: synth.attemptKey });
			const [audit] = store.next(runId).operations;
			assert.equal(audit.node, 'audit');
			const facts = store.workflowCapsule(runId, audit.id, 'worker').history.decisions;
			assert.deepEqual(facts.find(fact => fact.id === op.id)?.source, sourceFact);
			runOperation(store, runId, audit.id, 'PASS');
			assert.equal(store.getState(runId).status, 'terminal');
		} finally { store.close(); }
	});

	test("rejects physical ownership overlap through a symlinked parent", () => {
		const dir = mkdtempSync(join(tmpdir(), "operational-symlink-"));
		dirs.push(dir);
		const physical = join(dir, "physical");
		mkdirSync(physical);
		const alias = join(dir, "alias");
		symlinkSync(physical, alias);
		const store = new GraphStore({ dbPath: join(dir, "graph.db") });
		assert.throws(() => store.initRun("symlink-overlap", "operations", "Run", undefined, [command("one", [join(physical, "shared.sqlite")]), command("two", [join(alias, "shared.sqlite")])]), /owned by both/);
		store.close();
	});

	test("preserves existing build and research initialization", () => {
		const store = fixture();
		assert.equal(store.initRun("build", "build", "Plan", undefined, undefined).currentNode, "thinker_plan");
		assert.equal(store.initRun("research", "research", "Research", undefined, undefined).currentNode, "thinker_split");
		store.close();
	});
});
