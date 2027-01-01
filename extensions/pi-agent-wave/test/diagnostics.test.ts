import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { GraphStore } from '../store.ts';
import * as handleDiagnosticsToolImport from '../lib/diagnostics.ts';;
import { BUILD_GRAPH } from '../graph-core.ts';
import waveExtension from '../index.ts';
import { handleDiagnosticsTool } from '../lib/diagnostics.ts';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
const DIAG_SCRIPTS_DIR = fileURLToPath(new URL('../scripts', import.meta.url));
const CLI_SCRIPT = fileURLToPath(new URL('../scripts/wave-diagnostics.ts', import.meta.url));

const MODEL = 'alibaba/deepseek-v4.1-flash-1214';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({
		role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: 'fresh' as const, lock: false,
	})),
};

function setupDir(label: string, workspaceLabel = 'repo') {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `wave-diag-${label}-`)));
	const repo = join(dir, workspaceLabel);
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
	return { dir, repo, home: join(dir, 'graph-home'), dbPath: join(dir, 'graph-home', 'delegate-graph.db') };
}

function loadTool(): ToolDefinition {
	let registered: ToolDefinition | undefined;
	const pi = new Proxy({}, {
		get: (_target, prop) => {
			if (prop === 'registerTool') {
				return (def: ToolDefinition) => { if (def.name === 'delegate_graph') registered = def; };
			}
			return () => undefined;
		},
	});
	(waveExtension as unknown as (api: unknown) => void)(pi);
	assert.ok(registered, 'delegate_graph tool registered');
	return registered!;
}

function parseToolResult(res: unknown): Record<string, unknown> {
	const r = res as { details?: Record<string, unknown>; content?: Array<{ text?: string }> };
	if (r.details && typeof r.details === 'object') return r.details;
	const text = r.content?.find((c) => typeof c.text === 'string')?.text;
	assert.ok(text, 'tool result carries JSON text');
	return JSON.parse(text) as Record<string, unknown>;
}

function initMarkedRun(dbPath: string, repo: string, options: Record<string, unknown> = {}) {
	const store = new GraphStore({ dbPath });
	try {
		return store.initRun('diag-test', 'build', 'Implement something small.', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' }, ...options,
		} as Parameters<typeof store.initRun>[5]).runId;
	} finally {
		store.close();
	}
}

