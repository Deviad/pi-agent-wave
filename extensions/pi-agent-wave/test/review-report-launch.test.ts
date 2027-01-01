import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

const MODEL = 'alibaba/deepseek-v4.1-flash-1214';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({
		role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: 'fresh' as const, lock: false,
	})),
};

test('marked independent review dispatch forwards --vm-review-report that passes review_report_config', async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wave-review-report-launch-')));
	const repo = join(dir, 'repo');
	const vmImages = join(dir, 'vm-images');
	mkdirSync(repo);
	mkdirSync(vmImages);
	const dbPath = join(dir, 'graph.db');
	const git = (...args: string[]) => {
		const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git('init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'code'), 'base');
	git('add', 'code');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	writeFileSync(join(repo, 'code'), 'changed');

	const previousDb = process.env.DELEGATE_GRAPH_DB;
	const previousImages = process.env.PI_WAVE_VM_IMAGES;
	const previousNetwork = process.env.PI_WAVE_VM_NETWORK;
	const previousGeneration = process.env.PI_WAVE_VM_GENERATION;
	process.env.DELEGATE_GRAPH_DB = dbPath;
	process.env.PI_WAVE_VM_IMAGES = vmImages;
	process.env.PI_WAVE_VM_NETWORK = 'offline';
	delete process.env.PI_WAVE_VM_GENERATION;

	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('review', 'build', 'Review fixture', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, reviewPaths: ['code'], evidenceOnly: true,
		});
		const operation = store.next(runId).operations.find(item => item.node === 'review');
		assert.ok(operation);

		let capturedArgs: string[] | undefined;
		let taskPath = '';
		let tool: ToolDefinition | undefined;
		const { default: extension } = await import('../index.ts');
		extension({
			registerCommand() {},
			registerTool(t) { if (t.name === 'delegate_graph') tool = t; },
			on() {},
			sendMessage() {},
			registerMessageRenderer() {},
			async exec(command, args, options) {
				if (!args.includes('start')) {
					const result = spawnSync(command, args, { cwd: options?.cwd, encoding: 'utf8' });
					return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', killed: false };
				}
				capturedArgs = [...args];
				const runDir = args[args.indexOf('start') + 1]!;
				taskPath = join(runDir, 'task.md');
				readFileSync(taskPath, 'utf8');
				throw new Error('fixture stop before worker launch');
			},
		} as Parameters<typeof extension>[0]);

		assert.ok(tool);
		const registered = tool as unknown as { execute: (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: () => void, ctx: unknown) => Promise<{ details?: Record<string, unknown> }> };
		const result = await registered.execute('probe', { op: 'dispatch', runId, operationId: operation.id, transport: 'headless' }, undefined, () => {},
			{ cwd: repo, mode: 'headless', sessionManager: { getSessionId: () => 'owner' }, ui: { notify() {} } });
		assert.equal(result.details?.error, 'fixture stop before worker launch');
		assert.ok(capturedArgs, 'dispatch reached start argv capture');

		const flagIndex = capturedArgs.indexOf('--vm-review-report');
		assert.ok(flagIndex >= 0, `start argv must carry --vm-review-report: ${capturedArgs.filter(a => a.startsWith('--vm')).join(' ')}`);
		const rawReport = capturedArgs[flagIndex + 1]!;
		const parsed = JSON.parse(rawReport) as { revision: string; binding: unknown[] };
		const attemptKey = String(parsed.binding[5]);
		const context = store.reviewerContext(runId, operation.id, attemptKey);
		assert.ok(context);
		assert.deepEqual(parsed, { revision: context.revision, binding: context.binding });
		assert.equal(capturedArgs[capturedArgs.indexOf('--vm-review-revision') + 1], context.revision);

		const scriptsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
		const python = spawnSync('python3', ['-I', '-B', '-c', [
			'import sys, json',
			'from pathlib import Path',
			'sys.path.insert(0, sys.argv[1])',
			'import delegate_core',
			'cfg = delegate_core.review_report_config(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], "review", Path(sys.argv[6]).read_text())',
			'print(json.dumps(cfg, sort_keys=True))',
		].join('\n'), scriptsDir, rawReport, runId, operation.id, attemptKey, taskPath], { encoding: 'utf8' });
		assert.equal(python.status, 0, python.stderr);
		assert.deepEqual(JSON.parse(python.stdout.trim()), JSON.parse(JSON.stringify(parsed)));
	} finally {
		store.close();
		if (previousDb === undefined) delete process.env.DELEGATE_GRAPH_DB; else process.env.DELEGATE_GRAPH_DB = previousDb;
		if (previousImages === undefined) delete process.env.PI_WAVE_VM_IMAGES; else process.env.PI_WAVE_VM_IMAGES = previousImages;
		if (previousNetwork === undefined) delete process.env.PI_WAVE_VM_NETWORK; else process.env.PI_WAVE_VM_NETWORK = previousNetwork;
		if (previousGeneration === undefined) delete process.env.PI_WAVE_VM_GENERATION; else process.env.PI_WAVE_VM_GENERATION = previousGeneration;
		rmSync(dir, { recursive: true, force: true });
	}
});
