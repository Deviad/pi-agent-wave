import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { selectedPin } from "./vm-selection.mjs";
import { resolveVmImages } from "./agent-paths.mjs";

export type VmGeneration = { readonly images: string; readonly pin: string };

function identity(path: string, directory = false): string {
	const stat = lstatSync(path, { bigint: true });
	if (!(directory ? stat.isDirectory() : stat.isFile())) throw new Error("Unsafe VM lease entry");
	return `${stat.dev}:${stat.ino}`;
}

function pending(db: string): string {
	return `${db}.vm-link-pending`;
}

function rememberLink(db: string, run: string, lease: string, file: string): void {
	const target = pending(db);
	const temp = `${target}.${randomUUID()}`;
	const record = [identity(db), run, identity(dirname(lease), true), identity(file)].join(" ");
	writeFileSync(temp, record, { flag: "wx", mode: 0o600, flush: true });
	renameSync(temp, target);
}

// Only under BEGIN IMMEDIATE. The pending record also covers a process exit before COMMIT.
export function reconcileGeneration(db: string, committed: (run: string) => boolean): void {
	const target = pending(db);
	const record = lstatSync(target, { throwIfNoEntry: false });
	if (!record) return;
	const conflict = new Error("VM lease recovery requires inspection: conflicting pending link identity");
	if (!record.isFile() || record.size > 512 || record.nlink !== 1 || (record.mode & 0o077)) throw conflict;
	const match = /^(\d+:\d+) (run_[0-9a-f-]{36}) (\d+:\d+) (\d+:\d+)$/.exec(readFileSync(target, "utf8"));
	if (!match || match[1] !== identity(db)) throw conflict;
	const run = match[2]!;
	if (!committed(run)) {
		const evidence = join(dirname(db), "evidence");
		const folder = join(evidence, run);
		const lease = join(folder, "vm-manifest.json");
		if (lstatSync(lease, { throwIfNoEntry: false })) {
			identity(evidence, true);
			if (identity(folder, true) !== match[3] || identity(lease) !== match[4]) throw conflict;
			unlinkSync(lease);
		}
	}
	unlinkSync(target);
}

// A manifest link survives process restarts and is released by ordinary run evidence pruning.
export function generationLease(db: string, run: string, generation: VmGeneration, create = false): VmGeneration {
	const { images, pin } = generation;
	if (!isAbsolute(images) || !/^[0-9a-f]{64}$/.test(pin)) throw new Error("Invalid VM generation selection");
	const base = join(images, "generations", pin);
	const file = join(base, "manifest.json");
	const lease = join(dirname(db), "evidence", run, "vm-manifest.json");
	let linked = false;
	try {
		if (create) {
			mkdirSync(dirname(lease), { recursive: true, mode: 0o700 });
			identity(dirname(dirname(lease)), true);
			rememberLink(db, run, lease, file);
			linkSync(file, lease);
			linked = true;
		}
		const held = lstatSync(lease, { bigint: true });
		const published = lstatSync(file, { bigint: true });
		if (!held.isFile() || held.size > 65536n || held.ino !== published.ino || held.dev !== published.dev ||
			existsSync(join(base, ".retiring")) || createHash("sha256").update(readFileSync(lease)).digest("hex") !== pin) {
			throw new Error("Invalid lease");
		}
		return generation;
	} catch {
		if (linked) unlinkSync(lease);
		throw new Error("[dispatch_precondition] VM generation unavailable: restore the verified bundle and its run lease on the same volume");
	}
}

export function selectGeneration(db: string, run: string, workspace: string | null): VmGeneration | undefined {
	const pin = selectedPin(workspace);
	return pin === undefined ? undefined : generationLease(db, run, { images: resolveVmImages(), pin }, true);
}