function seedAttemptJournal(home: string, runId: string, attemptId: string, includeSecretSource = false): { eventIds: string[]; diagRoot: string } {
	const script = [
		'import json, sys',
		`sys.path.insert(0, ${JSON.stringify(fileURLToPath(new URL('../scripts/', import.meta.url)))})`,
		'import diag_journal, diag_summary',
		'req = json.loads(sys.stdin.read())',
		'policy = diag_journal.default_policy(private_traces=req["privateTraces"])',
		'cfg = {"runId": req["runId"], "operationId": req.get("operationId", "op_aaaaaaaa-1111-4222-8333-444444444444"), "attemptId": req["attemptId"], "diagnosticsDir": req["diagRoot"], "graphHome": req["home"], "waveRevision": "deadbeefrev"}',
		'w = diag_journal.JournalWriter(cfg, policy)',
		'ids = []',
		'e1 = w.emit("assignment", stage="assignment", actor="broker", summary="Implement task with snapshot root.", data={"model": "test/model", "logicalRoots": {"workspace": "vm-workspace", "snapshot": "snapshot"}})',
		'ids.append(e1["id"])',
		'a = w.emit("tool.action", stage="tool", actor="broker", summary="Looked up wrong root.", data={"tool": "read_files", "requestedPath": {"rootKind": "input-mount", "relativePath": "cfg.json"}, "selectedRootMode": "snapshot"})',
		'ids.append(a["id"])',
		'r = w.emit("tool.response", stage="tool", actor="broker", summary="Broker rejected lookup.", severity="warn", data={"tool": "read_files", "outcome": "missing", "reason": "snapshot.unknown-key"}, links={"requestEventId": a["id"]})',
		'ids.append(r["id"])',
		'token = None',
		'if req["privateTraces"]:',
		'    src = ("token = \\"sk-live-abcdef1234567890abcdef\\"\\n" if req["includeSecretSource"] else "x = 1\\n")',
		'    import hashlib',
		'    ref = w.put_trace("sub-1", "program", src, hashlib.sha256(src.encode()).hexdigest())',
		'    ev = w.emit("boundary", stage="provider", actor="broker", summary="program decoded", data={"boundary": "provider-decoded", "logicalSubmissionId": "sub-1", "programKind": "final-submission", "programSha256": hashlib.sha256(src.encode()).hexdigest(), "traceRef": ref})',
		'    ids.append(ev["id"])',
		'fin = w.emit("lifecycle.terminal", stage="lifecycle", actor="broker", summary="done", data={"state": "completed"}, terminal_state="completed")',
		'ids.append(fin["id"])',
		'print(json.dumps({"eventIds": ids, "diagRoot": req["diagRoot"]}))',
	].join('\n');
	const diagRoot = join(home, 'diagnostics');
	const res = spawnSync('python3', ['-B', '-c', script], {
		input: JSON.stringify({ home, runId, attemptId, privateTraces: includeSecretSource, includeSecretSource, diagRoot, scriptsDir: fileURLToPath(new URL("../scripts/", import.meta.url)) }),
		encoding: 'utf8',
	});
	assert.equal(res.status, 0, res.stderr);
	return JSON.parse(res.stdout) as { eventIds: string[]; diagRoot: string };
}

