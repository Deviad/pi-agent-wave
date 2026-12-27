import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

const scriptPath = fileURLToPath(new URL('../scripts/worker-view.ts', import.meta.url));

function fixtureDb(t: import('node:test').TestContext): { dbPath: string; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), 'wave-view-exit-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dbPath = join(dir, 'graph.db');
	const db = new DatabaseSync(dbPath);
	db.exec(`
CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT, role TEXT, selected_model TEXT, current_task TEXT, run_directory TEXT, acpx_cancel_script TEXT, agentfs_session_id TEXT, last_activity_at TEXT, acpx_attempt_key TEXT, transport TEXT);
CREATE TABLE runs (id TEXT PRIMARY KEY, supervisor_session_id TEXT);
CREATE TABLE graphs (run_id TEXT PRIMARY KEY, definition_json TEXT);
CREATE TABLE state (run_id TEXT PRIMARY KEY, status TEXT, current_node TEXT, round INTEGER, fix_iteration INTEGER);
CREATE TABLE operations (id TEXT PRIMARY KEY, run_id TEXT, status TEXT, node TEXT, round INTEGER, fix_iteration INTEGER, classifier_reason TEXT, created_at TEXT, slice_id TEXT);
CREATE TABLE runtime_attempts (attempt_key TEXT PRIMARY KEY, agent_id TEXT, run_id TEXT, operation_id TEXT, candidate_id TEXT, outcome_json TEXT, collection_failed_at TEXT, collection_notified_at TEXT, superseded_at TEXT, started_at TEXT);
CREATE TABLE runtime_decisions (attempt_key TEXT PRIMARY KEY, decision TEXT);
CREATE TABLE parked_advice (attempt_key TEXT PRIMARY KEY, state TEXT);`);
	db.close();
	return { dbPath, dir };
}

