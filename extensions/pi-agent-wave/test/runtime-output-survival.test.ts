import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RuntimePublicCapture } from "../lib/runtime-capture.ts";

const SESSION_ID = "sess-box5-survival";

interface Hierarchy {
	readonly root: string;
	readonly runDir: string;
	readonly attemptDir: string;
	readonly outputDir: string;
	readonly markersDir: string;
	readonly supervisor: ChildProcess;
	readonly supervisorPid: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch { return false; }
}
function groupAlive(pgid: number): boolean {
	try {
		const out = execFileSync("ps", ["-eo", "pgid=,stat="], { encoding: "utf8" });
		for (const line of out.split("\n")) {
			const m = line.trim().match(/^(\d+)\s+(\S+)/);
			if (m && Number(m[1]) === pgid && !m[2].startsWith("Z")) return true;
		}
		return false;
	} catch { return false; }
}

function killGroup(pgid: number): void {
	try { process.kill(-pgid, "SIGKILL"); } catch { /* already exited */ }
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 12_000, diagnostics?: () => string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(30);
	}
	throw new Error(`timed out waiting for: ${message}${diagnostics ? `\n${diagnostics()}` : ""}`);
}

async function startHierarchy(label: string, transportDetached: boolean): Promise<Hierarchy> {
	const root = mkdtempSync(join(tmpdir(), `wave-box5-${label}-`));
	const graphHome = join(root, "graph-home");
	mkdirSync(graphHome, { recursive: true, mode: 0o700 });
	const runDir = join(graphHome, "runs", `delegate-graph-herdr-run-box5-${label}`);
	const attemptDir = join(runDir, "attempt");
	const outputDir = join(attemptDir, "runtime-output");
	const markersDir = join(root, "markers");
	mkdirSync(markersDir, { recursive: true, mode: 0o700 });

	// Worker runs in its own session/process group (os.setsid then exec node) so killing its group never touches transport.
	const workerScript = [
		"import { writeFileSync } from 'node:fs';",
		"const markersDir = process.argv.at(-1);",
		`const sessionId = ${JSON.stringify(SESSION_ID)};`,
		"const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
		"send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: markersDir, mcpServers: [] } });",
		"send({ jsonrpc: '2.0', id: 1, result: { sessionId } });",
		"send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'stream' }] } });",
		"let k = 0;",
		"const timer = setInterval(() => {",
		"  k += 1;",
		"  const text = `CHUNK-${k}-`;",
		"  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\\n', () => {",
		"    try { writeFileSync(`${markersDir}/chunk-${k}`, String(k)); } catch {}",
		"  });",
		"  if (k >= 400) clearInterval(timer);",
		"}, 50);",
		"writeFileSync(`${markersDir}/worker.pid`, String(process.pid));",
	].join("\n");

	const transportScript = [
		"import { writeFileSync } from 'node:fs';",
		"import { join } from 'node:path';",
		"import { runRuntimeProcess } from " + JSON.stringify(new URL("../lib/runtime-process.ts", import.meta.url).href) + ";",
		"const [attemptDir, markersDir] = process.argv.slice(2);",
		"writeFileSync(`${markersDir}/transport.pid`, String(process.pid));",
		"const launcher = 'import os,sys; os.setsid(); os.execv(sys.argv[1], sys.argv[1:])';",
		"const workerCode = " + JSON.stringify(workerScript) + ";",
		"try {",
		"  await runRuntimeProcess({",
		"    executable: 'python3',",
		"    args: ['-B', '-c', launcher, process.execPath, '--input-type=module', '-e', workerCode, markersDir],",
		"    cwd: attemptDir,",
		"    env: { ...process.env, DELEGATE_GRAPH_DB: join(attemptDir, '..', '..', '..', 'delegate-graph.db') },",
		"    outputDir: join(attemptDir, 'runtime-output'),",
		"    identity: { attemptKey: 'attempt-box5', sessionId: " + JSON.stringify(SESSION_ID) + ", requestId: null },",
		"    timeoutMs: 60000,",
		"  });",
		"} catch (err) {",
		"  try { writeFileSync(`${markersDir}/transport-error.txt`, String(err)); } catch {}",
		"}",
		"setInterval(() => {}, 1000);",
	].join("\n");
	const transportFile = join(root, "transport.mjs");
	writeFileSync(transportFile, transportScript, { mode: 0o600 });
	const transportErrFd = openSync(join(markersDir, "transport.stderr"), "w", 0o600);

	const supervisorScript = [
		"import { spawn } from 'node:child_process';",
		"import { closeSync, openSync, writeFileSync } from 'node:fs';",
		"const [transportFile, attemptDir, markersDir, detachedFlag] = process.argv.slice(2);",
		"const errFd = openSync(`${markersDir}/transport.stderr`, 'w');",
		"const child = spawn(process.execPath, ['--experimental-strip-types', transportFile, attemptDir, markersDir], { stdio: ['ignore', 'ignore', errFd], detached: detachedFlag === '1' });",
		"closeSync(errFd);",
		"child.unref();",
		"writeFileSync(`${markersDir}/supervisor.pid`, String(process.pid));",
		"setInterval(() => {}, 1000);",
	].join("\n");
	const supervisorFile = join(root, "supervisor.mjs");
	writeFileSync(supervisorFile, supervisorScript, { mode: 0o600 });
	const supervisorErrFd = openSync(join(markersDir, "supervisor.stderr"), "w", 0o600);
	const supervisor = spawn(process.execPath, [supervisorFile, transportFile, attemptDir, markersDir, transportDetached ? "1" : "0"], {
		stdio: ["ignore", "ignore", supervisorErrFd],
		detached: true,
	});
	closeSync(supervisorErrFd);
	closeSync(transportErrFd);
	supervisor.unref();
	assert.ok(supervisor.pid, "supervisor pid assigned");

	const hierarchy: Hierarchy = { root, runDir, attemptDir, outputDir, markersDir, supervisor, supervisorPid: supervisor.pid };
	await waitFor(
		() => existsSync(join(markersDir, "worker.pid")) && existsSync(join(markersDir, "transport.pid")),
		"worker and transport pids written",
		12_000,
		() => ["supervisor.stderr", "transport.stderr", "transport-error.txt"]
			.filter((name) => existsSync(join(markersDir, name)))
			.map((name) => `${name}: ${readFileSync(join(markersDir, name), "utf8")}`)
			.join("\n"),
	);
	return hierarchy;
}

