/**
 * Live integration proof for tasks/handoff-second-write-pass.md.
 *
 * Drives a real repository build through a genuine review FAIL -> fix iteration -> SECOND WRITE,
 * with live models on the frozen auto routes (implement=deepseek, review/test/audit per tier).
 * The fixture is deliberately two-pass: the first implement slice is minimal (greet only) while the
 * run task also requires farewell, so the reviewer's FAIL is a real finding (farewell absent), not a
 * fabricated verdict. The fix iteration then rewrites the SAME accepted files; that second write must
 * settle and integrate over the applied first write instead of failing "VM destination exists".
 *
 * Only --execute spends provider credit. Evidence is written under agent-output/second-write-live-<stamp>/.
 * --home drives the home/create-only workspace mode (workspaceRoot under $HOME, no Git, relative owned
 * paths), exercising the settlement-side vmAppliedBase projection; the default is repository mode.
 * This file is test-only and is not part of the package `files` list.
 */
import { spawnSync, execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, statSync, rmSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { RuntimeContentStore } from "../../lib/runtime-content.ts";
import { makeScratchDir } from "../../lib/agent-paths.mjs";

const flag = (name: string) => process.argv.includes(name);
const option = (name: string, fallback: string) => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };
const mode = flag("--execute") ? "execute" : flag("--preflight") ? "preflight" : "dry-run";
const homeMode = flag("--home");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const evidenceDir = resolve(option("--evidence", join(process.cwd(), "..", "..", "agent-output", `second-write-live-${stamp}`)));
// Repository scratch uses the shared SCRATCH_ROOT (/tmp) like the other drivers. A home-mode workspace
// must be a non-hidden directory under $HOME (delegate_core.py VM home precondition), so only that mode
// allocates under the home directory. Either way the run root is removed once the evidence is written,
// unless --keep-run-root or an explicit --run-root is given.
const keepRunRoot = flag("--keep-run-root");
const explicitRunRoot = process.argv.includes("--run-root");
const runRootBase = resolve(option("--run-root", homeMode ? mkdtempSync(join(homedir(), "wave-second-write-live-")) : makeScratchDir("wave-second-write-live-")));
if (!keepRunRoot && !explicitRunRoot) process.on("exit", () => { try { rmSync(runRootBase, { recursive: true, force: true }); } catch { /* best-effort scratch cleanup */ } });
const runTimeoutMs = Number.parseInt(option("--timeout-ms", String(20 * 60 * 1000)), 10);

const RUN_TASK = "implement: create src/greeting.py exposing greet(name: str) -> str returning 'Hello, <name>!' AND farewell(name: str) -> str returning 'Goodbye, <name>!'. Also create tests/test_greeting.py with pytest tests covering BOTH greet and farewell. Only src/greeting.py and tests/test_greeting.py may be created or changed.";
const SLICE_TASK = "Create src/greeting.py with greet(name: str) -> str returning 'Hello, <name>!' and tests/test_greeting.py with a pytest test for greet. Keep it minimal. Reply with the exact files you wrote.";
const FEEDBACK = "The first pass is missing farewell(name: str) -> str returning 'Goodbye, <name>!' in src/greeting.py and a pytest test for farewell in tests/test_greeting.py. Add both, keeping greet and its test unchanged.";

function corpus(dir: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "README.md"), "# greeting-service\n\nA tiny greeting module. src/greeting.py and tests/test_greeting.py are created by the build.\n");
	const git = (...argv: string[]) => spawnSync("git", ["-C", dir, ...argv], { encoding: "utf8" });
	git("init", "-q"); git("add", "."); git("-c", "user.name=probe", "-c", "user.email=probe@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "corpus");
}

function parsed(result: unknown): Record<string, any> { const text = (result as { content: { text: string }[] }).content[0]?.text ?? ""; try { return JSON.parse(text); } catch { return { raw: text }; } }
function verdictFromAnswer(answer: string, allowed: readonly string[]): string | null { const m = [...answer.matchAll(/^\s*\**\s*VERDICT\s*:\s*\**\s*([A-Z_]+)\s*\**\s*$/gm)]; const last = m.at(-1)?.[1] ?? null; return last && allowed.includes(last) ? last : null; }
const VERDICTS: Record<string, readonly string[]> = { review: ["PASS", "FAIL"], test: ["GREEN", "NOT_OK"], audit: ["PASS", "FAIL"] };
const FIXED: Record<string, string> = { thinker_plan: "READY", implement: "DONE" };
const sleep = (ms: number) => new Promise((d) => setTimeout(d, ms));