test('initRun freezes diagnostics policy by default, supports opt-out and refuses privateTraces for review', async () => {
	const { dir, repo, dbPath } = setupDir('freeze');
	try {
		const store = new GraphStore({ dbPath });
		try {
			const runDefault = store.initRun('s', 'build', 'task', POLICY, undefined, {
				dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
			}).runId;
			const p = store.diagnosticsPolicy(runDefault) as Record<string, unknown> | null;
			assert.ok(p, 'diagnostics policy frozen by default');
			assert.equal(p.summary, true);
			assert.equal(p.privateTraces, false);
			assert.equal(p.maxTotalBytes, 268435456);
			assert.equal(p.maxAttemptSummaryBytes, 4194304);

			const runOff = store.initRun('s', 'build', 'task', POLICY, undefined, {
				dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' }, diagnostics: false,
			} as Parameters<typeof store.initRun>[5]).runId;
			assert.equal(store.diagnosticsPolicy(runOff), null);

			const runTraces = store.initRun('s', 'build', 'task', POLICY, undefined, {
				dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
				diagnostics: { privateTraces: true },
			} as Parameters<typeof store.initRun>[5]).runId;
			assert.equal((store.diagnosticsPolicy(runTraces) as Record<string, unknown>).privateTraces, true);

			// Invalid budget fails before run creation.
			assert.throws(() => store.initRun('s', 'build', 'task', POLICY, undefined, {
				dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
				diagnostics: { maxTotalBytes: 1024 },
			} as Parameters<typeof store.initRun>[5]));
		} finally {
			store.close();
		}
		// Independent review refuses privateTraces via extension init (no run leaked).
		const tool = loadTool();
		const prevDb = process.env.DELEGATE_GRAPH_DB;
		process.env.DELEGATE_GRAPH_DB = dbPath;
		try {
			const res = await tool.execute('tc-private-review', {
				op: 'init', graph: 'build', story: 'independent privateTraces', task: 'review files',
				reviewPaths: ['a.py'], evidenceOnly: true, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
				modelPolicy: POLICY, diagnostics: { privateTraces: true },
			} as unknown as Parameters<typeof tool.execute>[1], undefined, undefined, {} as never);
			const out = parseToolResult(res);
			assert.ok(out.error || out.blocked || out.dispatched === false, `expected refusal, got ${JSON.stringify(out).slice(0, 200)}`);
		} finally {
			if (prevDb === undefined) delete process.env.DELEGATE_GRAPH_DB; else process.env.DELEGATE_GRAPH_DB = prevDb;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('delegate_graph op=diagnostics matches human CLI, respects grants and never mutates runs', async () => {
	const { dir, repo, home, dbPath } = setupDir('agent-api', 'origin-repo');
	const otherRepoDir = realpathSync(mkdtempSync(join(tmpdir(), 'wave-diag-investigator-')));
	const graphHomeEnv = join(home, '..', 'gh');
	void graphHomeEnv;
	try {
		mkdirSync(home, { recursive: true });
		const runId = initMarkedRun(dbPath, repo);
		const seeded = seedAttemptJournal(home, runId, 'attempt-seed-1', true);

		// Private traces never leak secret source into summary or events projection.
		const secretScript = [
			'import json, sys',
			`sys.path.insert(0, ${JSON.stringify(fileURLToPath(new URL('../scripts/', import.meta.url)))})`,
			'import diag_summary',
			`print(json.dumps(diag_summary.build_attempt_summary(${JSON.stringify(seeded.diagRoot)}, ${JSON.stringify(runId)}, 'attempt-seed-1')))`,
		].join('\n');
		const sumOut = spawnSync('python3', ['-B', '-c', secretScript], { encoding: 'utf8' });
		assert.equal(sumOut.status, 0, sumOut.stderr);
		assert.ok(!sumOut.stdout.includes('sk-live-abcdef1234567890abcdef'), 'source text must never appear in attempt summary');

		const before = spawnSync('sqlite3', ['--version'], { encoding: 'utf8' });
		void before;
		const snapshotDb = (): Record<string, number | string> => {
			const db = new DatabaseSync(dbPath, { readOnly: true });
			try {
				const tables = ['graphs', 'operations', 'runtime_attempts'];
				const counts: Record<string, number | string> = {};
				for (const t of tables) {
					counts[t] = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
				}
				counts.runStatus = String((db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string }).status);
				return counts;
			} finally { db.close(); }
		};
		const legacyRun = initMarkedRun(dbPath, repo, { diagnostics: false });
		const preCounts = snapshotDb();

		const tool = loadTool();
		const prevDb = process.env.DELEGATE_GRAPH_DB;
		const prevHome = process.env.WAVE_DIAGNOSTICS_GRAPH_HOME;
		process.env.DELEGATE_GRAPH_DB = dbPath;
		process.env.WAVE_DIAGNOSTICS_GRAPH_HOME = home;
		try {
			// Own-workspace supervising agent read summary without grant.
			const summaryRes = await tool.execute('tc-sum', {
				op: 'diagnostics', view: 'summary', runId, attemptId: 'attempt-seed-1', graphHome: home,
			} as unknown as Parameters<typeof tool.execute>[1], undefined, undefined, { cwd: repo } as never);
			const summaryBody = parseToolResult(summaryRes);
			assert.equal(summaryBody.status, 'recorded');
			assert.ok(summaryBody.report, 'summary report present');
			const report = summaryBody.report as { incidentOverview: Array<{ evidenceEventIds: string[] }>; untrustedObservations: boolean };
			assert.equal(report.untrustedObservations, true);

			// Human CLI parity on same store.
			const humanEvents = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../scripts/wave-diagnostics.ts', import.meta.url)),
				'logs', runId, '--graph-home', home, '--json'], { cwd: process.cwd(), encoding: 'utf8' });
			assert.equal(humanEvents.status, 0, humanEvents.stderr);
			const humanParsed = JSON.parse(humanEvents.stdout) as { events: Array<{ id: string }> };
			const agentEventsRes = await tool.execute('tc-ev', {
				op: 'diagnostics', view: 'events', runId, graphHome: home, limit: 100,
			} as unknown as Parameters<typeof tool.execute>[1], undefined, undefined, { cwd: repo } as never);
			const agentEventsBody = parseToolResult(agentEventsRes);
			const agentEvents = (agentEventsBody.events as Array<{ id: string }>).map((e) => e.id);
			assert.deepEqual(agentEvents, humanParsed.events.map((e) => e.id), 'human and agent event IDs identical');
			assert.ok(agentEvents.length >= 5);

			// Cross-project investigator without grant is denied.
			const foreignNoGrant = await tool.execute('tc-fng', {
				op: 'diagnostics', view: 'summary', runId, graphHome: home,
			} as unknown as Parameters<typeof tool.execute>[1], undefined, undefined, { cwd: otherRepoDir } as never);
			const denied = parseToolResult(foreignNoGrant);
			assert.notEqual(denied.status, 'recorded', 'cross-project caller without grant must not receive summary');
			assert.ok(denied.error || denied.denied === true || denied.status === 'denied');

			// Operator grants scoped access for otherRepoDir via human CLI.
			const grantCli = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../scripts/wave-diagnostics.ts', import.meta.url)),
				'grant', runId, '--scope', 'events', '--workspace', otherRepoDir, '--graph-home', home, '--json'],
			{ cwd: process.cwd(), encoding: 'utf8' });
			assert.equal(grantCli.status, 0, grantCli.stderr);
			const grantJson = JSON.parse(grantCli.stdout) as { grantId: string };
			const grantedRes = await tool.execute('tc-g', {
				op: 'diagnostics', view: 'events', runId, graphHome: home, grantId: grantJson.grantId, limit: 2,
			} as unknown as Parameters<typeof tool.execute>[1], undefined, undefined, { cwd: otherRepoDir } as never);
			const granted = parseToolResult(grantedRes);
			assert.equal(granted.status, 'recorded');
			assert.equal((granted.events as unknown[]).length, 2);
			const cursor = granted.nextCursor;
			assert.ok(typeof cursor === 'number' || typeof cursor === 'string');

			// Operator revokes grant; subsequent page fetch via cursor is denied.
			const revokeCli = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../scripts/wave-diagnostics.ts', import.meta.url)),
				'revoke', grantJson.grantId, '--graph-home', home, '--json'], { cwd: process.cwd(), encoding: 'utf8' });
			assert.equal(revokeCli.status, 0, revokeCli.stderr);
			const afterRevoke = await tool.execute('tc-ar', {
				op: 'diagnostics', view: 'events', runId, graphHome: home, grantId: grantJson.grantId, cursor, limit: 2,
			} as unknown as Parameters<typeof tool.execute>[1], undefined, undefined, { cwd: otherRepoDir } as never);
			const deniedPage = parseToolResult(afterRevoke);
			assert.notEqual(deniedPage.status, 'recorded');
			assert.ok(!('events' in deniedPage && Array.isArray(deniedPage.events) && deniedPage.events.length > 0));

			// Deletion keeps graph DB rows and returns deleted rather than recreating summaries.
			const delCli = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../scripts/wave-diagnostics.ts', import.meta.url)),
				'delete', runId, '--confirm', '--graph-home', home, '--json'], { cwd: process.cwd(), encoding: 'utf8' });
			assert.equal(delCli.status, 0, delCli.stderr);
			const delRes = await tool.execute('tc-del', {
				op: 'diagnostics', view: 'summary', runId, attemptId: 'attempt-seed-1', graphHome: home,
			} as unknown as Parameters<typeof tool.execute>[1], undefined, undefined, { cwd: repo } as never);
			assert.equal(parseToolResult(delRes).status, 'deleted');

			// Never-recorded legacy run (diagnostics disabled at init).
				const legacyRes = await tool.execute('tc-leg', {
				op: 'diagnostics', view: 'summary', runId: legacyRun, graphHome: home,
			} as unknown as Parameters<typeof tool.execute>[1], undefined, undefined, { cwd: repo } as never);
			assert.equal(parseToolResult(legacyRes).status, 'never-recorded');
		} finally {
			if (prevDb === undefined) delete process.env.DELEGATE_GRAPH_DB; else process.env.DELEGATE_GRAPH_DB = prevDb;
			if (prevHome === undefined) delete process.env.WAVE_DIAGNOSTICS_GRAPH_HOME; else process.env.WAVE_DIAGNOSTICS_GRAPH_HOME = prevHome;
		}
		const postCounts = snapshotDb();
		assert.deepEqual(postCounts, preCounts, 'diagnostics reads/deletion never mutate graphs or runtime_attempts');
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(otherRepoDir, { recursive: true, force: true });
	}
});

