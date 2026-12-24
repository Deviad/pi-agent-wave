import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { GraphStore, DEFAULT_DB_PATH } from "../store.ts";
import { findViewerTabsToClose, listedTabs } from "../herdr.ts";
import { expectedHeadlessViewerLabels } from "../lib/worker-view.ts";

export interface ReconcileOptions {
	dbPath: string;
	apply: boolean;
	runIds?: readonly string[];
	herdrBin?: string;
	exec?: (command: string, args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
	processes?: () => readonly string[] | null;
	now?: () => string;
}

export interface ReconcileReport {
	mode: "dry-run" | "apply";
	dbPath: string;
	runsToReconcile: string[];
	cancelOperationsPlanned: number;
	collectionNotificationsMarkedPlanned: number;
	tabsClosed: { tabId: string; label: string; runId: string }[];
	uncollectedResults: { runId: string; operationId: string; attemptKey: string; hasResultFile: boolean }[];
	errors: string[];
}

const USAGE = `Usage: node --experimental-strip-types scripts/reconcile-stale-wave-state.ts [options]

Options:
  --db <path>        SQLite graph DB (default: DELEGATE_GRAPH_DB or ${DEFAULT_DB_PATH})
  --apply            Apply DB reconciliation and close matching viewer tabs (default is read-only dry-run)
  --run <runId>      Restrict reconciliation to run IDs (repeatable)
  --herdr-bin <path> Herdr executable (default: HERDR_BIN_PATH or 'herdr')
  --help             Print this help and exit 0

Runbook (PRD tasks/prd-worker-tab-and-pending-cleanup.md §6):
  1. Backup DB with sqlite3 .backup and verify clock.
  2. Deploy extension code to new Pi sessions (restart Pi before relying on new viewer rules).
  3. Run dry-run first: inspect runsToReconcile, cancelOperationsPlanned, tabsClosed and uncollectedResults;
     confirm DB md5/mtime is unchanged.
  4. Collect uncollectedResults with hasResultFile=true FIRST via delegate_graph op="collect" then op="status"
     and deliberate op="decide" (or op="resolve" on parked runs). Never cancel before collecting real work.
  5. Cancel genuinely dead old active runs via delegate_graph op="cancel", then run this script with --apply.
  6. Verify with read-only SQL that no cancelled run still has pending/running operations or unnotified attempts.
`;

interface TargetRunRow {
	id: string;
	status: string;
}

interface PlannedViewerTab {
	tabId: string;
	label: string;
	runId: string;
}

type Exec = NonNullable<ReconcileOptions["exec"]>;

/** Read ownership and both run statuses in the same SQLite snapshot, including on revalidation. */
function viewerOwners(db: DatabaseSync, dbPath: string, runId: string): Map<string, string> {
	const rows = db.prepare(`
		SELECT ag.name, ag.transport, ag.role, ag.acpx_attempt_key
		FROM agents ag JOIN runs r ON r.id=ag.run_id JOIN state s ON s.run_id=r.id AND s.status=r.status
		LEFT JOIN runtime_attempts ra ON ra.attempt_key=ag.acpx_attempt_key AND ra.agent_id=ag.id AND ra.run_id=r.id
		WHERE r.id=? AND ag.transport='headless' AND (
			r.status IN ('cancelled','terminal') OR
			(r.status IN ('awaiting_user','deferred','blocked') AND ra.outcome_json IS NOT NULL))
	`).all(runId);
	return expectedHeadlessViewerLabels(dbPath, rows.flatMap(({ name, transport, role, acpx_attempt_key }) =>
		typeof name === "string" && typeof transport === "string" && typeof role === "string" && typeof acpx_attempt_key === "string"
			? [{ name, transport, role, acpx_attempt_key }] : []));
}

async function listTabs(exec: Exec) {
	const listed = await exec("herdr", ["tab", "list"]);
	if (listed.exitCode !== 0) throw new Error(listed.stderr || listed.stdout || `exit ${listed.exitCode}`);
	return listedTabs(listed.stdout);
}

function defaultExec(herdrBin: string) {
	return async (command: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
		const bin = command === "herdr" ? herdrBin : command;
		const result = spawnSync(bin, args, { shell: false, encoding: "utf8", timeout: 5000 });
		if (result.error) return { exitCode: 1, stdout: result.stdout ?? "", stderr: String(result.error.message || result.error) };
		return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
	};
}

async function collectPlan(db: DatabaseSync, options: ReconcileOptions, exec: Exec) {
	const allRuns = db.prepare("SELECT id, status FROM runs").all() as unknown as TargetRunRow[];
	const requested = options.runIds?.length ? new Set(options.runIds) : null;
	const targetRuns = allRuns.filter((run) => !requested || requested.has(run.id));

	const report: ReconcileReport = {
		mode: options.apply ? "apply" : "dry-run",
		dbPath: options.dbPath,
		runsToReconcile: [],
		cancelOperationsPlanned: 0,
		collectionNotificationsMarkedPlanned: 0,
		tabsClosed: [],
		uncollectedResults: [],
		errors: [],
	};

	const activeNamed: string[] = [];
	for (const runId of requested ?? []) {
		const found = allRuns.find((run) => run.id === runId);
		if (found && found.status === "active") activeNamed.push(runId);
	}

	const plannedTabs: PlannedViewerTab[] = [];
	const owners = new Map<string, string>();

	for (const run of targetRuns) {
		if (run.status === "cancelled") {
			const pendingOps = db.prepare("SELECT COUNT(*) AS n FROM operations WHERE run_id=? AND status IN ('pending','running')").get(run.id) as { n: number };
			const unnotified = db.prepare("SELECT COUNT(*) AS n FROM runtime_attempts WHERE run_id=? AND collection_notified_at IS NULL").get(run.id) as { n: number };
			report.cancelOperationsPlanned += Number(pendingOps.n);
			report.collectionNotificationsMarkedPlanned += Number(unnotified.n);
			if (Number(pendingOps.n) > 0 || Number(unnotified.n) > 0) report.runsToReconcile.push(run.id);
		}
		if (["active", "awaiting_user", "deferred", "blocked"].includes(run.status)) {
			const unsettled = db.prepare(`
				SELECT ra.operation_id AS operationId, ra.attempt_key AS attemptKey, ag.acpx_cancel_script AS cancelScript
				FROM runtime_attempts ra
				JOIN operations o ON o.id = ra.operation_id
				JOIN agents ag ON ag.id = ra.agent_id
				WHERE ra.run_id=? AND ra.outcome_json IS NULL AND ra.superseded_at IS NULL
			`).all(run.id) as unknown as { operationId: string; attemptKey: string; cancelScript: string | null }[];
			for (const row of unsettled) {
				const hasResultFile = Boolean(row.cancelScript && existsSync(join(dirname(row.cancelScript), "worker-result.json")));
				report.uncollectedResults.push({ runId: run.id, operationId: row.operationId, attemptKey: row.attemptKey, hasResultFile });
			}
		}
		if (run.status !== "active") {
			for (const label of viewerOwners(db, options.dbPath, run.id).keys()) owners.set(label, run.id);
		}
	}

	try {
		for (const tab of findViewerTabsToClose(await listTabs(exec), owners)) {
			const runId = owners.get(tab.label);
			if (runId) plannedTabs.push({ tabId: tab.tab_id, label: tab.label, runId });
		}
	} catch (error) {
		report.errors.push(`herdr tab list failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	return { report, activeNamed, plannedTabs };
}

export async function reconcileStaleWaveState(options: ReconcileOptions): Promise<ReconcileReport> {
	const herdrBin = options.herdrBin || process.env.HERDR_BIN_PATH || "herdr";
	const exec = options.exec ?? defaultExec(herdrBin);
	const readDb = new DatabaseSync(options.dbPath, { readOnly: true });
	try {
		const plan = await collectPlan(readDb, options, exec);
		if (!options.apply) {
			plan.report.tabsClosed = plan.plannedTabs;
			return plan.report;
		}
		return await applyPlan(readDb, options, exec, plan);
	} finally {
		readDb.close();
	}
}

async function applyPlan(db: DatabaseSync, options: ReconcileOptions, exec: Exec, plan: Awaited<ReturnType<typeof collectPlan>>) {
	const { report, activeNamed } = plan;

	// Active runs explicitly named by the operator are refused completely and cause exit code 1.
	const skipped = new Set(activeNamed);
	for (const runId of activeNamed) {
		report.errors.push(`refusing to reconcile active run ${runId}: cancel it deliberately with delegate_graph op="cancel" first`);
	}
	report.uncollectedResults = report.uncollectedResults.filter((row) => !skipped.has(row.runId));
	if (!report.runsToReconcile.length && !plan.plannedTabs.length) return report;

	const evidenceRuns = new Set<string>();
	const store = GraphStore.openForReconciliation(options.dbPath);
	try {
		for (const runId of report.runsToReconcile) {
			try {
				store.reconcileCancelledRunOperations(runId, "reconciled by reconcile-stale-wave-state");
				evidenceRuns.add(runId);
			} catch (error) {
				report.errors.push(`run ${runId} DB reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		for (const tab of plan.plannedTabs) {
			if (skipped.has(tab.runId)) continue;
			try {
				// Herdr IDs are reusable. Check SQLite after the last asynchronous list, not before it.
				const current = (await listTabs(exec)).filter(row => row.tab_id === tab.tabId);
				if (current.length !== 1 || current[0].label !== tab.label || !viewerOwners(db, options.dbPath, tab.runId).has(tab.label)) {
					report.errors.push(`run ${tab.runId}: viewer ${tab.tabId} or run eligibility changed; skipped`);
					continue;
				}
				const closed = await exec("herdr", ["tab", "close", tab.tabId]);
				if (closed.exitCode === 0) {
					report.tabsClosed.push(tab);
					evidenceRuns.add(tab.runId);
				} else {
					report.errors.push(`herdr tab close ${tab.tabId} failed: ${(closed.stderr || closed.stdout || `exit ${closed.exitCode}`).trim()}`);
				}
			} catch (error) {
				report.errors.push(`herdr tab close ${tab.tabId} threw: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		let index = 0;
		for (const runId of evidenceRuns) {
			try {
				const stamp = (options.now?.() ?? new Date().toISOString()).replace(/[^0-9A-Za-z_-]/g, "");
				store.retainRunEvidence(runId, `reconcile-stale-wave-state-${stamp}-${index}.json`, `${JSON.stringify({ runId, summary: report }, null, 2)}\n`);
				index += 1;
			} catch (error) {
				report.errors.push(`run ${runId} evidence retention failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	} finally {
		store.close();
	}
	return report;
}

function runCli(argv: string[]): void {
	let dbPath = process.env.DELEGATE_GRAPH_DB ?? DEFAULT_DB_PATH;
	let apply = false;
	const runIds: string[] = [];
	let herdrBin = process.env.HERDR_BIN_PATH || "herdr";

	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--help" || flag === "-h") {
			process.stdout.write(USAGE);
			return;
		}
		if (flag === "--apply") {
			apply = true;
			continue;
		}
		if (flag === "--db" || flag === "--run" || flag === "--herdr-bin") {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith("--")) {
				process.stderr.write(`missing value for ${flag}\n`);
				process.exitCode = 2;
				return;
			}
			i += 1;
			if (flag === "--db") dbPath = value;
			else if (flag === "--run") runIds.push(value);
			else herdrBin = value;
			continue;
		}
		process.stderr.write(`unknown flag: ${String(flag)}\n${USAGE}`);
		process.exitCode = 2;
		return;
	}

	reconcileStaleWaveState({ dbPath, apply, runIds, herdrBin })
		.then((report) => {
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
			process.exitCode = report.errors.length > 0 ? 1 : 0;
		})
		.catch((error) => {
			process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
			process.exitCode = 1;
		});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runCli(process.argv.slice(2));
}
