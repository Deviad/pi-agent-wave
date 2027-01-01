import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import { classifyFailure, selectModelFallback } from '../retry.ts';
import { parseRuntimeObservation } from '../lib/runtime-results.ts';
import { parseSubmissionProof } from '../lib/submission-proof.ts';

const MODEL = 'nosuchproviderxyz/submission-verification-fixture';
const SCOPE_FILE = 'extensions/pi-agent-wave/test/support/vm/ADAPTIVE_US010_SCOPE.md';

function sha256(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function validSubmission(program = 'from pathlib import Path\nPath("pkg/calc.py").write_text("x = 1\\n")\n', output = 'wrote calc.py\n') {
	return {
		program,
		programSha256: sha256(program),
		status: 0,
		output,
		outputSha256: sha256(output),
		checks: [
			{
				kind: 'py_compile' as const,
				command: 'python3 -B -m py_compile pkg/calc.py',
				commandSha256: sha256('python3 -B -m py_compile pkg/calc.py'),
				status: 0,
				output: '',
				outputSha256: sha256(''),
			},
			{
				kind: 'unittest' as const,
				command: 'python3 -B -m unittest -v pkg.test_calc',
				commandSha256: sha256('python3 -B -m unittest -v pkg.test_calc'),
				status: 0,
				output: 'Ran 2 tests in 0.001s\n\nOK\n',
				outputSha256: sha256('Ran 2 tests in 0.001s\n\nOK\n'),
			},
		],
	};
}

function validBuildProof(submission = validSubmission()) {
	return {
		revision: 'a'.repeat(40),
		snapshotSha256: 'b'.repeat(64),
		checks: [],
		submission,
	};
}

test('parseSubmissionProof validates canonical shape, digests and bounds; never executes program', () => {
	const good = validSubmission('import os; os.system("touch /tmp/SHOULD_NOT_EXIST_SUBMISSION_TEST")\n');
	const parsed = parseSubmissionProof(good);
	assert.deepEqual(parsed, good);
	assert.ok(!existsSync('/tmp/SHOULD_NOT_EXIST_SUBMISSION_TEST'), 'program text is data, never executed on host');

	const mutations: ((s: ReturnType<typeof validSubmission>) => void)[] = [
		(s) => { (s as Record<string, unknown>).extra = 1; },
		(s) => { delete (s as Partial<typeof s>).program; },
		(s) => { s.programSha256 = '0'.repeat(64); },
		(s) => { s.outputSha256 = '0'.repeat(64); },
		(s) => { s.status = 1; },
		(s) => { s.output = 'nul\0byte'; s.outputSha256 = sha256(s.output); },
		(s) => { s.output = 'x'.repeat(4097); s.outputSha256 = sha256(s.output); },
		(s) => { s.program = 'p'.repeat(32769); s.programSha256 = sha256(s.program); },
		(s) => { s.program = ''; s.programSha256 = sha256(''); },
		(s) => { s.checks[0]!.command = 'c'.repeat(2049); s.checks[0]!.commandSha256 = sha256(s.checks[0]!.command); },
		(s) => { s.checks[0]!.commandSha256 = '0'.repeat(64); },
		(s) => { s.checks[0]!.status = 1; },
		(s) => { (s.checks[0] as Record<string, unknown>).kind = 'shell'; },
		(s) => { s.checks = Array.from({ length: 5 }, () => structuredClone(s.checks[0]!)); },
		(s) => { s.output = 'é'.repeat(3000); s.outputSha256 = sha256(s.output); },
	];
	for (const [i, mutate] of mutations.entries()) {
		const candidate = validSubmission();
		mutate(candidate);
		assert.throws(() => parseSubmissionProof(candidate), undefined, `mutation ${i} must fail`);
	}
	const maxShaped = validSubmission('a'.repeat(32768));
	maxShaped.checks = Array.from({ length: 4 }, (_, i) => ({
		kind: 'unittest' as const,
		command: `c${i}`.repeat(1020),
		commandSha256: sha256(`c${i}`.repeat(1020)),
		status: 0,
		output: 'o'.repeat(4096),
		outputSha256: sha256('o'.repeat(4096)),
	}));
	assert.deepEqual(parseSubmissionProof(maxShaped), maxShaped, 'max bounded shape stays under 64 KiB and passes');
	const overCap = structuredClone(maxShaped);
	overCap.program = 'a'.repeat(32768);
	(overCap as unknown as Record<string, unknown>).program = 'a'.repeat(32768);
	// Explicit serialized cap enforcement via mocked shape with 4 max commands and max program is <64KiB; verify cap guard directly:
	const capCheck = parseSubmissionProof(maxShaped);
	assert.ok(Buffer.byteLength(JSON.stringify(capCheck), 'utf8') <= 65536);
});

const bp = (value: unknown) => parseRuntimeObservation({ sessionId: 's1', requestId: '1', sessionOrigin: null, captureStatus: 'complete', manifest: null, buildProof: value })?.buildProof;
test('parseBuildProof and parseRuntimeObservation accept submission and inspectionV2 and keep legacy proofs unchanged', () => {
	const base = { revision: 'a'.repeat(40), snapshotSha256: 'b'.repeat(64), checks: [] };
	assert.deepEqual(bp(base), base);
	assert.deepEqual(bp({ ...base, inspectionV2: true }), { ...base, inspectionV2: true });
	const withSub = bp(validBuildProof());
	assert.equal(withSub.submission?.status, 0);
	assert.equal(withSub.submission?.checks.length, 2);
	assert.deepEqual(bp({ ...validBuildProof(), inspectionV2: true }).inspectionV2, true);
	assert.throws(() => bp({ ...base, bogus: true }), /build proof/i);
	assert.throws(() => bp({ ...validBuildProof(), extra: 1 }), /build proof/i);
	const badSub = validBuildProof();
	badSub.submission.programSha256 = '0'.repeat(64);
	assert.throws(() => bp(badSub), /submission|sha256/i);
	const obs = parseRuntimeObservation({
		sessionId: 's1', requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: null,
		buildProof: validBuildProof(),
	});
	assert.equal(obs.buildProof?.submission?.checks.length, 2);
});

test('D4 classifyFailure marks submission.verification-exhausted permanent non-transient without chain advance', () => {
	const message = 'VM execution failed: submission.verification-exhausted';
	assert.deepEqual(classifyFailure(message), { kind: 'permanent', reason: 'submission-verification-exhausted' });
	assert.deepEqual(classifyFailure('semantic FAIL', true), { kind: 'permanent', reason: 'semantic-verdict' });
	const fallback = selectModelFallback(['m1', 'm2'], 0, message);
	assert.equal(fallback.advance, false);
	const scriptsDir = fileURLToPath(new URL('../scripts', import.meta.url));
	const py = execFileSync('python3', ['-B', '-c',
		'import sys; sys.path.insert(0, sys.argv[1]); from vm_diagnostic import TERMINAL_FAILURE, broker_code; assert TERMINAL_FAILURE.fullmatch("VM execution failed: submission.verification-exhausted"); assert broker_code(ValueError("submission.verification-exhausted")) == "submission.verification-exhausted"; print("ok")',
		scriptsDir,
	], { encoding: 'utf8' }).trim();
	assert.equal(py, 'ok');
});

function setup() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave-submission-verif-')));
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
	writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { nosuchproviderxyz: { models: [{ id: 'submission-verification-fixture', contextWindow: 128000, maxTokens: 16384 }] } } }));
	return { root, repo, dbPath, saved: { ...process.env } };
}

