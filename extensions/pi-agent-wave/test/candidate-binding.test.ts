import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Value } from 'typebox/value';
import type { TSchema } from 'typebox';
import { fixtureAnswer } from './support/review-report.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';

const model = 'openai-codex/gpt-5.6-sol';
const session = 'fixture-session';
const ownedPaths = ['code', 'new'];
const accepted = { decision: 'accepted', reason: 'checked' };
const rejected = { decision: 'rejected', reason: 'wrong change' };
const slices = [{ id: 'one', name: 'one', task: 'edit', ownedPaths }];
type Request = Record<string, unknown>;
type Tool = {
	parameters: TSchema;
	execute(id: string, request: Request, signal: undefined, update: undefined, ctx: object): Promise<{ content: { text: string }[] }>;
};

async function fixture(t: TestContext, workspaceModel: 'projection' | 'branch' = 'projection') {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'binding-')));
	const env = { ...process.env };
	t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });
	const dbPath = process.env.DELEGATE_GRAPH_DB = join(dir, 'graph.db');
	mkdirSync(process.env.PI_CODING_AGENT_DIR = join(dir, 'agent'));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q'); writeFileSync(join(repo, 'code'), 'original'); git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	const store = new GraphStore({ dbPath });
	t.after(() => store.close());
	const { runId } = store.initRun('binding', 'build', 'fixture', {
		input: { kind: 'model', model, reason: 'offline' },
		routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })),
	}, undefined, { dispatchWorkspaceRoot: repo, supervisorSessionId: session, workspaceModel, adaptiveBuild: { version: 2, mode: 'off' }, implementationSpec: false });
	const tree = store.buildWorkspace(runId)!;
	assert.notEqual(tree, repo);
	const { default: extension } = await import(`../index.ts?binding=${runId}`);
	let tool: Tool | undefined;
	const exec = t.mock.fn(async () => { throw new Error('unexpected external command'); });
	extension({ registerCommand() {}, on() {}, registerMessageRenderer() {}, sendMessage() {}, exec,
		registerTool(definition: Tool) { tool = definition; } });
	assert.ok(tool);
	const registered = tool;
	const getSessionId = t.mock.fn(() => session);
	const spies = {
		apply: t.mock.method(GraphStore.prototype, 'applyRuntimeIntegration'),
		undo: t.mock.method(GraphStore.prototype, 'undoRuntimeIntegration'),
		decide: t.mock.method(GraphStore.prototype, 'decideRuntimeCandidate'),
		publish: t.mock.method(GraphStore.prototype, 'publishBuild'),
		// Stop before any worker launch even on the defective path.
		advance: t.mock.method(GraphStore.prototype, 'authorizedSuccessors', () => []),
		agents: t.mock.method(GraphStore.prototype, 'agents'), exec, getSessionId,
	};
	async function call(request: Request) {
		const result = await registered.execute('binding', { runId, ...request }, undefined, undefined, { sessionManager: { getSessionId }, cwd: repo });
		return JSON.parse(result.content[0].text);
	}
	async function success(request: Request) {
		const result = await call(request);
		assert.equal(result.error, undefined, result.error);
		return result;
	}
	function begin(node: string, path = 'code') {
		const op = store.next(runId).operations.find(o => o.node === node && (node !== 'implement' || JSON.parse(o.owned_paths_json).includes(path)))!;
		assert.ok(op, node);
		const role = BUILD_GRAPH.nodes.find(n => n.name === node)!.role;
		const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role, modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
		store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
		return identity;
	}
	function settle(node: string, verdict?: string) {
		const { operationId, attemptKey, sessionName } = begin(node);
		const outcome = { kind: 'exited' as const, exitCode: 0 };
		const observation = { sessionId: sessionName, requestId: '1', sessionOrigin: 'created' as const, captureStatus: 'complete' as const };
		if (node === 'implement') {
			const baseRevision = git(tree, 'rev-parse', 'HEAD');
			const input = { baseDir: tree, baseRevision, attemptKey, ownedPaths };
			const staged = stageVmDelta(input, { ...input, edits: { code: 'approved', new: 'added' } }, new RuntimeContentStore(dbPath));
			store.settleRuntimeAttempt({ attemptKey, outcome, observation: { ...observation, manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
		} else {
			const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, verdict ? `fixture\nVERDICT: ${verdict}` : 'fixture')));
			store.settleRuntimeAttempt({ attemptKey, outcome, observation, candidate: { kind: 'research', answer, sources: [] } });
		}
		const candidateId = store.runtimeAttempt(attemptKey).candidateId;
		assert.ok(candidateId);
		return { operationId, candidateId };
	}
	async function coding(sibling = false) {
		const plan = settle('thinker_plan');
		const work = sibling ? [...slices, { id: 'two', name: 'two', task: 'other', ownedPaths: ['other'] }] : slices;
		await success({ op: 'decide', ...plan, ...accepted, payload: { slices: work } });
		const code = settle('implement');
		if (sibling) {
			begin('implement', 'other');
			assert.equal(store.liveSiblingOperations(code.operationId).length, 1);
		}
		return { plan, code };
	}
	async function audit() {
		const { code } = await coding();
		await success({ op: 'integrate', ...code });
		await success({ op: 'decide', ...code, ...accepted });
		for (const [node, verdict] of [['review', 'PASS'], ['test', 'GREEN']]) {
			await success({ op: 'decide', ...settle(node, verdict), ...accepted, verdict });
		}
		return { code, audit: settle('audit', 'PASS') };
	}
	function snapshot() {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const journal = db.prepare("SELECT 1 FROM sqlite_master WHERE name='runtime_integrations'").get()
				? db.prepare('SELECT id,state,direction,error,override_reason FROM runtime_integrations ORDER BY id').all() : [];
			return {
				state: store.getState(runId), publication: store.buildPublication(runId), journal,
				events: store.events(runId).map(e => [e.id, e.type]),
				operations: store.operations(runId).map(({ id, status, last_error }) => {
					const attempt = store.runtimeAttemptByOperation(id);
					return [id, status, last_error, attempt?.attemptKey, attempt?.processState, attempt?.acceptance, attempt?.decision?.decision];
				}),
				files: [repo, tree].map(root => !existsSync(root) ? null : [git(root, 'rev-parse', 'HEAD'), ...ownedPaths.map(name => existsSync(join(root, name)) ? readFileSync(join(root, name)) : null)]),
				calls: Object.fromEntries(Object.entries(spies).map(([name, spy]) => [name, spy.mock.callCount()])),
			};
		} finally { db.close(); }
	}
	async function mismatch(request: Request, candidateId: string) {
		const before = snapshot();
		const { error } = await call({ ...request, candidateId });
		// Every tool call reads the session once to re-arm the collector, independently of autoDispatch.
		before.calls.getSessionId++;
		const after = snapshot();
		assert.deepEqual(after.calls, before.calls, `unexpected side effect for ${request.op}: ${JSON.stringify(after.calls)} vs ${JSON.stringify(before.calls)}`);
		assert.deepEqual(after, before);
		assert.match(error, /\[candidate_id_mismatch\]/);
		assert.ok(error.includes(request.operationId) && error.includes(request.op));
		assert.match(error, /inspect|status|review/i);
		assert.ok(!error.includes(candidateId));
	}
	return { registered, runId, call, success, settle, coding, audit, mismatch, repo, tree, spies };
}

