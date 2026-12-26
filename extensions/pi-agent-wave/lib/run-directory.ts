import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Ownership of private run directories.
 *
 * A run directory is the only thing this package ever removes recursively, so every removal goes through
 * here and nowhere else. The launcher creates run directories directly inside the run root that sits beside
 * the graph database, with a fixed name prefix (scripts/delegate_core.py: run_root, RUN_PREFIX and
 * require_run_dir). A path that does not have exactly that shape is not a run directory, whatever a
 * database row or a launcher's output says, and is refused before the filesystem is touched.
 *
 * On 2026-12-04 a test registered a cancel script one level below its scratch root. The run directory was
 * derived by walking three levels up from that script, which named `/Users`, and it was removed recursively.
 * Nothing here trusts a derived path again.
 */

/** Mirrors RUN_PREFIX in scripts/delegate_core.py; the two must stay identical. */
export const RUN_DIRECTORY_PREFIX = "delegate-graph-herdr-";
/** Mirrors LEGACY_RUN_ROOT in scripts/delegate_core.py: run directories created before the run root moved. */
export const LEGACY_RUN_ROOT = "/tmp";
/** The launcher keeps each worker's files at `<run>/acpx/<worker>/` (delegate_core.py: attempt_dir). */
const ATTEMPTS_DIRECTORY = "acpx";

/** A path was refused as a run directory. Nothing was read, written or removed. */
export class RunDirectoryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RunDirectoryError";
	}
}

/** Where the launcher creates run directories for a graph database. */
export function runRootFor(dbPath: string): string {
	return join(dirname(resolve(dbPath)), "runs");
}