async function loadTool(dbPath: string) {
	process.env.DELEGATE_GRAPH_DB = dbPath;
	delete process.env.HERDR_ENV; delete process.env.HERDR_WORKSPACE_ID; delete process.env.HERDR_TAB_ID;
	const { default: extension } = await import(`../../index.ts?secondwrite=${Date.now()}`);
	let tool: any;
	const exec = (command: string, argv: string[], options?: { cwd?: string }) => new Promise((done) => { execFile(command, argv, { cwd: options?.cwd, env: process.env, maxBuffer: 256 * 1024 * 1024 }, (error: any, stdout: any, stderr: any) => done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), killed: false })); });
	extension({ registerCommand() {}, registerTool(d: any) { tool = d; }, exec, sendMessage() {}, registerMessageRenderer() {}, on() {} });
	if (!tool) throw new Error("delegate_graph tool did not register");
	return { execute: (params: Record<string, unknown>, onUpdate: (u: unknown) => void, ctx: unknown) => tool.execute("second-write", params, undefined, onUpdate, ctx) };
}

async function main() {
	const plan = { mode, workspaceMode: homeMode ? "home" : "repository", graph: "build", policy: "auto", runRoot: runRootBase, evidenceDir, task: RUN_TASK, spend: "provider-priced live run; explicit authorization required", proof: "genuine review FAIL -> fix iteration -> second write settles and integrates over the applied first write" };
	console.log(JSON.stringify(plan, null, 2));
	if (mode === "dry-run") return;
	const images = process.env.PI_WAVE_VM_IMAGES;
	const blockers: string[] = [];
	if (!images) blockers.push("PI_WAVE_VM_IMAGES must be set");
	else for (const f of ["Image", "noble-server-cloudimg-arm64-root.tar.xz"]) if (!statSync(join(images, f), { throwIfNoEntry: false })?.isFile()) blockers.push(`missing VM artifact ${f}`);
	for (const exe of ["node", "python3", "swiftc", "codesign", "pi", "git"]) if (spawnSync("sh", ["-c", `command -v ${exe}`], { encoding: "utf8" }).status !== 0) blockers.push(`missing ${exe}`);
	if (blockers.length) { console.log(JSON.stringify({ blocked: blockers })); process.exit(1); }
	if (mode === "preflight") { console.log(JSON.stringify({ prerequisitesAvailable: true })); return; }

	mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
	const root = mkdtempSync(join(runRootBase, "run-"));
	const workspace = join(root, homeMode ? "workspace" : "repo");
	if (homeMode) mkdirSync(workspace, { recursive: true }); else corpus(workspace);
	const dbPath = join(root, "graph.db");
	const ctx = { mode: "headless", cwd: workspace, ui: { notify() {} } };
	const tool = await loadTool(dbPath);
	const invoke = async (params: Record<string, unknown>) => parsed(await tool.execute(params, () => {}, ctx));
	const record: any = { runId: null, workspaceMode: homeMode ? "home" : "repository", startedAt: new Date().toISOString(), dispatches: 0, verdicts: [], integrations: [], failures: [], secondWrite: null, finalStatus: null, terminal: false, workspace: null, publication: null };
	const started = Date.now();
	try {
		const init = await invoke({ op: "init", story: "second-write-live", graph: "build", task: RUN_TASK, modelPolicy: { kind: "auto" }, ...(homeMode ? { workspaceRoot: workspace } : {}) });
		if (init.error) throw new Error(`init: ${init.error}`);
		const runId = init.state.runId; record.runId = runId;
		const ownedPaths = homeMode ? ["src/greeting.py", "tests/test_greeting.py"] : [join(workspace, "src", "greeting.py"), join(workspace, "tests", "test_greeting.py")];
		const slices = [{ id: "greeting", name: "greeting", task: SLICE_TASK, ownedPaths }];
		let firstReviewSeen = false;
		for (let i = 0; i < 60; i += 1) {
			if (Date.now() - started > runTimeoutMs) throw new Error("run timeout");
			const next = await invoke({ op: "next", runId });
			if (next.error) throw new Error(`next: ${next.error}`);
			record.finalStatus = next.state.status;
			if (next.state.status !== "active") { record.terminal = next.state.status === "terminal"; break; }
			const pending = next.operations.filter((o: any) => o.status === "pending");
			const running = next.operations.filter((o: any) => o.status === "running");
			if (!pending.length && !running.length) throw new Error("active with nothing pending/running");
			for (const op of pending) {
				if (op.retry_not_before) { const w = Date.parse(op.retry_not_before) - Date.now(); if (w > 0) await sleep(w); }
				const d = await invoke({ op: "dispatch", runId, operationId: op.id, transport: "headless" });
				if (d.error) throw new Error(`dispatch: ${d.error}`);
				if (d.dispatched === false) { record.failures.push(`preflight: ${d.reason}`); continue; }
				record.dispatches += 1; running.push({ ...op, status: "running" });
			}
			await Promise.all(running.map(async (op: any) => {
				const c = await invoke({ op: "collect", runId, operationId: op.id });
				if (c.error) { record.failures.push(`collect: ${c.error}`); return; }
				const attempt = c.attempt;
				if (Array.isArray(c.postSettlementFailures)) record.failures.push(...c.postSettlementFailures.map((x: unknown) => `post-settle: ${x}`));
				if (attempt.processState === "exited" && attempt.candidate) {
					let verdict = FIXED[op.node];
					if (VERDICTS[op.node]) {
						const answer = attempt.candidate?.answer ? new RuntimeContentStore(dbPath).read(attempt.candidate.answer, 16 * 1024 * 1024).toString("utf8") : "";
						verdict = verdictFromAnswer(answer, VERDICTS[op.node]) ?? undefined;
						record.verdicts.push({ node: op.node, fixIteration: op.fix_iteration, verdict, excerpt: answer.slice(0, 1500) });
						if (!verdict) { record.failures.push(`verdict: ${op.node} no VERDICT line`); return; }
					}
					if ((attempt.candidate?.kind === "coding") && attempt.observation?.manifest) {
						const manifest = JSON.parse(new RuntimeContentStore(dbPath).read(attempt.observation.manifest, 16 * 1024 * 1024).toString("utf8"));
						if (manifest.changes.length > 0) {
							const integ = await invoke({ op: "integrate", runId, operationId: op.id });
							if (integ.error) { record.failures.push(`integrate(${op.node} fix=${op.fix_iteration}): ${integ.error}`); return; }
							record.integrations.push({ node: op.node, fixIteration: op.fix_iteration, state: integ.integration?.state, changes: manifest.changes.length });
							if (op.node === "implement" && op.fix_iteration >= 1) record.secondWrite = { state: integ.integration?.state, changes: manifest.changes.length };
							if (integ.integration?.state !== "applied") { record.failures.push(`integrate state ${integ.integration?.state}`); return; }
						}
					}
					const payload: Record<string, unknown> = op.node === "thinker_plan" ? { slices } : {};
					let reason = "live second-write proof: automatic acceptance";
					if (op.node === "review" && verdict === "FAIL" && !firstReviewSeen) { payload.feedback = FEEDBACK; reason = "live second-write proof: genuine FAIL (farewell absent), driving fix iteration"; firstReviewSeen = true; }
					const dec = await invoke({ op: "decide", runId, operationId: op.id, decision: "accepted", reason, verdict, payload });
					if (dec.error) { record.failures.push(`decide: ${dec.error}`); return; }
					if (op.node === "audit") record.publication = dec.publication ?? null;
				} else {
					record.failures.push(`attempt ${attempt.processState}${attempt.candidate ? "" : " no candidate"}: ${attempt.outcome?.error ?? attempt.observation?.captureStatus ?? ""}`);
					const r = await invoke({ op: "retry", runId, operationId: op.id });
					if (r.error) record.failures.push(`retry: ${r.error}`);
				}
			}));
		}
		const buildTree = homeMode ? workspace : join(realpathSync(root), "build-worktrees", runId);
		const origGreeting = join(workspace, "src", "greeting.py");
		const treeGreeting = join(buildTree, "src", "greeting.py");
		const greetingPath = existsSync(origGreeting) ? origGreeting : treeGreeting;
		record.workspace = { greetingExists: existsSync(greetingPath), greeting: existsSync(greetingPath) ? readFileSync(greetingPath, "utf8") : null, testExists: existsSync(join(workspace, "tests", "test_greeting.py")) || existsSync(join(buildTree, "tests", "test_greeting.py")), publishedToOriginal: existsSync(origGreeting), buildTreeExists: existsSync(buildTree) };
	} catch (error) { record.error = String((error as Error).message ?? error); }
	record.finishedAt = new Date().toISOString(); record.totalMs = Date.now() - started;
	const pass = record.terminal && record.secondWrite?.state === "applied" && !record.failures.some((f: string) => /VM destination exists|integrate\(implement fix=[1-9]/.test(f)) && /def farewell/.test(record.workspace?.greeting ?? "") && /def greet/.test(record.workspace?.greeting ?? "");
	record.pass = pass;
	writeFileSync(join(evidenceDir, "second-write-live.json"), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
	console.log(JSON.stringify({ finished: { runId: record.runId, status: record.finalStatus, terminal: record.terminal, pass, secondWrite: record.secondWrite, publication: record.publication, publishedToOriginal: record.workspace?.publishedToOriginal, integrations: record.integrations, verdicts: record.verdicts.map((v: any) => ({ node: v.node, fix: v.fixIteration, verdict: v.verdict })), failures: record.failures, error: record.error, totalMs: record.totalMs, evidence: join(evidenceDir, "second-write-live.json") } }, null, 2));
	process.exit(pass ? 0 : 1);
}
main();