for (const op of ['integrate', 'decide']) test(`${op}: exact candidate binding and public schema`, async t => {
	const f = await fixture(t);
	const { code, plan } = await f.coding();
	const request = { op, runId: f.runId, operationId: code.operationId, ...accepted };
	assert.ok(Value.Check(f.registered.parameters, request));
	assert.ok(Value.Check(f.registered.parameters, { ...request, ...code }));
	for (const candidateId of ['', null, 42]) assert.equal(Value.Check(f.registered.parameters, { ...request, candidateId }), false);
	const id = code.candidateId;
	for (const stale of [plan.candidateId, 'fabricated-secret', id.toUpperCase(), id.slice(0, -1), ` ${id} `]) await f.mismatch(request, stale);
	if (op === 'decide') await f.success({ op: 'integrate', ...code });
	await f.success({ ...request, ...code });
});

test('integrate: wrong ID cannot override a live sibling', async t => {
	const f = await fixture(t);
	const { code, plan } = await f.coding(true);
	const request = { op: 'integrate', ...code };
	assert.match((await f.call(request)).error, /sibling/);
	const override = { ...request, overrideRunningSiblings: true, reason: 'confirmed stopped' };
	await f.mismatch(override, plan.candidateId);
	assert.equal((await f.success(override)).integration.overrideReason, override.reason);
});