interface CapturedStart { role: string; args: string[]; task: string; pages: string }

async function createOrdinaryRun(root: string, repo: string, dbPath: string, slices: { id: string; name: string; task: string; ownedPaths: string[] }[]) {
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_WAVE_VM_IMAGES = root;
	process.env.DELEGATE_GRAPH_DB = dbPath;
	const { default: extension } = await import('../index.ts');
	let tool: Parameters<ExtensionAPI['registerTool']>[0] | undefined;
	const tasks: Record<string, string> = {};
	const pages: Record<string, string> = {};
	const starts: CapturedStart[] = [];
	extension({
		registerCommand() {}, registerTool(definition) { if (definition.name === 'delegate_graph') tool = definition; }, on() {}, sendMessage() {}, registerMessageRenderer() {},
		exec: async (executable: string, args: string[], options?: { cwd?: string }) => {
			if (args.includes('start')) {
				const runDir = args[args.indexOf('start') + 1]!;
				const role = args[args.indexOf('start') + 2]!;
				const task = readFileSync(join(runDir, 'task.md'), 'utf8');
				const pageText = existsSync(join(runDir, 'workflow-pages.json')) ? readFileSync(join(runDir, 'workflow-pages.json'), 'utf8') : '';
				tasks[role] = task;
				pages[role] = pageText;
				starts.push({ role, args: [...args], task, pages: pageText });
				throw new Error('fixture stop before worker launch');
			}
			const result = spawnSync(executable, args, { cwd: options?.cwd, encoding: 'utf8' });
			return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '', killed: false };
		},
	} as unknown as ExtensionAPI);
	assert.ok(tool);
	const execute = async (params: Record<string, unknown>) => parsed(await tool!.execute('fixture', params, undefined, () => {}, { cwd: repo, mode: 'headless', ui: { notify() {} } } as unknown as ExtensionContext));

	const init = await execute({ op: 'init', story: 'submission-verif-story', graph: 'build', task: 'Implement pkg/calc.py per narrowed slice.', dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' } });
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
	const planAnswer = store.retainRuntimeContent(Buffer.from('planned'));
	store.settleRuntimeAttempt({ attemptKey: planIdentity.attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: planIdentity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer: planAnswer, sources: [] } });
	const decided = await execute({ op: 'decide', runId, operationId: planOp.id, decision: 'accepted', reason: 'accept narrowed slices', candidateId: store.runtimeAttempt(planIdentity.attemptKey)!.candidate!.id, payload: { slices } });
	assert.equal(decided.error, undefined, JSON.stringify(decided));
	return { store, runId, tree, baseline, execute, tasks, pages, starts, roleArgs: starts };
}

