// Scratch directories for the few tests that need a path the AgentFS sandbox does not pass writes through
// to. The sandbox lets every write reach /tmp and the per-user temporary directory, so a refused write is
// only observable somewhere else, and the natural somewhere else is under the home directory.
//
// These tests used to call mkdtemp directly in the operator's real home. They no longer do: scratch is
// created only under a HOME that is not the operator's own, which is what scripts/test-isolated.sh provides
// when PI_TEST_SCRATCH names a folder outside /tmp. Anywhere else the test is skipped with the reason.
// PI_TEST_ALLOW_REAL_HOME_SCRATCH=1 is the deliberate opt-out for a run made on purpose outside the script.
//
// Removal goes through removeOutsideTmpScratch, which removes only directories this module created.
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

const created = new Map<string, string>();

function settled(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function inside(path: string, directory: string): boolean {
	return path === directory || path.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`);
}

function accountHome(): string | undefined {
	try {
		return userInfo().homedir;
	} catch {
		return undefined;
	}
}

/** Why no scratch outside the temporary directories is available here, or null when one is. */
export function outsideTmpScratchUnavailable(): string | null {
	const home = settled(homedir());
	for (const temporary of ["/tmp", tmpdir()].map(settled)) {
		if (inside(home, temporary)) return `HOME (${home}) is inside ${temporary}, where the sandbox passes writes through; run scripts/test-isolated.sh with PI_TEST_SCRATCH set to a folder outside /tmp`;
	}
	if (process.env.PI_TEST_ALLOW_REAL_HOME_SCRATCH === "1") return null;
	const real = [accountHome(), process.env.PI_TEST_REAL_HOME].filter((path): path is string => typeof path === "string" && path.length > 0).map(settled);
	if (real.includes(home)) return `HOME (${home}) is the operator's real home, and tests do not create scratch there; run scripts/test-isolated.sh with PI_TEST_SCRATCH set to a folder outside /tmp`;
	return null;
}

/** Creates `<HOME>/.<prefix>XXXXXX`. Throws when outsideTmpScratchUnavailable() gives a reason. */
export function outsideTmpScratch(prefix: string): string {
	const reason = outsideTmpScratchUnavailable();
	if (reason) throw new Error(reason);
	if (!/^[A-Za-z0-9][A-Za-z0-9-]*-$/.test(prefix)) throw new Error(`scratch prefix must be letters, digits and dashes ending in a dash: ${prefix}`);
	const home = settled(homedir());
	const root = realpathSync(mkdtempSync(join(home, `.${prefix}`)));
	created.set(root, home);
	return root;
}

export function isOutsideTmpScratch(root: string): boolean {
	return created.has(root);
}

/** Removes a directory outsideTmpScratch created, and nothing else. Returns false for any other path. */
export function removeOutsideTmpScratch(root: string): boolean {
	const home = created.get(root);
	if (home === undefined) return false;
	const metadata = lstatSync(root, { throwIfNoEntry: false });
	if (!metadata) { created.delete(root); return true; }
	// Still the directory that was created: a direct child of that HOME, hidden, and not a link.
	if (!metadata.isDirectory() || dirname(root) !== home || !basename(root).startsWith(".") || basename(root).length < 8 || realpathSync(root) !== root) {
		throw new Error(`refusing to remove ${root}: it is no longer the scratch directory this test created`);
	}
	rmSync(root, { recursive: true, force: true });
	created.delete(root);
	return true;
}