/** The real path when it exists; the normalized path otherwise, since nothing is there to redirect it. */
function settled(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/**
 * Returns the canonical path of `candidate` when it names a run directory of this graph database, and
 * throws RunDirectoryError otherwise. The directory does not have to exist: a reboot may have taken a
 * legacy one, and the caller still needs to know the name was a valid one.
 */
export function assertRunDirectory(dbPath: string, candidate: unknown): string {
	if (typeof candidate !== "string" || !candidate.trim()) throw new RunDirectoryError("refusing an empty run directory path");
	if (/[\0\r\n]/.test(candidate)) throw new RunDirectoryError("refusing a run directory path that contains a line break or NUL");
	if (!isAbsolute(candidate)) throw new RunDirectoryError(`refusing ${candidate}: a run directory path must be absolute`);
	const lexical = resolve(candidate);
	const name = basename(lexical);
	if (!name.startsWith(RUN_DIRECTORY_PREFIX) || name.length === RUN_DIRECTORY_PREFIX.length) {
		throw new RunDirectoryError(`refusing ${lexical}: a run directory is named ${RUN_DIRECTORY_PREFIX}<label>`);
	}
	// Only the parent is resolved: a run directory that is itself a symbolic link keeps its own name here
	// and is refused by removeRunDirectory, instead of being followed to wherever it points.
	const parent = settled(dirname(lexical));
	const roots = [join(settled(dirname(resolve(dbPath))), "runs"), settled(LEGACY_RUN_ROOT)];
	if (!roots.includes(parent)) {
		throw new RunDirectoryError(`refusing ${lexical}: it is not directly inside the run root ${runRootFor(dbPath)}`);
	}
	return join(parent, name);
}

/**
 * The run directory a registered worker belongs to, read from its cancel script at
 * `<run>/acpx/<worker>/<script>`. Any other layout names no run directory and is refused. The returned
 * path is spelled the way the launcher registered it, so evidence paths recorded under it still match.
 */
export function runDirectoryOfCancelScript(dbPath: string, cancelScript: unknown): string {
	if (typeof cancelScript !== "string" || !cancelScript.trim()) throw new RunDirectoryError("refusing an empty cancel script path");
	if (!isAbsolute(cancelScript)) throw new RunDirectoryError(`refusing ${cancelScript}: a cancel script path must be absolute`);
	const script = resolve(cancelScript);
	const attempts = dirname(dirname(script));
	if (basename(attempts) !== ATTEMPTS_DIRECTORY) {
		throw new RunDirectoryError(`refusing ${script}: a cancel script lives at <run>/${ATTEMPTS_DIRECTORY}/<worker>/, so this one names no run directory`);
	}
	const runDirectory = dirname(attempts);
	assertRunDirectory(dbPath, runDirectory);
	return runDirectory;
}

/** What a worker's row says about where it ran. Rows written before schema v17 carry no `run_directory`. */
export interface RecordedWorkerLocation {
	readonly run_directory?: string | null;
	readonly acpx_cancel_script?: string | null;
}

/**
 * The run directory of a registered worker.
 *
 * Since schema v17 the dispatch records the directory `init` returned, checked, in `agents.run_directory`,
 * and that record is the answer: nothing is derived by walking up from another path. The record is still
 * checked on every read, and when the row also names a cancel script, the script must sit at
 * `<run directory>/acpx/<worker>/`; a row whose two paths disagree names no run directory. Only a row
 * from before v17, which has no record, falls back to the cancel script's location.
 */
export function runDirectoryOfAgent(dbPath: string, agent: RecordedWorkerLocation): string {
	const recorded = agent.run_directory;
	if (recorded === null || recorded === undefined) return runDirectoryOfCancelScript(dbPath, agent.acpx_cancel_script);
	const owned = assertRunDirectory(dbPath, recorded);
	const script = agent.acpx_cancel_script;
	if (script !== null && script !== undefined) {
		const derived = runDirectoryOfCancelScript(dbPath, script);
		if (assertRunDirectory(dbPath, derived) !== owned) {
			throw new RunDirectoryError(`refusing ${recorded}: the worker's cancel script ${script} is not inside it`);
		}
	}
	return recorded;
}

/**
 * Removes a run directory of this graph database and everything in it. Returns false when it is already
 * gone. Throws RunDirectoryError, having removed nothing, when the path is not a run directory or is a
 * symbolic link.
 */
export function removeRunDirectory(dbPath: string, candidate: unknown): boolean {
	const owned = assertRunDirectory(dbPath, candidate);
	if (!checkRunRemoval(owned)) return false;
	removeGraphChild(dirname(owned), basename(owned));
	return true;
}

/** Preflight a validated run path before deleting any related resources. False means already absent. */
export function checkRunRemoval(owned: string): boolean {
	let isDirectory: boolean;
	try {
		isDirectory = lstatSync(owned).isDirectory();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	if (!isDirectory) throw new RunDirectoryError(`refusing ${owned}: it is not a directory`);
	// Collection and prune must not erase the only copy after an interrupted archive.
	const attempts = join(owned, 'acpx');
	if (lstatSync(attempts, { throwIfNoEntry: false })?.isDirectory()) {
		for (const entry of readdirSync(attempts, { withFileTypes: true })) {
			if (entry.isDirectory() && ['adaptive', 'adaptive-retaining'].some(name =>
				lstatSync(join(attempts, entry.name, name), { throwIfNoEntry: false }))) {
				throw new RunDirectoryError('refusing cleanup: unarchived adaptive evidence');
			}
		}
	}
	return true;
}

/**
 * Removes `<parent>/<name>` recursively when `name` is a single path component. A name that could climb out
 * of `parent` (empty, `.`, `..`, or containing a separator) removes nothing.
 */
export function removeNamedChild(parent: string, name: string): boolean {
	if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) return false;
	const base = resolve(parent);
	const target = resolve(base, name);
	if (dirname(target) !== base) return false;
	removeGraphChild(join(settled(dirname(base)), basename(base)), name);
	return true;
}

// Node recursive removal cannot anchor the walk to a directory descriptor. Use the same
// isolated Python primitive as launcher cleanup; never fall back to an unchecked path.
function removeGraphChild(parent: string, name: string): void {
	const helper = fileURLToPath(new URL("../scripts/cleanup_tree.py", import.meta.url));
	const result = spawnSync("python3", ["-I", "-S", helper, parent, name], { encoding: "utf8", timeout: 60_000 });
	if (result.error || result.status !== 0) {
		throw new RunDirectoryError(`refusing cleanup of ${join(parent, name)}: ${result.error?.message ?? (result.stderr.trim() || "cleanup did not finish")}`);
	}
}