function cleanupHierarchy(h: Hierarchy): void {
	for (const name of ["worker.pid", "transport.pid", "supervisor.pid"]) {
		try { killGroup(Number(readFileSync(join(h.markersDir, name), "utf8").trim())); } catch { /* missing */ }
	}
	try { h.supervisor.kill("SIGKILL"); } catch { /* ignore */ }
	rmSync(h.root, { recursive: true, force: true });
}

function expectedPrefixFromAnswer(answer: string): { count: number; expected: string } {
	const match = /^(?:CHUNK-(\d+)-)+$/.exec(answer);
	assert.ok(match !== null, `answer is a concatenation of CHUNK-k- markers, got ${JSON.stringify(answer.slice(0, 80))}`);
	const parts = answer.split("CHUNK-").filter((part) => part.length > 0).map((part) => Number(part.slice(0, part.indexOf("-"))));
	assert.deepEqual(parts, Array.from({ length: parts.length }, (_, i) => i + 1), "chunks 1..M are contiguous with no gaps");
	return { count: parts.length, expected: parts.map((k) => `CHUNK-${k}-`).join("") };
}

function replayStream(streamBytes: Buffer): string {
	const pieces: Buffer[] = [];
	const capture = new RuntimePublicCapture(
		{ attemptKey: "attempt-box5", sessionId: SESSION_ID, requestId: null },
		(text) => { pieces.push(Buffer.from(text)); },
	);
	capture.write(streamBytes);
	capture.finish();
	return Buffer.concat(pieces).toString("utf8");
}

test("§3.6 box 5: runtime-output/public-answer.txt and worker.stdout.ndjson survive worker process group death mid-prompt", async () => {
	const h = await startHierarchy("worker", true);
	try {
		const answerPath = join(h.outputDir, "public-answer.txt");
		const stdoutPath = join(h.outputDir, "worker.stdout.ndjson");
		await waitFor(() => existsSync(answerPath) && readFileSync(answerPath, "utf8").includes("CHUNK-4-"), "4 chunks retained in public-answer.txt");
		const workerPid = Number(readFileSync(join(h.markersDir, "worker.pid"), "utf8").trim());
		const transportPid = Number(readFileSync(join(h.markersDir, "transport.pid"), "utf8").trim());
		assert.ok(workerPid > 0 && transportPid > 0 && workerPid !== transportPid);
		assert.ok(pidAlive(-workerPid), "worker process group exists before kill");

		killGroup(workerPid);

		// Transport and supervisor are outside the worker process group and survive it.
		assert.ok(pidAlive(transportPid), "transport survives worker group death");
		assert.ok(pidAlive(h.supervisorPid), "supervisor survives worker group death");

		const answer = readFileSync(answerPath, "utf8");
		const stream = readFileSync(stdoutPath);
		assert.ok(statSync(stdoutPath).size > 0 && answer.length > 0, "both files present and non-empty");
		const { count, expected } = expectedPrefixFromAnswer(answer);
		assert.ok(count >= 4, `at least 4 chunks retained, got ${count}`);
		assert.equal(answer, expected);
		assert.equal(replayStream(stream), answer, "worker.stdout.ndjson replays to exact retained answer");
	} finally {
		cleanupHierarchy(h);
	}
});

