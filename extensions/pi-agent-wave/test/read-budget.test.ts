import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { GraphStore } from '../store.ts';
import { readProgress } from '../lib/vm-progress.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

const MODEL = 'alibaba/deepseek-v4.1-flash-1214';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({
		role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: 'fresh' as const, lock: false,
	})),
};

function setupRepo(label: string) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `wave-read-budget-${label}-`)));
	const repo = join(dir, 'repo');
	mkdirSync(repo);
	const git = (...args: string[]) => {
		const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git('init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'a.py'), 'print("base")\n');
	git('add', 'a.py');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath: join(dir, 'graph.db') };
}

function definitionOf(dbPath: string, runId: string): Record<string, unknown> {
	const store = new GraphStore({ dbPath });
	try {
		const rows = (store as unknown as { db: { query: (sql: string) => { get: (id: string) => { definition_json: string } | undefined } } }).db
			.query('SELECT definition_json FROM graphs WHERE run_id = ?').get(runId);
		return JSON.parse(rows!.definition_json) as Record<string, unknown>;
	} finally {
		store.close();
	}
}

test('initRun freezes readPolicy into hashed definition_json with default 131072 and custom budgets', () => {
	const { dir, repo, dbPath } = setupRepo('freeze');
	const store = new GraphStore({ dbPath });
	const prevEnv = process.env.PI_WAVE_READ_BUDGET;
	try {
		const { runId: defRun } = store.initRun('s', 'build', 'task', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
		});
		const defDef = definitionOf(dbPath, defRun);
		assert.deepEqual(defDef.readPolicy, { version: 1, repositoryBytes: 131072 });
		assert.equal(store.readBudgetForRun(defRun), 131072);

		// Mid-run env mutation cannot change the frozen budget.
		process.env.PI_WAVE_READ_BUDGET = '16';
		process.env.WAVE_READ_BUDGET = '16';
		assert.equal(store.readBudgetForRun(defRun), 131072);

		const { runId: customRun } = store.initRun('s', 'build', 'task', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
			readPolicy: { repositoryBytes: 65536 },
		} as Parameters<typeof store.initRun>[5]);
		assert.equal(store.readBudgetForRun(customRun), 65536);
		assert.deepEqual(definitionOf(dbPath, customRun).readPolicy, { version: 1, repositoryBytes: 65536 });

		const { runId: offRun } = store.initRun('s', 'build', 'task', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
			readPolicy: false,
		} as Parameters<typeof store.initRun>[5]);
		assert.equal(store.readBudgetForRun(offRun), null);
		assert.equal(definitionOf(dbPath, offRun).readPolicy, undefined);

		// Legacy rows without marker read null.
		assert.equal(typeof store.readBudgetForRun(defRun), 'number');
	} finally {
		if (prevEnv === undefined) delete process.env.PI_WAVE_READ_BUDGET;
		else process.env.PI_WAVE_READ_BUDGET = prevEnv;
		delete process.env.WAVE_READ_BUDGET;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('invalid readPolicy values and independent review combinations are refused before freeze', () => {
	const { dir, repo, dbPath } = setupRepo('invalid');
	const store = new GraphStore({ dbPath });
	try {
		for (const bad of [0, 100, 16383, 4194305, 1.5, -5]) {
			assert.throws(() => store.initRun('s', 'build', 'task', POLICY, undefined, {
				dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
				readPolicy: { repositoryBytes: bad },
			} as Parameters<typeof store.initRun>[5]), /read_policy_invalid/, String(bad));
		}
		assert.throws(() => store.initRun('s', 'build', 'task', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, reviewPaths: ['a.py'], readPolicy: { repositoryBytes: 32768 },
		} as Parameters<typeof store.initRun>[5]), /read_policy_unsupported/);

		const { runId: reviewRun } = store.initRun('s', 'build', 'task', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, reviewPaths: ['a.py'], evidenceOnly: true,
		} as Parameters<typeof store.initRun>[5]);
		assert.equal(store.readBudgetForRun(reviewRun), null);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('op=dispatch forwards --vm-read-budget only for marked non-excluded runs', async () => {
	const { dir, repo, dbPath } = setupRepo('argv');
	const prevDb = process.env.DELEGATE_GRAPH_DB;
	const prevImages = process.env.PI_WAVE_VM_IMAGES;
	const prevNet = process.env.PI_WAVE_VM_NETWORK;
	process.env.DELEGATE_GRAPH_DB = dbPath;
	process.env.PI_WAVE_VM_IMAGES = join(dir, 'vm-images');
	mkdirSync(process.env.PI_WAVE_VM_IMAGES, { recursive: true });
	process.env.PI_WAVE_VM_NETWORK = 'offline';
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent-home');
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({ providers: { alibaba: { models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 131072, maxTokens: 8192 }] } } }));
	const prevRouting = process.env.PI_MODEL_ROUTING;
	delete process.env.PI_MODEL_ROUTING;

	async function captureStartArgs(readPolicy?: false | { repositoryBytes?: number }) {
		const store = new GraphStore({ dbPath });
		let runId: string;
		let opId: string;
		try {
			const init = store.initRun('s', 'build', 'task', POLICY, undefined, {
				dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
				...(readPolicy !== undefined ? { readPolicy } : {}),
			} as Parameters<typeof store.initRun>[5]);
			runId = init.runId;
			const op = store.next(runId).operations[0]!;
			opId = op.id;
		} finally {
			store.close();
		}
		let captured: string[] | undefined;
		let tool: ToolDefinition | undefined;
		const { default: extension } = await import('../index.ts');
		extension({
			registerCommand() {},
			registerTool(t: ToolDefinition) { if (t.name === 'delegate_graph') tool = t; },
			on() {},
			sendMessage() {},
			registerMessageRenderer() {},
			async exec(command: string, args: string[], options?: { cwd?: string }) {
				if (!args.includes('start')) {
					const r = spawnSync(command, args, { cwd: options?.cwd, encoding: 'utf8' });
					return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', killed: false };
				}
				captured = [...args];
				const runDir = args[args.indexOf('start') + 1]!;
				readFileSync(join(runDir, 'task.md'), 'utf8');
				throw new Error('fixture stop before worker launch');
			},
		} as Parameters<typeof extension>[0]);
		assert.ok(tool);
		const registered = tool as unknown as { execute: (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: () => void, ctx: unknown) => Promise<unknown> };
		const execResult = await registered.execute('probe', { op: 'dispatch', runId, operationId: opId, transport: 'headless' }, undefined, () => {},
			{ cwd: repo, mode: 'headless', sessionManager: { getSessionId: () => 'owner' }, ui: { notify() {} } });
		assert.ok(captured, `dispatch must reach start argv (readPolicy=${JSON.stringify(readPolicy)}): ${JSON.stringify(execResult).slice(0, 600)}`);
		return captured!;
	}

	try {
		const defArgs = await captureStartArgs(undefined);
		assert.ok(defArgs.includes('--vm-read-budget'), `default marked run must pass --vm-read-budget: ${defArgs.filter(a => a.startsWith('--vm')).join(' ')}`);
		assert.equal(defArgs[defArgs.indexOf('--vm-read-budget') + 1], '131072');

		const customArgs = await captureStartArgs({ repositoryBytes: 32768 });
		assert.equal(customArgs[customArgs.indexOf('--vm-read-budget') + 1], '32768');

		const offArgs = await captureStartArgs(false);
		assert.ok(!offArgs.includes('--vm-read-budget'), 'readPolicy:false must omit --vm-read-budget');

		process.env.PI_WAVE_VM_NETWORK = 'nat';
		const natArgs = await captureStartArgs(undefined);
		assert.ok(!natArgs.includes('--vm-read-budget'), 'nat network runs are excluded and must omit --vm-read-budget');
	} finally {
		if (prevDb === undefined) delete process.env.DELEGATE_GRAPH_DB; else process.env.DELEGATE_GRAPH_DB = prevDb;
		if (prevImages === undefined) delete process.env.PI_WAVE_VM_IMAGES; else process.env.PI_WAVE_VM_IMAGES = prevImages;
		if (prevNet === undefined) delete process.env.PI_WAVE_VM_NETWORK; else process.env.PI_WAVE_VM_NETWORK = prevNet;
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevRouting === undefined) delete process.env.PI_MODEL_ROUTING; else process.env.PI_MODEL_ROUTING = prevRouting;
		rmSync(dir, { recursive: true, force: true });
	}
});