for (const op of ['integrate', 'decide']) test(`${op}: mismatched rejection preserves applied files`, async t => {
	const f = await fixture(t);
	const { code, plan } = await f.coding();
	assert.equal((await f.success({ op: 'integrate', operationId: code.operationId })).integration.state, 'applied');
	assert.equal(readFileSync(join(f.tree, 'new'), 'utf8'), 'added');
	const request = { op, ...code, ...rejected };
	await f.mismatch(request, plan.candidateId);
	const result = await f.success(request);
	if (op === 'decide') assert.equal(result.attempt.acceptance, 'rejected');
	else {
		assert.equal(result.integration.state, 'rolled_back');
		assert.equal(readFileSync(join(f.tree, 'code'), 'utf8'), 'original');
		assert.equal(existsSync(join(f.tree, 'new')), false);
	}
});

test('decide: stale plan cannot create slices', async t => {
	const f = await fixture(t);
	const request = { op: 'decide', ...f.settle('thinker_plan'), ...accepted, payload: { slices } };
	await f.mismatch(request, 'stale-plan');
	assert.equal((await f.success(request)).next.operations[0].node, 'implement');
});

test('decide: stale autoDispatch acceptance cannot resolve the session or start review', async t => {
	const f = await fixture(t);
	const { code, plan } = await f.coding();
	await f.success({ op: 'integrate', ...code });
	const request = { op: 'decide', ...code, ...accepted, autoDispatch: true };
	await f.mismatch(request, plan.candidateId);
	assert.equal((await f.success(request)).next.operations[0].node, 'review');
	assert.equal(f.spies.advance.mock.callCount(), 1);
});

test('decide: stale terminal audit cannot publish or close tabs', async t => {
	const f = await fixture(t);
	const { code, audit } = await f.audit();
	for (const candidateId of [undefined, audit.candidateId]) {
		const request = { op: 'decide', operationId: audit.operationId, candidateId, ...accepted };
		assert.match((await f.call(request)).error, /requires a verdict/);
		assert.match((await f.call({ ...request, verdict: 'INVALID' })).error, /not INVALID/);
	}
	const request = { op: 'decide', ...audit, ...accepted, verdict: 'PASS' };
	await f.mismatch(request, code.candidateId);
	assert.equal((await f.success(request)).publication.state, 'applied');
	assert.equal(readFileSync(join(f.repo, 'code'), 'utf8'), 'approved');
});

test('decide: stale branch gates require a fresh run, not a publication retry', async t => {
	const f = await fixture(t, 'branch');
	const { audit } = await f.audit();
	execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'later tip'], { cwd: f.tree });
	const result = await f.success({ op: 'decide', ...audit, ...accepted, verdict: 'PASS' });
	assert.equal(result.state.status, 'terminal');
	assert.equal(result.publication.state, 'blocked');
	assert.match(result.publication.reason, /fresh run is required/);
	assert.equal(Object.hasOwn(result.publication, 'retry'), false);
	assert.equal(readFileSync(join(f.repo, 'code'), 'utf8'), 'original');
});

test('integrate: publication retry binds the accepted audit, even after publication', async t => {
	const f = await fixture(t);
	const { code, audit } = await f.audit();
	const file = join(f.repo, 'code');
	writeFileSync(file, 'operator');
	const result = await f.success({ op: 'decide', operationId: audit.operationId, ...accepted, verdict: 'PASS' });
	assert.equal(result.state.status, 'terminal');
	assert.equal(result.publication.state, 'blocked');
	assert.deepEqual(result.publication.retry, { op: 'integrate', runId: f.runId, operationId: audit.operationId, candidateId: audit.candidateId });
	assert.equal(readFileSync(file, 'utf8'), 'operator');
	writeFileSync(file, 'original');
	const retry = { op: 'integrate', ...audit };
	await f.mismatch(retry, code.candidateId);
	assert.equal((await f.success(retry)).publication.state, 'applied');
	assert.equal(readFileSync(file, 'utf8'), 'approved');
	await f.mismatch(retry, code.candidateId);
	assert.equal((await f.success({ op: 'integrate', operationId: audit.operationId })).publication.state, 'applied');
});
