#!/usr/bin/env -S node --experimental-strip-types
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { DEFAULT_DB_PATH } from "../store.ts";

export interface AuditCommand {
	name: string;
	executable: string;
	args: string[];
	cwd: string;
}

export interface AuditCommandRecord extends AuditCommand {
	exitCode: number;
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	environmentKeys: string[];
	artifactPaths: string[];
	outputSha256: string;
	summary: Record<string, unknown>;
}

export interface ProductionAuditBundle {
	schemaVersion: 1;
	observedAt: string;
	ok: boolean;
	runtimes: Record<string, string>;
	commands: AuditCommandRecord[];
	artifacts: Array<{ path: string; bytes: number; sha256: string; mode: string; productionSourceSha256?: string; sourceCurrent: boolean }>;
	expectations: AuditExpectations;
	productionSourceSha256: string;
	checklist: Array<{ prd: string; index: number; checked: boolean; criterion: string; evidence: string[] }>;
	sourceSnapshotSha256: string;
	sourceChangedDuringAudit: boolean;
	cleanup: { leakedTabs: string[]; agentFsProcesses: number; temporaryDirectories: string[]; tokenFilePresent: boolean };
	secretScan: { files: number; findings: number };
}

export interface AuditExpectations {
	readonly [command: string]: Readonly<Record<string, number | boolean>>;
}

export const EXPECTED_AUDIT_SUMMARIES: AuditExpectations = Object.freeze({
	"full-node": Object.freeze({ tests: 848, pass: 846, fail: 0, skipped: 2 }),
	"bun-package": Object.freeze({ pass: 50, fail: 0 }),
	pack: Object.freeze({ files: 128, externalArtifacts: 0 }),
	publish: Object.freeze({ files: 128, externalArtifacts: 0 }),
	"install-rehearsal": Object.freeze({ tests: 1, pass: 1, fail: 0, skipped: 0 }),
	"vm-live-matrix": Object.freeze({ tests: 4, pass: 4, fail: 0, skipped: 0 }),
});

export const EXPECTED_AUDIT_COMMANDS = Object.freeze(["full-node", "bun-package", "typecheck", "pack", "publish", "install-rehearsal", "vm-live-matrix", "secret-scan", "cleanup-scan", "diff-check"] as const);

export type Runner = (command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; encoding: "utf8"; timeout: number; shell: false }) => SpawnSyncReturns<string>;