test("§3.6 box 5: runtime-output files survive transport process group death without finish() running", async () => {
	const h = await startHierarchy("transport", true);
	try {
		const answerPath = join(h.outputDir, "public-answer.txt");
		const stdoutPath = join(h.outputDir, "worker.stdout.ndjson");
		await waitFor(() => existsSync(answerPath) && readFileSync(answerPath, "utf8").includes("CHUNK-4-"), "4 chunks retained before transport kill");
		const transportPid = Number(readFileSync(join(h.markersDir, "transport.pid"), "utf8").trim());
		const workerPid = Number(readFileSync(join(h.markersDir, "worker.pid"), "utf8").trim());
		assert.ok(pidAlive(-transportPid), "transport group exists before kill");
		assert.ok(transportPid !== h.supervisorPid && transportPid !== workerPid);

		killGroup(transportPid);
		await waitFor(() => !groupAlive(transportPid), "transport process group dead (non-zombie) after SIGKILL", 10_000);
		assert.ok(pidAlive(h.supervisorPid), "supervisor still alive");

		// Give the orphaned worker a moment to keep writing into the broken pipe and exit on EPIPE.
		await sleep(300);
		const answer = readFileSync(answerPath, "utf8");
		const stream = readFileSync(stdoutPath);
		assert.ok(statSync(stdoutPath).size > 0 && answer.length > 0, "both files non-empty after transport death without finish()");
		assert.equal(existsSync(join(h.outputDir, "runtime-output.json")), false, "clean finish never ran (no runtime-output.json)");
		assert.equal(existsSync(join(h.outputDir, "runtime-output.pending")), false, "no runtime-output.pending written on abrupt kill (finish() never started)");
		const { count } = expectedPrefixFromAnswer(answer);
		assert.ok(count >= 4, `at least 4 chunks retained, got ${count}`);
		assert.equal(replayStream(stream), answer, "worker.stdout.ndjson replays to exact retained answer");
	} finally {
		cleanupHierarchy(h);
	}
});

test("§3.6 box 5: runtime-output files survive supervisor process group death (transport inside supervisor group)", async () => {
	const h = await startHierarchy("supervisor", false);
	try {
		const answerPath = join(h.outputDir, "public-answer.txt");
		const stdoutPath = join(h.outputDir, "worker.stdout.ndjson");
		await waitFor(() => existsSync(answerPath) && readFileSync(answerPath, "utf8").includes("CHUNK-4-"), "4 chunks retained before supervisor kill");
		const transportPid = Number(readFileSync(join(h.markersDir, "transport.pid"), "utf8").trim());
		// Transport is in supervisor's process group because detached=false.
		assert.ok(pidAlive(-h.supervisorPid), "supervisor process group exists");

		killGroup(h.supervisorPid);
		await waitFor(() => !groupAlive(h.supervisorPid), "supervisor process group dead (non-zombie) after SIGKILL", 10_000);
		await waitFor(() => !groupAlive(transportPid), "transport died with supervisor group (non-zombie)", 10_000);

		await sleep(300);
		const answer = readFileSync(answerPath, "utf8");
		const stream = readFileSync(stdoutPath);
		assert.ok(statSync(stdoutPath).size > 0 && answer.length > 0, "both files non-empty after supervisor group death");
		assert.equal(existsSync(join(h.outputDir, "runtime-output.json")), false, "clean finish never ran (no runtime-output.json)");
		assert.equal(existsSync(join(h.outputDir, "runtime-output.pending")), false, "no runtime-output.pending written on abrupt kill (finish() never started)");
		const { count } = expectedPrefixFromAnswer(answer);
		assert.ok(count >= 4, `at least 4 chunks retained, got ${count}`);
		assert.equal(replayStream(stream), answer, "worker.stdout.ndjson replays to exact retained answer");
	} finally {
		cleanupHierarchy(h);
	}
});
