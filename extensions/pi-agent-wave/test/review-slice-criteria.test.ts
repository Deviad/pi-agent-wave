import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { GraphStore, slicesFromPayload } from '../store.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { resolveAcpxPlan } from '../scripts/acpx-plan.ts';

const MODEL = 'nosuchproviderxyz/slice-criteria-fixture';
const SCOPE_FILE = 'extensions/pi-agent-wave/test/support/vm/ADAPTIVE_US010_SCOPE.md';
const SLICE_CRITERIA_MARKER = 'Accepted slice assignments (data, authoritative criteria): ';

function parsed(value: unknown): Record<string, unknown> {
	const result = value as { content: { text: string }[] };
	return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

function setup() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave-review-slices-')));
	const repo = join(root, 'repo'); mkdirSync(repo);
	const agentDir = join(root, 'agent'); mkdirSync(agentDir);
	const dbPath = join(root, 'graph.db');
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
	git('init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'budget_controller.py'), 'class BudgetController:\n    pass\n');
	git('add', '.');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	writeFileSync(join(agentDir, 'model-routing.jsonc'), JSON.stringify({
		default_tier: 'tools',
		tiers: { tools: { models: [MODEL], thinking: 'off', session: true } },
		roles: Object.fromEntries(['thinker', 'implementer', 'reviewer', 'tester', 'auditor', 'searcher'].map(role => [role, { tier: 'tools' }])),
	}));
	writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { nosuchproviderxyz: { models: [{ id: 'slice-criteria-fixture', contextWindow: 128000, maxTokens: 16384 }] } } }));
	return { root, repo, dbPath, saved: { ...process.env } };
}