function seedAttempt(dbPath: string, dir: string, options: { runStatus: string; operationStatus: string; outcome: string | null; decision?: string }) {
	const db = new DatabaseSync(dbPath);
	const key = 'attempt-1';
	db.prepare('INSERT INTO agents (id, name, role, selected_model, current_task, run_directory, acpx_cancel_script, agentfs_session_id, last_activity_at, acpx_attempt_key, transport) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
		.run('agent-1', 'worker', 'implementer', 'provider/model', 'task', null, join(dir, 'cancel.sh'), null, new Date().toISOString(), key, 'headless');
	db.prepare('INSERT INTO runs (id, supervisor_session_id) VALUES (?,?)').run('run-1', 'viewer-session');
	db.prepare('INSERT INTO graphs (run_id, definition_json) VALUES (?,?)').run('run-1', '{}');
	db.prepare('INSERT INTO state (run_id, status) VALUES (?,?)').run('run-1', options.runStatus);
	db.prepare('INSERT INTO operations (id, run_id, status, node, round, fix_iteration, classifier_reason, created_at) VALUES (?,?,?,?,?,?,?,?)')
		.run('op-1', 'run-1', options.operationStatus, 'implement', 1, 0, null, '2026-12-24T00:00:00.000Z');
	db.prepare('INSERT INTO runtime_attempts (attempt_key, agent_id, run_id, operation_id, candidate_id, outcome_json, started_at) VALUES (?,?,?,?,?,?,?)')
		.run(key, 'agent-1', 'run-1', 'op-1', null, options.outcome, new Date().toISOString());
	if (options.decision) db.prepare('INSERT INTO runtime_decisions (attempt_key, decision) VALUES (?,?)').run(key, options.decision);
	db.close();
	return key;
}

async function spawnViewer(t: import('node:test').TestContext, dbPath: string, key: string, extraEnv: Record<string, string>) {
	const child = spawn(process.execPath, ['--experimental-strip-types', scriptPath], {
		env: { ...process.env, WAVE_VIEW_DB: dbPath, WAVE_VIEW_KEY: key, WAVE_VIEW_POLL_MS: '25', ...extraEnv },
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	let stdout = '';
	child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
	child.stderr.on('data', () => {});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
	t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
	return { child, exited, getStdout: () => stdout };
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
	return Promise.race([promise, sleep(ms).then(() => null)]);
}

test('Herdr sidebar follows the viewer pane through work, capture wait, failure and dismissal', { timeout: 15000 }, async t => {
	const { dbPath, dir } = fixtureDb(t);
	const key = seedAttempt(dbPath, dir, { runStatus: 'active', operationStatus: 'running', outcome: null });
	const bin = join(dir, 'herdr');
	const log = `${bin}.calls`;
	writeFileSync(log, '');
	writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.calls"\n', { mode: 0o700 });
	const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => line.split(' '));
	async function expectReports(count: number) {
		for (let i = 0; i < 150 && calls().length < count; i++) await sleep(20);
		assert.equal(calls().length, count);
	}
	const agent = 'wave-implementer-12345678';
	const { child, exited } = await spawnViewer(t, dbPath, key, {
		HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_BIN_PATH: bin, WAVE_VIEW_AGENT: agent,
	});
	await expectReports(1);
	await sleep(125);
	writeFileSync(join(dir, 'worker-result.json'), '{}');
	await expectReports(2);
	const db = new DatabaseSync(dbPath);
	try { db.prepare('UPDATE runtime_attempts SET collection_failed_at=?').run(new Date().toISOString()); }
	finally { db.close(); }
	await expectReports(3);
	child.stdin.write('q');
	assert.equal((await within(exited, 3000))?.code, 0);
	const identity = ['w1:p2', '--source', 'pi-agent-wave-viewer', '--agent', agent];
	assert.deepEqual(calls(), [
		...['working', 'unknown', 'blocked'].map(state => ['pane', 'report-agent', ...identity, '--state', state]),
		['pane', 'release-agent', ...identity],
	]);
});

test('unsupported Herdr sidebar does not close the viewer or retry on every poll', { timeout: 8000 }, async t => {
	const { dbPath, dir } = fixtureDb(t);
	const key = seedAttempt(dbPath, dir, { runStatus: 'active', operationStatus: 'running', outcome: null });
	const bin = join(dir, 'herdr');
	const log = `${bin}.calls`;
	writeFileSync(log, '');
	writeFileSync(bin, '#!/bin/sh\necho "$2" >> "$0.calls"\nexit 1\n', { mode: 0o700 });
	const { child, exited, getStdout } = await spawnViewer(t, dbPath, key, {
		HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_BIN_PATH: bin, WAVE_VIEW_AGENT: 'wave-reviewer-12345678',
	});
	for (let i = 0; i < 150 && getStdout().split('Running').length < 4; i++) await sleep(20);
	assert.match(getStdout(), /Running/);
	assert.equal(readFileSync(log, 'utf8'), 'report-agent\n');
	child.stdin.write('q');
	assert.equal((await within(exited, 2000))?.code, 0);
});

test('viewer exits 0 within 3s for Rejected without candidate after short dismiss grace with no stdin input', { timeout: 10000 }, async (t) => {
	const { dbPath, dir } = fixtureDb(t);
	const key = seedAttempt(dbPath, dir, { runStatus: 'active', operationStatus: 'completed', outcome: '{"kind":"exited","exitCode":0}', decision: 'rejected' });
	const { exited, getStdout } = await spawnViewer(t, dbPath, key, { WAVE_VIEW_DISMISS_GRACE_MS: '150' });
	const result = await within(exited, 3000);
	assert.ok(result, 'viewer did not exit within 3000ms');
	assert.equal(result.code, 0);
	assert.match(getStdout(), /Closing in \d+s · press Enter or q to close now/);
});

test('viewer exits 0 within 2s for Cancelled run with default grace env unset', { timeout: 10000 }, async (t) => {
	const { dbPath, dir } = fixtureDb(t);
	const key = seedAttempt(dbPath, dir, { runStatus: 'cancelled', operationStatus: 'cancelled', outcome: null });
	const { exited } = await spawnViewer(t, dbPath, key, {});
	const result = await within(exited, 2000);
	assert.ok(result, 'viewer did not exit within 2000ms');
	assert.equal(result.code, 0);
});

test('viewer stays open for Running regardless of dismiss/stale grace and exits 0 on Enter', { timeout: 10000 }, async (t) => {
	const { dbPath, dir } = fixtureDb(t);
	const key = seedAttempt(dbPath, dir, { runStatus: 'active', operationStatus: 'running', outcome: null });
	const { child, exited, getStdout } = await spawnViewer(t, dbPath, key, {
		WAVE_VIEW_DISMISS_GRACE_MS: '100', WAVE_VIEW_STALE_GRACE_MS: '100',
	});
	// Measure the grace interval from the first rendered frame, not process startup.
	if (!getStdout()) await Promise.race([once(child.stdout, 'data'), exited]);
	assert.match(getStdout(), /Running/);
	assert.equal(await within(exited, 500), null);
	assert.equal(child.exitCode, null);
	assert.equal(child.signalCode, null);
	assert.doesNotMatch(getStdout(), /Closing in/);
	child.stdin.write('\n');
	const result = await within(exited, 2000);
	assert.ok(result, 'viewer did not exit within 2000ms after Enter');
	assert.equal(result.code, 0);
});
