import { rmSync } from "node:fs";
import { Database } from "../../sqlite.ts";

/**
 * Test-only synthetic AgentFS schema-0.4 delta writer.
 *
 * The retained staging/audit readers (`lib/agentfs-sandbox.ts` `inventoryRows`/`snapshotComparison`,
 * `lib/runtime-staging.ts` `stageRuntimeAgentFs`) consume an AgentFS delta database, not a live mount.
 * This builder writes that exact schema directly so a fixture can express "the worker created/modified
 * these paths" without launching `agentfs run` (the retired launch path). The shape is the one the real
 * `agentfs` v0.6.4 CLI accepts for `fs cat` (probe-verified in
 * `agent-output/agentfs-phase2-investigation-2026-12-15/report.md` §5.2): full 13-column `fs_inode`,
 * `fs_dentry(id,name,parent_ino,ino)`, `fs_data(ino,chunk_index,data)`, `fs_origin(delta_ino,base_ino)`,
 * `fs_whiteout(path,created_at)`, `fs_config` chunk_size=4096 / schema_version=0.4.
 *
 * `base: "existing"` records an `fs_origin.base_ino` (the value is never dereferenced by the reader) so
 * the path is compared against the host file; `"new"` (default) leaves no origin row, so the path is a
 * new creation needing no host comparison. Parent directory dentries are always emitted explicitly — the
 * recursive inventory CTE only reaches a child whose parent directory dentry exists.
 */

export interface AgentFsDeltaFile {
	readonly bytes: Buffer | string;
	/** "existing" ⇒ fs_origin base_ino set (host comparison); "new" ⇒ no origin row. Default "new". */
	readonly base?: "new" | "existing";
	/** File permission bits (mode & 0o777). Default 0o644. The full inode mode adds the regular-file type. */
	readonly mode?: number;
}

export interface AgentFsDeltaSpec {
	/** Explicit directory paths (e.g. an owned directory the worker created but left empty). */
	readonly dirs?: readonly string[];
	/** Created/modified files keyed by workspace-relative path. A bare Buffer/string is a new file. */
	readonly files?: Readonly<Record<string, AgentFsDeltaFile | Buffer | string>>;
	/** Deleted paths recorded as whiteouts. */
	readonly whiteouts?: readonly string[];
}

const CHUNK_SIZE = 4096;
const DIR_MODE = 0o040755;
const FILE_TYPE = 0o100000;

function normalize(path: string): string {
	return path.replace(/^\/+/, "").replace(/\/+$/, "");
}

function ancestors(path: string): string[] {
	const parts = normalize(path).split("/").filter(Boolean);
	const out: string[] = [];
	for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
	return out;
}

function fileSpec(value: AgentFsDeltaFile | Buffer | string): AgentFsDeltaFile {
	return Buffer.isBuffer(value) || typeof value === "string" ? { bytes: value } : value;
}

/** Writes a self-contained (no `-wal`) AgentFS schema-0.4 delta database at `snapshotPath`. */
export function buildAgentFsDelta(snapshotPath: string, spec: AgentFsDeltaSpec): void {
	for (const sidecar of ["-wal", "-shm", "-journal"]) rmSync(`${snapshotPath}${sidecar}`, { force: true });
	rmSync(snapshotPath, { force: true });
	const db = new Database(snapshotPath, { create: true });
	try {
		db.exec(`
			PRAGMA journal_mode=DELETE;
			CREATE TABLE fs_config(key TEXT PRIMARY KEY, value TEXT);
			CREATE TABLE fs_inode(ino INTEGER PRIMARY KEY, mode INTEGER, nlink INTEGER, uid INTEGER, gid INTEGER,
				size INTEGER, atime INTEGER, mtime INTEGER, ctime INTEGER, rdev INTEGER,
				atime_nsec INTEGER, mtime_nsec INTEGER, ctime_nsec INTEGER);
			CREATE TABLE fs_dentry(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, parent_ino INTEGER, ino INTEGER);
			CREATE TABLE fs_data(ino INTEGER, chunk_index INTEGER, data BLOB, PRIMARY KEY(ino, chunk_index));
			CREATE TABLE fs_origin(delta_ino INTEGER PRIMARY KEY, base_ino INTEGER);
			CREATE TABLE fs_whiteout(path TEXT, created_at INTEGER);
			INSERT INTO fs_config(key,value) VALUES ('chunk_size','4096'),('schema_version','0.4');
		`);
		const inode = db.query("INSERT INTO fs_inode(ino,mode,nlink,uid,gid,size,atime,mtime,ctime,rdev,atime_nsec,mtime_nsec,ctime_nsec) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
		const dentry = db.query("INSERT INTO fs_dentry(name,parent_ino,ino) VALUES (?,?,?)");
		const data = db.query("INSERT INTO fs_data(ino,chunk_index,data) VALUES (?,?,?)");
		const origin = db.query("INSERT INTO fs_origin(delta_ino,base_ino) VALUES (?,?)");
		const whiteout = db.query("INSERT INTO fs_whiteout(path,created_at) VALUES (?,?)");

		let nextIno = 2;
		const dirIno = new Map<string, number>([["", 1]]);
		inode.run(1, DIR_MODE, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

		const ensureDir = (path: string): number => {
			const key = normalize(path);
			const existing = dirIno.get(key);
			if (existing !== undefined) return existing;
			const parent = ensureDir(key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "");
			const ino = nextIno++;
			dirIno.set(key, ino);
			inode.run(ino, DIR_MODE, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
			dentry.run(key.slice(key.lastIndexOf("/") + 1), parent, ino);
			return ino;
		};

		for (const dir of spec.dirs ?? []) ensureDir(dir);

		for (const [rawPath, value] of Object.entries(spec.files ?? {})) {
			const path = normalize(rawPath);
			const { bytes, base, mode } = fileSpec(value);
			const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
			const parent = ensureDir(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
			const ino = nextIno++;
			inode.run(ino, FILE_TYPE | (mode ?? 0o644), 1, 0, 0, buffer.length, 0, 0, 0, 0, 0, 0, 0);
			dentry.run(path.slice(path.lastIndexOf("/") + 1), parent, ino);
			for (let index = 0; index * CHUNK_SIZE < buffer.length; index++) {
				data.run(ino, index, buffer.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE));
			}
			if (base === "existing") origin.run(ino, 1000 + ino);
		}

		for (const path of spec.whiteouts ?? []) whiteout.run(normalize(path), 0);
	} finally {
		db.close();
	}
}