function hash(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function testSummary(output: string): Record<string, unknown> {
	const value = (label: string): number | undefined => {
		const match = output.match(new RegExp(`# ${label} (\\d+)`));
		return match ? Number(match[1]) : undefined;
	};
	return { tests: value("tests"), pass: value("pass"), fail: value("fail"), skipped: value("skipped") };
}

export function summarizeAuditOutput(name: string, output: string): Record<string, unknown> {
	if (["full-node", "install-rehearsal"].includes(name)) return testSummary(output);
	if (name === "bun-package") {
		const pass = output.match(/(\d+) pass/)?.[1];
		const fail = output.match(/(\d+) fail/)?.[1];
		return { pass: pass ? Number(pass) : undefined, fail: fail ? Number(fail) : undefined };
	}
	if (name === "pack" || name === "publish") {
		try {
			const parsed = JSON.parse(output);
			const item = Array.isArray(parsed) ? parsed[0] : parsed;
			const files = (item.files ?? []).map((entry: { path: string }) => entry.path);
			return { files: files.length, externalArtifacts: files.filter((path: string) => /node_modules|\.db$|agent-output|test\/|__pycache__|\.pyc$/.test(path)).length };
		} catch { return { parseError: true }; }
	}
	if (name === "secret-scan" || name === "cleanup-scan" || name === "vm-live-matrix") {
		try { return JSON.parse(output); } catch { return { parseError: true }; }
	}
	return { bytes: Buffer.byteLength(output) };
}

export function auditCommands(root: string): AuditCommand[] {
	const packageRoot = join(root, "extensions", "pi-agent-wave");
	return [
		{ name: "full-node", executable: "node", args: ["--experimental-strip-types", "--test", "extensions/pi-agent-wave/test/*.test.ts"], cwd: root },
		{ name: "bun-package", executable: "bun", args: ["test", "test/package-manifest.test.ts", "test/package-portability.test.ts", "test/package-artifact.test.ts", "test/package-docs.test.ts", "test/package-migration.test.ts", "test/questionnaire.test.ts", "test/cmux-session.test.ts", "test/model-failover.test.ts"], cwd: packageRoot },
		{ name: "typecheck", executable: "npm", args: ["run", "typecheck"], cwd: packageRoot },
		{ name: "pack", executable: "npm", args: ["pack", "--dry-run", "--json", "--ignore-scripts"], cwd: packageRoot },
		{ name: "publish", executable: "npm", args: ["publish", "--dry-run", "--json", "--ignore-scripts"], cwd: packageRoot },
		{ name: "install-rehearsal", executable: "node", args: ["--experimental-strip-types", "--test", "extensions/pi-agent-wave/test/package-install-rehearsal.test.ts"], cwd: root },
		{ name: "vm-live-matrix", executable: "node", args: ["--experimental-strip-types", "extensions/pi-agent-wave/test/support/acpx-matrix-gate.mjs", "--execute", "--release"], cwd: root },
		{ name: "secret-scan", executable: "node", args: ["--experimental-strip-types", "extensions/pi-agent-wave/scripts/production-secret-scan.ts", "agent-output/production-acpx-worker-backend"], cwd: root },
		{ name: "cleanup-scan", executable: "node", args: ["--experimental-strip-types", "extensions/pi-agent-wave/scripts/production-cleanup-scan.ts"], cwd: root },
			{ name: "diff-check", executable: "git", args: ["diff", "--check"], cwd: root },
	];
}

function commandArtifacts(name: string): string[] {
	if (name === "pack" || name === "publish") return ["extensions/pi-agent-wave/package.json"];
	return [];
}

function runCommand(command: AuditCommand, runner: Runner): AuditCommandRecord {
	const args = command.name === "full-node" ? ["--experimental-strip-types", "--test", ...readdirSync(join(command.cwd, "extensions/pi-agent-wave/test")).filter((name) => name.endsWith(".test.ts")).map((name) => `extensions/pi-agent-wave/test/${name}`).sort()] : command.args;
	const started = Date.now();
	const startedAt = new Date(started).toISOString();
	const environment: NodeJS.ProcessEnv = { ...process.env, npm_config_fund: "false", npm_config_audit: "false" };
	delete environment.PI_CLAUDE_OAUTH_TOKEN_FILE;
	const result = runner(command.executable, args, { cwd: command.cwd, env: environment, encoding: "utf8", timeout: 900_000, shell: false });
	const finished = Date.now();
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	const summarySource = ["pack", "publish", "vm-live-matrix", "secret-scan", "cleanup-scan"].includes(command.name) ? result.stdout ?? "" : output;
	return { ...command, args, exitCode: result.status ?? 128, startedAt, finishedAt: new Date(finished).toISOString(), durationMs: finished - started, environmentKeys: ["PATH", "npm_config_audit", "npm_config_fund"], artifactPaths: commandArtifacts(command.name), outputSha256: hash(output), summary: summarizeAuditOutput(command.name, summarySource) };
}

function productionSourceFiles(root: string): string[] {
	const packageRoot = join(root, "extensions/pi-agent-wave");
	const files = readdirSync(packageRoot, { withFileTypes: true })
		.filter((entry) => entry.isFile() && (/\.ts$/.test(entry.name) || entry.name === "package.json"))
		.map((entry) => join(packageRoot, entry.name));
	for (const directory of [join(packageRoot, "lib"), join(packageRoot, "scripts")]) {
		for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
			if (entry.isFile() && /\.(?:ts|py|mjs|sh|swift|json)$/.test(entry.name)) files.push(join(entry.parentPath, entry.name));
		}
	}
	return files.sort();
}

export function productionSourceDigest(root: string): string {
	const digest = createHash("sha256");
	for (const path of productionSourceFiles(root)) digest.update(path.slice(resolve(root).length + 1)).update("\0").update(readFileSync(path)).update("\0");
	return digest.digest("hex");
}