test('US-007 fresh-VM replay is human-only: agent tool refuses and CLI refuses without typed interactive yes', () => {
	const { home, repo } = setupDir('us007-gate');
	try {
		const toolResult = handleDiagnosticsTool({ view: 'replay-execute', runId: 'run_any', confirm: true }, repo);
		const toolBody = toolResult.details as Record<string, unknown>;
		assert.equal(toolBody.status, 'denied');
		for (const view of ['replay-preview', 'replay-approve', 'replay-execute']) {
			const blocked = handleDiagnosticsTool({ view, runId: 'run_any' }, repo);
			assert.equal((blocked.details as Record<string, unknown>).status, 'denied', view);
		}
		const cli = fileURLToPath(new URL('../scripts/wave-diagnostics.ts', import.meta.url));
		const r = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'replay', 'run_any', '--execute-in-fresh-vm', '--attempt', 'a1', '--submission', 's1', '--graph-home', home, '--json'], {
			input: 'no\n', encoding: 'utf8',
		});
		assert.notEqual(r.status, 0, 'CLI fresh-VM replay must exit nonzero when interactive approval is not yes');
		const missingFlags = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'replay', 'run_any', '--execute-in-fresh-vm', '--graph-home', home, '--json'], {
			input: 'yes\n', encoding: 'utf8',
		});
		assert.notEqual(missingFlags.status, 0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test('diagnostics tool is read-only against real bridge: grant/revoke/delete/sweep/replay refused, events/event filtered', () => {
	const tmp = mkdtempSync(join(tmpdir(), 'diag-ro-test-'));
	const gh = join(tmp, 'gh');
	const db = join(gh, 'graph.db');
	try {
		const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
		const seed = [
			'import sys, json', `sys.path.insert(0, ${JSON.stringify(script)})`, 'import diag_journal, diag_cli',
			'droot = sys.argv[1]',
			"j1 = diag_journal.JournalWriter({'diagnosticsDir': droot, 'runId': 'r-live', 'attemptId': 'a1', 'operationId': 'op-A'}, {'summary': True, 'privateTraces': False})",
			"e1 = j1.emit('tool', summary='op A call')",
			"j1.emit('lifecycle', summary='end1', terminal_state='completed')",
			"j2 = diag_journal.JournalWriter({'diagnosticsDir': droot, 'runId': 'r-live', 'attemptId': 'a2', 'operationId': 'op-B'}, {'summary': True, 'privateTraces': False})",
			"e2 = j2.emit('tool', summary='op B call')",
			"j2.emit('lifecycle', summary='end2', terminal_state='completed')",
			"g = diag_cli.handle_bridge({'bridgeAction': 'grant', 'operatorCli': True, 'runId': 'r-live', 'graphHome': sys.argv[2], 'dbPath': sys.argv[3], 'scope': 'events'})",
			"print(json.dumps({'e1': e1['id'], 'e2': e2['id'], 'grantId': g['grantId']}))",
		].join('\n');
		const seeded = spawnSync('python3', ['-B', '-c', seed, join(gh, 'diagnostics'), gh, db], { encoding: 'utf8' });
		assert.equal(seeded.status, 0, seeded.stderr);
		const { e1, e2, grantId } = JSON.parse(seeded.stdout.trim()) as { e1: string; e2: string; grantId: string };

		const { handleDiagnosticsTool } = handleDiagnosticsToolImport;
		const foreignCwd = join(tmp, 'unrelated-caller');
		mkdirSync(foreignCwd, { recursive: true });
		for (const view of ['grant', 'revoke', 'delete', 'sweep', 'replay', 'replay-approve', 'replay-execute', 'replay-preview']) {
			const res = handleDiagnosticsTool({ view, runId: 'r-live', grantId, confirm: true } as never, foreignCwd);
			assert.equal((res.details as { status?: string }).status, 'denied', `view ${view} must be denied via agent tool`);
		}

		const evs = handleDiagnosticsTool({ view: 'events', runId: 'r-live', grantId, operationId: 'op-B', graphHome: gh } as never, foreignCwd);
		const evBody = evs.details as { status?: string; events?: { id: string }[] };
		assert.equal(evBody.status, 'recorded', JSON.stringify(evBody));
		const ids = (evBody.events ?? []).map((e) => e.id);
		assert.ok(ids.includes(e2) && !ids.includes(e1), `operationId filter mismatch: ${JSON.stringify(ids)}`);

		const single = handleDiagnosticsTool({ view: 'event', runId: 'r-live', grantId, eventId: e1, graphHome: gh } as never, foreignCwd);
		const singleBody = single.details as { status?: string; event?: { id: string } };
		assert.equal(singleBody.status, 'ok', JSON.stringify(singleBody));
		assert.equal(singleBody.event?.id, e1);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test('diagnostics frozen policy supports maxAttemptTraceBytes with range checks', () => {
	const { repo, dbPath } = setupDir('trace-policy');
	const store = new GraphStore({ dbPath });
	try {
		const r1 = store.initRun('s', 'build', 'task', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
			diagnostics: { maxAttemptTraceBytes: 32768, maxTotalBytes: 1048576 },
		}).runId;
		const pol = store.diagnosticsPolicy(r1) as Record<string, unknown> | null;
		assert.ok(pol && pol.maxAttemptTraceBytes === 32768, 'maxAttemptTraceBytes must be frozen into definition_json');
		assert.throws(() => store.initRun('s2', 'build', 'task', POLICY, undefined, {
			dispatchWorkspaceRoot: repo, implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' },
			diagnostics: { maxAttemptTraceBytes: 10 },
		}), /diagnostics_invalid/);
	} finally {
		store.close();
	}
});


test('US-004 CLI logs --cursor and --follow terminate on completion, deletion and timeout; human diff shows exact text while agent diff is metadata-only', async () => {
	const { spawn } = await import('node:child_process');
	const { handleDiagnosticsTool } = await import('../lib/diagnostics.ts');
	const tmp = mkdtempSync(join(tmpdir(), 'diag-node-us004-'));
	try {
		const graphDb = join(tmp, 'graph.db');
		const diagRoot = join(tmp, 'diagnostics');
		const { GraphStore } = await import('../store.ts');
		const store = new GraphStore({ dbPath: graphDb });
		const runA = store.initRun('s-a', 'research', 'task', POLICY, undefined, { implementationSpec: false, adaptiveBuild: { version: 2, mode: 'off' } }).runId;
		store.close();
		const seedCode = [
			'import sys, hashlib',
			`sys.path.insert(0, ${JSON.stringify(DIAG_SCRIPTS_DIR)})`,
			'import diag_journal as j',
			'dr = sys.argv[1]',
			'cfg = {"runId": "runNodeU1", "operationId": "op1", "attemptId": "attN1", "diagnosticsDir": dr}',
			'w = j.JournalWriter(cfg, j.default_policy(private_traces=True))',
			't1 = w.put_trace("sub-1", "program", "print(1)", hashlib.sha256(b"print(1)").hexdigest())',
			't2 = w.put_trace("sub-2", "program", "print(1)" + chr(10) + "print(2)", hashlib.sha256(("print(1)" + chr(10) + "print(2)").encode()).hexdigest())',
			'w.emit("lifecycle", stage="lifecycle", actor="broker", summary="start 1")',
			'w.emit("boundary", stage="provider", actor="broker", summary="s1", data={"logicalSubmissionId": "sub-1", "traceRef": t1, "category": "program", "programSha256": hashlib.sha256(b"print(1)").hexdigest()})',
			'w.emit("boundary", stage="provider", actor="broker", summary="s2", data={"logicalSubmissionId": "sub-2", "traceRef": t2, "category": "program", "programSha256": hashlib.sha256(("print(1)" + chr(10) + "print(2)").encode()).hexdigest()})',
			'w.emit("lifecycle.terminal", stage="lifecycle", actor="broker", summary="done", terminal_state="completed")',
			'j.append_event(dr, "runNodeU1", "op1", "attN1", "execution.claim", summary="post terminal")',
		];
		const seed = spawnSync('python3', ['-c', seedCode.join('\n'), diagRoot], {
			encoding: 'utf8',
			env: { ...process.env, DELEGATE_GRAPH_DB: graphDb, PYTHONDONTWRITEBYTECODE: '1' },
		});
		assert.equal(seed.status, 0, seed.stderr);

		const runCli = (args: string[], extraEnv: Record<string, string> = {}) => spawnSync(
			process.execPath,
			['--experimental-strip-types', CLI_SCRIPT, ...args],
			{ encoding: 'utf8', env: { ...process.env, DELEGATE_GRAPH_DB: graphDb, PYTHONDONTWRITEBYTECODE: '1', ...extraEnv }, timeout: 60_000 },
		);

		// --cursor paginates distinct events using the real bridge cursor
		const page1 = runCli(['logs', 'runNodeU1', '--limit', '3', '--json']);
		assert.equal(page1.status, 0, page1.stderr);
		const p1 = JSON.parse(page1.stdout) as { events: Array<{ id: string }>; nextCursor: unknown };
		assert.equal(p1.events.length, 3);
		assert.ok(p1.nextCursor !== null && p1.nextCursor !== undefined, 'nextCursor present for page 1');
		const page2 = runCli(['logs', 'runNodeU1', '--limit', '3', '--cursor', String(p1.nextCursor), '--json']);
		assert.equal(page2.status, 0, page2.stderr);
		const p2 = JSON.parse(page2.stdout) as { events: Array<{ id: string }> };
		assert.ok(p2.events.length > 0, 'page 2 non-empty');
		const ids1 = new Set(p1.events.map(e => e.id));
		assert.ok(p2.events.every(e => !ids1.has(e.id)), 'page 2 has no overlap with page 1');

		// --follow on an already complete attempt stops with stopReason completed
		const fDone = runCli(['logs', 'runNodeU1', '--follow', '--json']);
		assert.equal(fDone.status, 0, fDone.stderr + fDone.stdout);
		const fd = JSON.parse(fDone.stdout) as { status: string; stopReason: string; events: unknown[] };
		assert.equal(fd.status, 'recorded');
		assert.equal(fd.stopReason, 'completed');

		// --follow on an unknown/never-recorded attempt terminates rather than looping forever
		const fNone = runCli(['logs', 'runNodeU1', '--attempt', 'att-never-exists', '--follow', '--follow-timeout-ms', '1200', '--json']);
		assert.equal(fNone.status, 0, fNone.stderr + fNone.stdout);
		const fn = JSON.parse(fNone.stdout) as { stopReason: string };
		assert.ok(['unavailable', 'timeout'].includes(fn.stopReason), `unexpected stopReason ${fn.stopReason}`);

		// --follow on a live attempt terminates when the attempt is deleted
		const seedLive = spawnSync('python3', ['-c', [
			'import sys',
			`sys.path.insert(0, ${JSON.stringify(DIAG_SCRIPTS_DIR)})`,
			'import diag_journal as j',
			'dr = sys.argv[1]',
			'import json',
			'j.append_event(dr, "runNodeU1", "opLive", "attLiveF", "assignment", summary="live follow")',
		].join('\n'), diagRoot], { encoding: 'utf8', env: { ...process.env, DELEGATE_GRAPH_DB: graphDb } });
		assert.equal(seedLive.status, 0, seedLive.stderr);
		const child = spawn(process.execPath, ['--experimental-strip-types', CLI_SCRIPT, 'logs', 'runNodeU1', '--attempt', 'attLiveF', '--follow', '--follow-timeout-ms', '8000', '--json'], {
			env: { ...process.env, DELEGATE_GRAPH_DB: graphDb, PYTHONDONTWRITEBYTECODE: '1' },
		});
		const outBuf: Buffer[] = [];
		child.stdout.on('data', d => outBuf.push(Buffer.from(d)));
		await new Promise(r => setTimeout(r, 1500));
		const del = spawnSync('python3', ['-c', [
			'import sys',
			`sys.path.insert(0, ${JSON.stringify(DIAG_SCRIPTS_DIR)})`,
			'import diag_journal as j',
			'res = j.delete_scope(sys.argv[1], sys.argv[2], sys.argv[3], confirm=True)',
			"assert res['status'] == 'deleted', res",
		].join('\n'), diagRoot, 'runNodeU1', 'attLiveF'], { encoding: 'utf8' });
		assert.equal(del.status, 0, del.stderr);
		const exitCode = await new Promise<number | null>(resolve => child.on('close', code => resolve(code)));
		assert.equal(exitCode, 0, Buffer.concat(outBuf).toString());
		const fl = JSON.parse(Buffer.concat(outBuf).toString()) as { stopReason: string };
		assert.equal(fl.stopReason, 'deleted');

		// human CLI diff shows exact unified diff for unredacted verified source versions
		const hDiff = runCli(['diff', 'runNodeU1', '--attempt', 'attN1', '--from', 'sub-1', '--submission', 'sub-2', '--json']);
		assert.equal(hDiff.status, 0, hDiff.stderr + hDiff.stdout);
		const hd = JSON.parse(hDiff.stdout) as { diffKind: string; textDiff?: string };
		assert.equal(hd.diffKind, 'exact-source');
		assert.ok(typeof hd.textDiff === 'string' && hd.textDiff.includes('+print(2)'), `expected unified diff, got ${JSON.stringify(hd).slice(0, 300)}`);

		// agent tool diff never receives original or corrected source text
		const grantR = spawnSync('python3', ['-c', [
			'import sys, json',
			`sys.path.insert(0, ${JSON.stringify(DIAG_SCRIPTS_DIR)})`,
			'import diag_access as a',

			'g = a.create_grant(sys.argv[1], sys.argv[2], scope="events")',
			'print(g["grantId"])',
		].join('\n'), diagRoot, 'runNodeU1'], { encoding: 'utf8' });
		assert.equal(grantR.status, 0, grantR.stderr);
		const grantId = grantR.stdout.trim();
		const aDiff = await handleDiagnosticsTool({ view: 'diff', runId: 'runNodeU1', attemptId: 'attN1', submissionId: 'sub-2', grantId, graphHome: tmp } as never, tmp);
		assert.equal((aDiff.details as Record<string, unknown>).status, 'recorded', JSON.stringify(aDiff.details).slice(0, 300));
		const ad = (aDiff.details as { report?: Record<string, unknown>; result?: Record<string, unknown> } | Record<string, unknown>) as Record<string, unknown>;
		const adBody = ((ad.report ?? ad.result ?? ad) as Record<string, unknown>);
		assert.equal(adBody.diffKind, 'metadata-only');
		assert.ok(!('textDiff' in adBody) || adBody.textDiff === undefined, 'agent diff must not include textDiff');
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