async function runOrdinaryWithNarrowedSlices(root: string, repo: string, dbPath: string) {
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_WAVE_VM_IMAGES = root;
	process.env.DELEGATE_GRAPH_DB = dbPath;
	const { default: extension } = await import('../index.ts');
	let tool: Parameters<ExtensionAPI['registerTool']>[0] | undefined;
	const tasks: Record<string, string> = {};
	const pages: Record<string, string> = {};
	extension({
		registerCommand() {}, registerTool(definition) { if (definition.name === 'delegate_graph') tool = definition; }, on() {}, sendMessage() {}, registerMessageRenderer() {},
		exec: async (executable: string, args: string[], options?: { cwd?: string }) => {
			if (args.includes('start')) {
				const runDir = args[args.indexOf('start') + 1]!;
				const role = args[args.indexOf('start') + 2]!;
				tasks[role] = readFileSync(join(runDir, 'task.md'), 'utf8');
				pages[role] = existsSync(join(runDir, 'workflow-pages.json')) ? readFileSync(join(runDir, 'workflow-pages.json'), 'utf8') : '';
				throw new Error('fixture stop before worker launch');
			}
			const result = spawnSync(executable, args, { cwd: options?.cwd, encoding: 'utf8' });
			return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', killed: false };
		},
	} as unknown as ExtensionAPI);
	assert.ok(tool);
	const execute = async (params: Record<string, unknown>) => parsed(await tool!.execute('fixture', params, undefined, () => {}, { cwd: repo, mode: 'headless', ui: { notify() {} } } as unknown as ExtensionContext));

	const globalTask = 'Add a scope note while assessing BudgetController; criteria A requires can_continue() and events() methods and threshold crossing claims.';
	const init = await execute({ op: 'init', story: 'slice-criteria-story', graph: 'build', task: globalTask, dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' } });
	assert.equal(init.error, undefined, JSON.stringify(init));
	const runId = String((init.state as { runId: string }).runId);
	const store = new GraphStore({ dbPath });
	const bt = (store as unknown as { buildTree(runId: string): { path: string; revision: string } | null }).buildTree(runId)!;
	const tree = bt.path;
	const baseline = bt.revision;
	store.buildWorkspace(runId);
	const planOp = store.next(runId).operations[0]!;
	const planIdentity = resolveAcpxPlan({ runId, operationId: planOp.id, role: 'thinker', modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, transport: 'headless', herdrAgent: 'plan', herdrTabId: 'plan', herdrPaneId: 'plan' });
	store.beginRuntimeAttempt({ identity: planIdentity, sessionId: planIdentity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });

	// Planner proposes broad criteria and slice objects with stale criteria fields.
	const narrowTask = `Create ${SCOPE_FILE} under 60 lines documenting BudgetController scope only. Do not implement or add can_continue() or events() code methods.`;
	const plannerSlices = [
		{ id: 'code-budget', name: 'budget methods', task: 'Add BudgetController.can_continue() and events() methods.', ownedPaths: ['budget_controller.py'], criteria: ['can_continue() implemented', 'events() implemented'] },
	];
	const broadSlices = [...plannerSlices, { id: 'scope-doc', name: 'scope note', task: narrowTask, ownedPaths: [SCOPE_FILE], criteria: ['must expose can_continue()'] }];
	const planAnswer = store.retainRuntimeContent(Buffer.from('planned'));
	store.settleRuntimeAttempt({ attemptKey: planIdentity.attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: planIdentity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer: planAnswer, sources: [] } });
	const narrowed = [broadSlices[1]!];
	const decided = await execute({ op: 'decide', runId, operationId: planOp.id, decision: 'accepted', reason: 'narrow to doc slice only', candidateId: planCandidate(store, planIdentity.attemptKey), payload: { slices: narrowed, criteria: ['global can_continue() required'] } });
	assert.equal(decided.error, undefined, JSON.stringify(decided));

	// Implement the narrowed slice and accept it so review is reached.
	const implOp = store.next(runId).operations[0]!;
	assert.equal(implOp.node, 'implement');
	assert.equal(implOp.task, narrowTask, 'implement operation.task must equal the authoritative narrowed slice task');
	const implIdentity = resolveAcpxPlan({ runId, operationId: implOp.id, role: 'implementer', modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, transport: 'headless', herdrAgent: 'impl', herdrTabId: 'impl', herdrPaneId: 'impl' });
	store.beginRuntimeAttempt({ identity: implIdentity, sessionId: implIdentity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	const implInput = { baseDir: tree, baseRevision: baseline, attemptKey: implIdentity.attemptKey, ownedPaths: [SCOPE_FILE] };
	void tree;
	const staged = stageVmDelta(implInput, { ...implInput, edits: { [SCOPE_FILE]: '# Scope note\nBudgetController scope doc.\n' } }, new RuntimeContentStore(dbPath));
	store.settleRuntimeAttempt({ attemptKey: implIdentity.attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: implIdentity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: store.retainRuntimeContent(Buffer.from('Created scope doc only')), artifacts: [staged.manifest, ...staged.files], baseRevision: baseline } });
	const integrated = await execute({ op: 'integrate', runId, operationId: implOp.id, candidateId: implCandidateId(store, implIdentity.attemptKey) });
	assert.equal(integrated.error, undefined, JSON.stringify(integrated));
	const dec = await execute({ op: 'decide', runId, operationId: implOp.id, decision: 'accepted', reason: 'matches narrowed slice', candidateId: implCandidateId(store, implIdentity.attemptKey) });
	assert.equal(dec.error, undefined, JSON.stringify(dec));

	const reviewOp = store.next(runId).operations[0]!;
	assert.equal(reviewOp.node, 'review');
	const disp = await execute({ op: 'dispatch', runId, operationId: reviewOp.id, transport: 'headless' });
	assert.equal(disp.error, 'fixture stop before worker launch', JSON.stringify(disp));
	return { store, runId, reviewOp, narrowTask, globalTask, tasks, pages };
}

function gitRev(repo: string): string {
	return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
}
function implCandidateId(store: GraphStore, attemptKey: string): string {
	return store.runtimeAttempt(attemptKey)!.candidateId!;
}
function planCandidate(store: GraphStore, attemptKey: string): string {
	return store.runtimeAttempt(attemptKey)!.candidate!.id;
}

test('slicesFromPayload drops stale criteria and normalizes only slice task and ownedPaths', () => {
	const normalized = slicesFromPayload({
		slices: [{ id: 'a', name: 'A', task: 'only narrow task', ownedPaths: ['pkg'], criteria: ['can_continue() must exist'], bogus: 1 }],
		criteria: ['global can_continue() required'],
	});
	assert.deepEqual(normalized, [{ id: 'a', name: 'A', task: 'only narrow task', ownedPaths: ['pkg'], readOnly: false }]);
});

test('ordinary review prompt uses authoritative narrowed slice tasks, not superseded global or planner criteria', async () => {
	const { root, repo, dbPath, saved } = setup();
	let store: GraphStore | undefined;
	try {
		const out = await runOrdinaryWithNarrowedSlices(root, repo, dbPath);
		store = out.store;
		const task = out.tasks.reviewer!;
		assert.ok(task, 'review task.md captured');
		assert.ok(task.includes('Authoritative slice criteria for this review:'), 'review prompt states authoritative slice criteria precedence');
		const start = task.indexOf(SLICE_CRITERIA_MARKER);
		assert.ok(start >= 0, 'review prompt lists authoritative accepted slices');
		const after = task.slice(start + SLICE_CRITERIA_MARKER.length);
		const listJson = after.slice(0, after.indexOf('\nAssignment:'));
		const slices = JSON.parse(listJson) as { id: string; task: string; ownedPaths?: string[] }[];
		assert.deepEqual(slices, [{ id: 'scope-doc', name: 'scope note', task: out.narrowTask, ownedPaths: [SCOPE_FILE], readOnly: false }]);
		assert.deepEqual(out.store.reviewSliceAssignments(out.runId), slices);
		assert.ok(!listJson.includes('"criteria"') && !listJson.includes('code-budget') && !listJson.includes('can_continue() implemented'), 'authoritative slice list never re-injects planner criteria or unaccepted planner slices');
		assert.ok(out.pages.reviewer.includes(out.narrowTask), 'workflow report page carries the authoritative slice task beside the answer');
		assert.ok(task.startsWith(store.reviewPolicy(out.runId)!.rubric), 'keeps frozen review rubric prefix');
	} finally {
		try { store?.close(); } catch {}
		const loaded = await import('../index.ts');
		loaded.stopAutoCollector();
		rmSync(root, { recursive: true, force: true });
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});

test('reviewSliceAssignments returns empty for unknown run', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave-independent-isolate-')));
	try {
		const store = new GraphStore({ dbPath: join(root, 'graph.db') });
		try {
			assert.deepEqual(store.reviewSliceAssignments('run_missing'), []);
		} finally {
			store.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('independent reviewPaths evidence-only prompt keeps legacy Goal and constraints and no slice-criteria block', async () => {
	const { root, repo, dbPath, saved } = setup();
	process.env.DELEGATE_GRAPH_DB = dbPath;
	process.env.PI_WAVE_VM_IMAGES = join(root, 'vm-images');
	mkdirSync(join(root, 'vm-images'), { recursive: true });
	const policy = {
		input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
		routes: [{ role: 'reviewer', tier: 'exact' as const, chain: [MODEL], thinking: 'off' as const, session: 'fresh' as const, lock: false }],
	};
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('review', 'build', 'Review fixture global goal', policy, undefined, {
			dispatchWorkspaceRoot: repo, reviewPaths: ['budget_controller.py'], evidenceOnly: true,
		});
		const reviewOp = store.next(runId).operations.find(op => op.node === 'review')!;
		let taskText = '';
		const { default: extension } = await import('../index.ts');
		let tool: Parameters<ExtensionAPI['registerTool']>[0] | undefined;
		extension({
			registerCommand() {}, registerTool(t) { if (t.name === 'delegate_graph') tool = t; }, on() {}, sendMessage() {}, registerMessageRenderer() {},
			async exec(command, args, options) {
				if (!args.includes('start')) {
					const result = spawnSync(command, args, { cwd: options?.cwd, encoding: 'utf8' });
					return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', killed: false };
				}
				const runDir = args[args.indexOf('start') + 1]!;
				taskText = readFileSync(join(runDir, 'task.md'), 'utf8');
				throw new Error('fixture stop before worker launch');
			},
		} as unknown as ExtensionAPI);
		const result = parsed(await tool!.execute('probe', { op: 'dispatch', runId, operationId: reviewOp.id, transport: 'headless' }, undefined, () => {}, { cwd: repo, mode: 'headless', sessionManager: { getSessionId: () => 'owner' }, ui: { notify() {} } } as unknown as ExtensionContext));
		assert.equal(result.error, 'fixture stop before worker launch');
		assert.ok(taskText.includes(`Goal and constraints: ${JSON.stringify('Review fixture global goal')}`));
		assert.ok(!taskText.includes('Authoritative slice criteria for this review:'));
		assert.ok(!taskText.includes(SLICE_CRITERIA_MARKER));
	} finally {
		store.close();
		const loaded = await import('../index.ts');
		loaded.stopAutoCollector();
		rmSync(root, { recursive: true, force: true });
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});


test('reviewSliceAssignments falls back to persisted implement tasks when accepted planner payload has no slices', async () => {
	const { root, repo, dbPath, saved } = setup();
	let store: GraphStore | undefined;
	try {
		const out = await runOrdinaryWithNarrowedSlices(root, repo, dbPath);
		store = out.store;
		// Corrupt/empty the accepted planner payload AFTER implement operation was created.
		const raw = new (await import('node:sqlite')).DatabaseSync(dbPath);
		raw.exec("DROP TRIGGER IF EXISTS runtime_decisions_immutable_update");
	const triggerSql = raw.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND tbl_name='runtime_decisions' AND name LIKE '%immutable%'").get() as { sql?: string } | undefined;
	void triggerSql;
	raw.prepare("DELETE FROM runtime_decisions WHERE attempt_key IN (SELECT attempt_key FROM runtime_attempts WHERE run_id = ? AND operation_id IN (SELECT id FROM operations WHERE run_id = ? AND node = 'thinker_plan'))").run(out.runId, out.runId);
		raw.close();
		const fallback = store.reviewSliceAssignments(out.runId);
		assert.equal(fallback.length, 1);
		assert.equal(fallback[0]!.task, out.narrowTask);
		assert.deepEqual(fallback[0]!.ownedPaths, [SCOPE_FILE]);
	} finally {
		try { store?.close(); } catch {}
		const loaded = await import('../index.ts');
		loaded.stopAutoCollector();
		rmSync(root, { recursive: true, force: true });
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});