function artifacts(root: string, sourceSha256: string, directory: unknown): ProductionAuditBundle["artifacts"] {
	const parent = 'agent-output/production-acpx-worker-backend';
	if (typeof directory !== 'string' || directory !== join(root, parent, basename(directory)) || !/^vm-matrix-[a-zA-Z0-9]{6}$/.test(basename(directory)) || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
	const relativePaths = ['pi', 'qwen', 'codex', 'claude'].map(adapter => join(parent, basename(directory), `${adapter}.json`));
	if (!relativePaths.every(path => lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile())) return [];
	return relativePaths.map((relativePath) => {
		const path = join(root, relativePath);
		const value = readFileSync(path);
		let productionSourceSha256: string | undefined;
		try {
			const report = JSON.parse(value.toString("utf8"));
			const slot = basename(path, '.json');
			const matches = slot === 'qwen' ? report.adapter === 'pi' && report.model === 'alibaba/qwen4-max'
				: slot === 'pi' ? report.adapter === 'pi' && report.model === 'alibaba/deepseek-v4.1-flash-1214'
				: report.adapter === slot;
			if (matches) productionSourceSha256 = report.productionSourceSha256;
		} catch { productionSourceSha256 = undefined; }
		return { path: relativePath, bytes: value.length, sha256: hash(value), mode: (statSync(path).mode & 0o777).toString(8), productionSourceSha256, sourceCurrent: productionSourceSha256 === sourceSha256 };
	});
}

/**
 * The plan-of-record documents whose criteria this audit reports on.
 *
 * These were the production PRDs until 2026-09-21, when the PRD set was removed and replaced by
 * `product.md`, `specification.md` and the handoff work orders; the removed documents' history is in git.
 * Update this list when the plan record moves, and note that a listed document which is missing is
 * reported as its own row rather than throwing, so moving the plan record cannot take the audit down.
 */
export const CHECKLIST_SOURCES = ["tasks/handoff-settlement-and-integration-races.md"];

function checklist(root: string): ProductionAuditBundle["checklist"] {
	const result: ProductionAuditBundle["checklist"] = [];
	for (const plan of CHECKLIST_SOURCES) {
		let text: string;
		try {
			text = readFileSync(join(root, plan), "utf8");
		} catch {
			result.push({ prd: plan, index: 0, checked: false, criterion: `plan document is missing: ${plan}`, evidence: [] });
			continue;
		}
		let index = 0;
		for (const line of text.split("\n")) {
			const match = /^- \[([ x])\] (.+)$/.exec(line);
			if (!match) continue;
			index += 1;
			// A criterion's proof is whatever it names in its own text; the historical per-PRD evidence
			// mapping pointed at documents that no longer exist, so it is not carried over.
			result.push({ prd: plan, index, checked: match[1] === "x", criterion: match[2], evidence: [] });
		}
	}
	return result;
}

function evidenceFiles(directory: string): string[] {
	const result: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) result.push(...evidenceFiles(path));
		else result.push(path);
	}
	return result;
}

export function artifactsCurrent(records: ProductionAuditBundle["artifacts"]): boolean {
	return records.length === 4 && ['pi', 'qwen', 'codex', 'claude'].every(slot => records.some(r => basename(r.path) === `${slot}.json`)) && records.every((artifact) => artifact.sourceCurrent && artifact.mode === '600');
}

export function summariesValid(commands: AuditCommandRecord[], expectations: AuditExpectations = EXPECTED_AUDIT_SUMMARIES): boolean {
	if (commands.length !== EXPECTED_AUDIT_COMMANDS.length || commands.some((command, index) => command.name !== EXPECTED_AUDIT_COMMANDS[index])) return false;
	return commands.every((command) => {
		const expected = expectations[command.name];
		if (expected && Object.entries(expected).some(([key, value]) => command.summary[key] !== value)) return false;
		if (command.exitCode !== 0) return false;
		if (["full-node", "install-rehearsal", "vm-live-matrix"].includes(command.name) && command.summary.fail !== 0) return false;
		if (command.name === "bun-package" && command.summary.fail !== 0) return false;
		if ((command.name === "pack" || command.name === "publish") && (command.summary.externalArtifacts !== 0 || command.summary.parseError === true)) return false;
		if (command.name === "secret-scan" && command.summary.findings !== 0) return false;
		if (command.name === "cleanup-scan" && (Array.isArray(command.summary.leakedTabs) && command.summary.leakedTabs.length || command.summary.agentFsProcesses !== 0 || Array.isArray(command.summary.temporaryDirectories) && command.summary.temporaryDirectories.length || command.summary.tokenFilePresent !== false)) return false;
		return true;
	});
}

export interface CleanupSnapshot {
	leakedTabs: string[];
	agentFsProcesses: number;
	temporaryDirectories: string[];
	tokenFilePresent: boolean;
}

// A bundle records what the machine looked like during the audit, independently of how its
// commands were executed. Callers that drive the audit with a fake Runner pass their own snapshot
// here; the default reads live state, which is what a real audit has to prove.
export type CleanupProbe = () => CleanupSnapshot;

const AGENTFS_PROCESS = /agentfs run.*dg-/;
const PRODUCTION_TEMPORARY = /delegate-graph-herdr-production-acpx|production-acpx-(pi|codex|claude)-real/;