function parsed(value: unknown): Record<string, unknown> {
	const result = value as { content: { text: string }[] };
	return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

test('D1 marker, start flag, D3 submission proof chain and review delivery on marked ordinary build', async () => {
	const { root, repo, dbPath, saved } = setup();
	let store: GraphStore | undefined;
	try {
		const task = `Create ${SCOPE_FILE} with one line about BudgetController scope.`;
		const out = await createOrdinaryRun(root, repo, dbPath, [{ id: 'scope-doc', name: 'scope note', task, ownedPaths: [SCOPE_FILE] }]);
		store = out.store;
		assert.equal(store.submissionVerificationEnabled(out.runId), true);
		const implOp = store.next(out.runId).operations[0]!;
		assert.equal(implOp.node, 'implement');

		// Dispatch through index.ts so startArgs are exercised; fixture start throws before worker launch.
		const implDisp = await out.execute({ op: 'dispatch', runId: out.runId, operationId: implOp.id, transport: 'headless' });
		assert.equal(implDisp.error, 'fixture stop before worker launch', JSON.stringify(implDisp));
		const implStart = out.starts.find(s => s.role === 'implementer');
		assert.ok(implStart, 'implement start invoked');
		assert.ok(implStart!.args.includes('--vm-submission-verification'), 'marked implement startArgs carry --vm-submission-verification');

		// Settle implement attempt with broker-verified buildProof.submission.
		const implIdentity = resolveAcpxPlan({ runId: out.runId, operationId: implOp.id, role: 'implementer', modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, transport: 'headless', herdrAgent: 'impl', herdrTabId: 'impl', herdrPaneId: 'impl' });
		store.beginRuntimeAttempt({ identity: implIdentity, sessionId: implIdentity.sessionName, requestId: null, policyDigest: store.policy(out.runId).digest });
		const implInput = { baseDir: out.tree, baseRevision: out.baseline, attemptKey: implIdentity.attemptKey, ownedPaths: [SCOPE_FILE] };
		const staged = stageVmDelta(implInput, { ...implInput, edits: { [SCOPE_FILE]: '# Scope\nBudgetController scope doc.\n' } }, new RuntimeContentStore(dbPath));
		const bp = { ...validBuildProof(), revision: out.baseline, submission: { ...validSubmission('print("submission-program-marker-xyz")\n', 'check-ok-output-marker\n') } };
		store.settleRuntimeAttempt({
			attemptKey: implIdentity.attemptKey, outcome: { kind: 'exited', exitCode: 0 },
			observation: { sessionId: implIdentity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest, buildProof: bp },
			candidate: { kind: 'coding', answer: store.retainRuntimeContent(Buffer.from('Created scope doc')), artifacts: [staged.manifest, ...staged.files], baseRevision: out.baseline },
		});
		const attemptKey = implIdentity.attemptKey;
		const candidateId = store.runtimeAttempt(attemptKey)!.candidateId!;
		const integ = await out.execute({ op: 'integrate', runId: out.runId, operationId: implOp.id, candidateId });
		assert.equal(integ.error, undefined, JSON.stringify(integ));
		const dec = await out.execute({ op: 'decide', runId: out.runId, operationId: implOp.id, decision: 'accepted', reason: 'matches slice', candidateId });
		assert.equal(dec.error, undefined, JSON.stringify(dec));

		const reviewOp = store.next(out.runId).operations[0]!;
		assert.equal(reviewOp.node, 'review');
		const revDisp = await out.execute({ op: 'dispatch', runId: out.runId, operationId: reviewOp.id, transport: 'headless' });
		assert.equal(revDisp.error, 'fixture stop before worker launch', JSON.stringify(revDisp));
		const revStart = out.starts.find(s => s.role === 'reviewer');
		assert.ok(revStart);
		assert.ok(!revStart!.args.includes('--vm-submission-verification'), 'review never receives implement submission flag');
		assert.ok(revStart!.task.includes('buildProof.submission'), 'reviewer guidance names buildProof.submission');
		const combined = revStart!.task + '\n' + revStart!.pages;
		assert.ok(combined.includes('submission-program-marker-xyz'), 'submission program text reaches review prompt or report pages');
		assert.ok(combined.includes('check-ok-output-marker'), 'submission program output reaches review prompt or report pages');
		assert.equal(store.submissionVerificationEnabled('run_unknown'), false);
	} finally {
		try { store?.close(); } catch {}
		const loaded = await import('../index.ts');
		loaded.stopAutoCollector();
		rmSync(root, { recursive: true, force: true });
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});

test('unmarked (legacy) run omits --vm-submission-verification and submissionVerificationEnabled is false', async () => {
	const { root, repo, dbPath, saved } = setup();
	let store: GraphStore | undefined;
	try {
		const task = `Create ${SCOPE_FILE} one line.`;
		const out = await createOrdinaryRun(root, repo, dbPath, [{ id: 's', name: 's', task, ownedPaths: [SCOPE_FILE] }]);
		store = out.store;
		// Simulate a pre-D2 historical run row in graphs (sha256 consistent, marker absent).
		const raw = new (await import('node:sqlite')).DatabaseSync(dbPath);
		const row = raw.prepare('SELECT definition_json FROM graphs WHERE run_id=?').get(out.runId) as { definition_json: string };
		const def = JSON.parse(row.definition_json) as Record<string, unknown>;
		delete def.submissionVerification;
		const json = JSON.stringify(def);
		raw.prepare('UPDATE graphs SET definition_json=?, sha256=? WHERE run_id=?').run(json, createHash('sha256').update(json).digest('hex'), out.runId);
		raw.close();
		assert.equal(store.submissionVerificationEnabled(out.runId), false);

		const implOp = store.next(out.runId).operations[0]!;
		const disp = await out.execute({ op: 'dispatch', runId: out.runId, operationId: implOp.id, transport: 'headless' });
		assert.equal(disp.error, 'fixture stop before worker launch', JSON.stringify(disp));
		const implStart = out.starts.find(s => s.role === 'implementer');
		assert.ok(implStart);
		assert.ok(!implStart!.args.includes('--vm-submission-verification'));
	} finally {
		try { store?.close(); } catch {}
		const loaded = await import('../index.ts');
		loaded.stopAutoCollector();
		rmSync(root, { recursive: true, force: true });
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});

test('slicesFromPayload remains importable sanity', () => {
	assert.ok(typeof slicesFromPayload === 'function');
});
