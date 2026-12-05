import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * One collector per attempt, across processes.
 *
 * Capturing an attempt runs the launcher's `wait`, which settles, closes and removes files in the attempt's
 * run directory. Two supervisors attached to one graph database (the owner's automatic sweep and another
 * session's manual `op=collect`) must never do that at the same time, and an in-process queue cannot stop
 * them. The lock is a file beside the graph database, created exclusively, naming the process that holds
 * it. Whoever holds it rereads the attempt before acting, so the second collector sees what the first left.
 *
 * A lock whose holder is gone is taken over: the holder's pid no longer exists. A pid that was reused by an
 * unrelated process keeps the lock held until that process ends, which delays a collection and never lets
 * two run together.
 */

export interface CollectionLockHolder {
	readonly pid: number;
	readonly attemptKey: string;
	readonly acquiredAt: string;
}

/** Releases the lock; safe to call more than once. */
export type ReleaseCollectionLock = () => void;

export class CollectionLockTimeout extends Error {
	constructor(attemptKey: string, holder: CollectionLockHolder | null, waitedMs: number) {
		super(`attempt ${attemptKey} is being collected by ${holder ? `process ${holder.pid} since ${holder.acquiredAt}` : "another process"}; still held after ${waitedMs} ms`);
		this.name = "CollectionLockTimeout";
	}
}

/** Where the lock for one attempt lives: `<graph home>/locks/collect-<digest>.lock`. */
export function collectionLockPath(dbPath: string, attemptKey: string): string {
	const digest = createHash("sha256").update(attemptKey).digest("hex").slice(0, 32);
	return join(dirname(resolve(dbPath)), "locks", `collect-${digest}.lock`);
}

function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists and belongs to someone else; only ESRCH proves it is gone.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readHolder(path: string): CollectionLockHolder | null {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof value !== "object" || value === null) return null;
		const { pid, attemptKey, acquiredAt } = value as Record<string, unknown>;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof attemptKey !== "string" || typeof acquiredAt !== "string") return null;
		return { pid, attemptKey, acquiredAt };
	} catch {
		return null;
	}
}

/** Who holds the attempt's lock right now, or null when nobody does or the record cannot be read. */
export function collectionLockHolder(dbPath: string, attemptKey: string): CollectionLockHolder | null {
	return readHolder(collectionLockPath(dbPath, attemptKey));
}

function create(path: string, holder: CollectionLockHolder): boolean {
	let fd: number;
	try {
		fd = openSync(path, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	try { writeSync(fd, `${JSON.stringify(holder)}\n`); } finally { closeSync(fd); }
	return true;
}

/**
 * Moves a dead holder's lock aside. The rename is atomic, so of several processes that saw the same dead
 * holder exactly one takes the file; if what was moved turns out to belong to a live process (it acquired
 * between the read and the rename), it is put back.
 */
function clearDeadHolder(path: string): void {
	const seen = readHolder(path);
	if (seen && processExists(seen.pid)) return;
	const aside = `${path}.stale.${process.pid}.${Date.now()}`;
	try { renameSync(path, aside); } catch { return; }
	const moved = readHolder(aside);
	if (moved && processExists(moved.pid)) {
		try { renameSync(aside, path); } catch { /* a newer lock is already there; the moved one is abandoned */ }
		return;
	}
	try { unlinkSync(aside); } catch { /* already gone */ }
}

/** Takes the attempt's lock if nobody alive holds it; null when another live process does. */
export function tryCollectionLock(dbPath: string, attemptKey: string): ReleaseCollectionLock | null {
	const path = collectionLockPath(dbPath, attemptKey);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const holder: CollectionLockHolder = { pid: process.pid, attemptKey, acquiredAt: new Date().toISOString() };
	if (!create(path, holder)) {
		clearDeadHolder(path);
		if (!create(path, holder)) return null;
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		// Only this process's own record is removed: a lock taken over after this process was presumed dead stays.
		const current = readHolder(path);
		if (current && current.pid === holder.pid && current.acquiredAt === holder.acquiredAt) {
			try { unlinkSync(path); } catch { /* already gone */ }
		}
	};
}

/** Waits for the attempt's lock, polling; throws CollectionLockTimeout when it is still held after `waitMs`. */
export async function waitForCollectionLock(dbPath: string, attemptKey: string, waitMs: number, pollMs = 200): Promise<ReleaseCollectionLock> {
	const started = Date.now();
	for (;;) {
		const release = tryCollectionLock(dbPath, attemptKey);
		if (release) return release;
		const waited = Date.now() - started;
		if (waited >= waitMs) throw new CollectionLockTimeout(attemptKey, collectionLockHolder(dbPath, attemptKey), waited);
		await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(pollMs, waitMs - waited)));
	}
}