export function countAgentFsProcesses(processList: string): number {
	return processList.split("\n").filter((line) => AGENTFS_PROCESS.test(line)).length;
}

export function readCleanup(): CleanupSnapshot {
	const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
	const agentFsProcesses = countAgentFsProcesses(`${ps.stdout ?? ""}`);
	// Run directories live under the run root beside the graph database (scripts/delegate_core.py:run_root);
	// /private/tmp is still read for scratch and for run directories made before the move.
	const runRoot = join(dirname(process.env.DELEGATE_GRAPH_DB ?? DEFAULT_DB_PATH), "runs");
	const temporaryDirectories = [...readdirSync("/private/tmp"), ...(existsSync(runRoot) ? readdirSync(runRoot) : [])].filter((name) => PRODUCTION_TEMPORARY.test(name));
	const tabList = spawnSync("herdr", ["tab", "list", "--workspace", process.env.HERDR_WORKSPACE_ID ?? ""], { encoding: "utf8" });
	let leakedTabs: string[] = [];
	try {
		const tabs = JSON.parse(tabList.stdout).result?.tabs ?? [];
		leakedTabs = tabs.filter((tab: { label?: string }) => /production-acpx/i.test(tab.label ?? "")).map((tab: { tab_id: string }) => tab.tab_id);
	} catch { leakedTabs = ["unparseable-herdr-tab-list"]; }
	const tokenFilePresent = !!process.env.PI_CLAUDE_OAUTH_TOKEN_FILE && existsSync(process.env.PI_CLAUDE_OAUTH_TOKEN_FILE);
	return { leakedTabs, agentFsProcesses, temporaryDirectories, tokenFilePresent };
}

export function runProductionAudit(root: string, outputPath: string, runner: Runner = spawnSync, probe: CleanupProbe = readCleanup): ProductionAuditBundle {
	const cleanup = probe();
	const sourceBefore = spawnSync("git", ["diff", "--binary", "HEAD"], { cwd: root, encoding: "utf8" }).stdout;
	const productionSourceSha256 = productionSourceDigest(root);
	const commands = auditCommands(root).map((command) => runCommand(command, runner));
	const sourceAfter = spawnSync("git", ["diff", "--binary", "HEAD"], { cwd: root, encoding: "utf8" }).stdout;
	const evidenceRoot = join(root, "agent-output", "production-acpx-worker-backend");
	const files = evidenceFiles(evidenceRoot);
	const secretPattern = /\bsk-ant-[A-Za-z0-9_-]{20,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/g;
	let findings = 0;
	for (const file of files) findings += [...readFileSync(file, "utf8").matchAll(secretPattern)].length;
	const artifactRecords = artifacts(root, productionSourceSha256, commands.find(command => command.name === 'vm-live-matrix' && command.exitCode === 0)?.summary.directory);
	const bundle: ProductionAuditBundle = {
		schemaVersion: 1,
		observedAt: new Date().toISOString(),
		ok: summariesValid(commands) && artifactsCurrent(artifactRecords) && findings === 0 && cleanup.agentFsProcesses === 0 && cleanup.temporaryDirectories.length === 0 && cleanup.leakedTabs.length === 0 && !cleanup.tokenFilePresent && sourceBefore === sourceAfter,
		runtimes: { node: process.version, acpx: "0.13.2", transport: "headless", herdr: "0.8.0" },
		commands,
		artifacts: artifactRecords,
		expectations: EXPECTED_AUDIT_SUMMARIES,
		productionSourceSha256,
		checklist: checklist(root),
		sourceSnapshotSha256: hash(sourceAfter),
		sourceChangedDuringAudit: sourceBefore !== sourceAfter,
		cleanup,
		secretScan: { files: files.length, findings },
	};
	writeFileSync(outputPath, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
	chmodSync(outputPath, 0o600);
	return bundle;
}

function main(): void {
	const root = resolve(process.cwd());
	if (process.argv[2] !== '--execute' || process.argv.length > 4) throw new Error('Live production audit requires --execute [output]');
	const output = resolve(process.argv[3] ?? join(root, "agent-output/production-acpx-worker-backend/final-audit.json"));
	const bundle = runProductionAudit(root, output);
	console.log(JSON.stringify({ ok: bundle.ok, commands: bundle.commands.length, output: output.slice(root.length + 1) }));
	if (!bundle.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href && basename(process.argv[1]) === "production-audit.ts") main();