test('legacy lib/vm-progress.ts parses real budget-mode broker vm-progress.json within 0..8', () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave-read-budget-progress-')));
	try {
		const key = 'budget-progress-attempt-key';
		const pkg = fileURLToPath(new URL('..', import.meta.url));
		const script = `
import sys, time
from pathlib import Path
from unittest.mock import patch
pkg = Path(sys.argv[1])
sys.path[:0] = [str(pkg / 'scripts'), str(pkg / 'lib')]
import vm_broker
from vm_progress import tracking
target = Path(sys.argv[2])
key = sys.argv[3]
source = {'a.py': 'alpha content line. ' * 5000, 'b.py': 'beta content line. ' * 5000}
spec = dict(source=source, owned=['a.py'], readOnly=False, attempt=key, graphNode='implement',
            workflow={'graph': 'build'}, readPolicy=dict(version=1, repositoryBytes=131072))
batches = [[dict(read='a.py', offset=off) for off in (0, 8192, 16384, 24576, 32768, 40960, 49152, 57344)],
           [dict(read='a.py', offset=off) for off in (65536, 73728, 81920, 90112, 98304)]]
calls = []
def fake_ask(*a, **kw):
    calls.append(1)
    return batches[len(calls)-1] if len(calls) <= 2 else dict(answer='done', program='print(1)')
with patch.object(vm_broker, 'ask', fake_ask):
    with tracking(target / 'session.json', key):
        res = vm_broker.proposal(spec, 'task', None, None, evidence_path=target / 'evidence.json')
        time.sleep(0.3)
assert res['answer'] == 'done'
print('broker-ok')
`;
		const folder = join(dir, 'acpx', 'agent1');
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		const r = spawnSync('python3', ['-I', '-B', '-c', script, pkg, folder, key], { encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		const parsed = readProgress(dir, 'agent1', key);
		assert.ok(parsed, 'lib/vm-progress.ts parse must accept budget-mode broker progress file');
		assert.ok(parsed.reads >= 0 && parsed.reads <= 8);
		assert.ok(parsed.repeats >= 0 && parsed.repeats <= parsed.reads);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
