import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Database } from "../sqlite.ts";
import { RuntimeContentStore } from "./runtime-content.ts";
import { realpathExistingPrefix } from "./agentfs-sandbox.ts";
import { canonical, parseRuntimeContent, runtimeDigest, type RuntimeContent } from "./runtime-results.ts";

interface FileImage { readonly content: RuntimeContent; readonly mode: number }
interface Entry { readonly path: string; readonly before: FileImage | null; readonly after: FileImage | null }
interface Manifest {
	readonly vmRepository?: true;
	readonly version: 1;
	readonly workspace: string;
	readonly baseRevision: string;
	readonly candidateId: string;
	readonly ownedPaths: readonly string[];
	readonly entries: readonly Entry[];
	/** False for operational candidates placed into a working directory that need not be a Git root. */
	readonly gitChecks: boolean;
	/** Branch-model worktree: the tip may have moved past the examined base through committed acceptances. Omitted for projection manifests, keeping their digest. */
	readonly branchModel?: true;
	/**
	 * Entry parents absent at `prepare`, deepest first: apply creates them, and rollback removes each one still
	 * empty. Omitted when there are none, so manifests written before this field keep their digest.
	 */
	readonly newDirectories?: readonly string[];
}
type State = "prepared" | "applying" | "applied" | "rolled_back" | "needs_reconciliation";
type Direction = "apply" | "rollback";
interface JournalRow { id: string; manifest_json: string; state: State; direction: Direction | null; error: string | null; override_reason: string | null }
export interface IntegrationStatus {
	readonly id: string;
	readonly state: State;
	readonly direction: Direction | null;
	readonly error: string | null;
	/** The operator's stated reason for integrating past a running sibling, or null when none was needed. */
	readonly overrideReason: string | null;
}
export interface IntegrationInput {
	readonly vmRepository?: true;
	readonly workspace: string;
	readonly baseRevision: string;
	readonly candidateId: string;
	readonly ownedPaths: readonly string[];
	readonly changes: readonly { readonly path: string; readonly after: RuntimeContent | null; readonly mode: number }[];
	/** Default true. Coding candidates require the Git root, HEAD and clean tracked preimages; operational placement skips only those checks. */
	readonly gitChecks?: boolean;
	/** Branch-model runs commit acceptances, so the tip may have moved past the examined revision; an ancestor tip is admitted. */
	readonly branchModel?: true;
	/** Recorded verbatim when the caller integrated past a running sibling; never inferred. */
	readonly overrideReason?: string | null;
}

function validateVmCheckout(workspace: string, revision: string, owned: readonly string[], applied: readonly { revision: string; path: string; text: string }[] = [], allowAncestor = false): void {
	try {
		execFileSync("python3", ["-ISB", join(import.meta.dirname, "../scripts/vm_snapshot.py"), revision, "--owned"], {
			cwd: workspace, input: JSON.stringify({ owned, applied, ...(allowAncestor ? { allowAncestor: true } : {}) }), stdio: ["pipe", "ignore", "pipe"], timeout: 60_000,
		});
	} catch (error) {
		const stderr = object(error) && Buffer.isBuffer(error.stderr) ? error.stderr.toString() : "";
		const path = /VM local conflict at ([a-zA-Z0-9._/-]+):/.exec(stderr)?.[1];
		throw new Error(`VM checkout conflict${path ? ` at ${path}` : " or admission unavailable"}; verify HEAD, index and owned paths before placement`);
	}
}

function relativePath(path: string): string {
	if (!path || isAbsolute(path) || path.includes("\\") || path.includes("\0") || path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) throw new Error(`invalid integration path: ${JSON.stringify(path)}`);
	return path;
}
function mode(value: unknown): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0o777) throw new Error("unsupported file mode");
	return value;
}
function object(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function text(value: unknown): string { if (typeof value !== "string" || !value.trim()) throw new Error("invalid integration text"); return value; }
function fileImage(value: unknown): FileImage | null {
	if (value === null) return null;
	if (!object(value)) throw new Error("invalid integration image");
	return { content: parseRuntimeContent(value.content), mode: mode(value.mode) };
}
function parseManifest(raw: string): Manifest {
	const value: unknown = JSON.parse(raw);
	if (!object(value) || value.version !== 1 || !Array.isArray(value.entries) || !Array.isArray(value.ownedPaths)) throw new Error("invalid integration manifest");
	if (value.gitChecks !== undefined && typeof value.gitChecks !== "boolean") throw new Error("invalid integration manifest");
	if (value.branchModel !== undefined && value.branchModel !== true) throw new Error("invalid integration manifest");
	if (value.newDirectories !== undefined && !Array.isArray(value.newDirectories)) throw new Error("invalid integration manifest");
	return {
		...(value.newDirectories === undefined ? {} : { newDirectories: value.newDirectories.map((path: unknown) => relativePath(text(path))) }),
		version: 1, workspace: text(value.workspace), baseRevision: text(value.baseRevision), candidateId: text(value.candidateId),
		gitChecks: value.gitChecks !== false,
		...(value.branchModel === true ? { branchModel: true } : {}),
		...(value.vmRepository === true ? { vmRepository: true } : {}),
		ownedPaths: value.ownedPaths.map((path) => relativePath(text(path))),
		entries: value.entries.map((entry: unknown) => {
			if (!object(entry)) throw new Error("invalid integration entry");
			return { path: relativePath(text(entry.path)), before: fileImage(entry.before), after: fileImage(entry.after) };
		}),
	};
}
function git(workspace: string, arg: string): string {
	return execFileSync("git", ["-C", workspace, "rev-parse", arg], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim();
}
/** Branch-model parallel writers examine an earlier tip; the current tip must descend from the examined revision. */
function admitsMovedTip(workspace: string, baseRevision: string): boolean {
	try {
		execFileSync("git", ["-C", workspace, "merge-base", "--is-ancestor", baseRevision, "HEAD"], { stdio: "ignore", timeout: 10_000 });
		return true;
	} catch { return false; }
}
function absent(error: unknown): boolean { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
function notEmpty(error: unknown): boolean { return error instanceof Error && "code" in error && (error.code === "ENOTEMPTY" || error.code === "EEXIST"); }
function depth(path: string): number { return path.split("/").length; }
function syncDirectory(path: string): void {
	const fd = openSync(path, constants.O_RDONLY);
	try { fsyncSync(fd); } finally { closeSync(fd); }
}
function readBounded(fd: number): Buffer {
	const limit = 16 * 1024 * 1024;
	if (fstatSync(fd).size > limit) throw new Error("integration file exceeds 16 MiB limit");
	const chunks: Buffer[] = [];
	let bytes = 0;
	for (;;) {
		const chunk = Buffer.alloc(Math.min(64 * 1024, limit + 1 - bytes));
		const count = readSync(fd, chunk, 0, chunk.length, null);
		if (!count) return Buffer.concat(chunks, bytes);
		bytes += count;
		if (bytes > limit) throw new Error("integration file exceeds 16 MiB limit");
		chunks.push(chunk.subarray(0, count));
	}
}

/** Serialized private filesystem checkpoints. This is not an ownership audit or semantic acceptance. */
export class RuntimeIntegration {
	private readonly db: Database;
	private readonly content: RuntimeContentStore;
	private readonly stagingRoot: string;

	constructor(dbPath: string) {
		this.content = new RuntimeContentStore(dbPath);
		this.stagingRoot = join(realpathSync(dirname(dbPath)), "runtime-integration-staging");
		this.db = new Database(dbPath);
		chmodSync(dbPath, 0o600);
		this.db.exec(`PRAGMA busy_timeout=5000;
			CREATE TABLE IF NOT EXISTS runtime_integrations (
				id TEXT PRIMARY KEY, workspace TEXT NOT NULL, manifest_json TEXT NOT NULL,
				state TEXT NOT NULL CHECK(state IN ('prepared','applying','applied','rolled_back','needs_reconciliation')),
				direction TEXT CHECK(direction IS NULL OR direction IN ('apply','rollback')), error TEXT
			);
			CREATE UNIQUE INDEX IF NOT EXISTS runtime_integration_owner ON runtime_integrations(workspace)
				WHERE state IN ('prepared','applying','needs_reconciliation');
			CREATE TRIGGER IF NOT EXISTS runtime_integration_manifest_immutable
				BEFORE UPDATE OF id,workspace,manifest_json ON runtime_integrations
				BEGIN SELECT RAISE(ABORT, 'integration manifest is immutable'); END;
		`);
		// Additive: rows written before the sibling guard existed carry no override and read as null.
		if (!this.db.query("SELECT 1 FROM pragma_table_info('runtime_integrations') WHERE name='override_reason'").get()) {
			this.db.exec("ALTER TABLE runtime_integrations ADD COLUMN override_reason TEXT");
		}
	}

	private transaction<T>(work: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try { const result = work(); this.db.exec("COMMIT"); return result; }
		catch (error) { this.db.exec("ROLLBACK"); throw error; }
	}

	private row(id: string): JournalRow {
		const row = this.db.query<JournalRow, [string]>("SELECT * FROM runtime_integrations WHERE id=?").get(id);
		if (!row) throw new Error("unknown integration");
		if (runtimeDigest(parseManifest(row.manifest_json)) !== id) throw new Error("integration manifest digest mismatch");
		return row;
	}

	private acceptedManifests(runId: string, workspace: string): Manifest[] {
		const root = realpathSync(workspace);
		const rows = this.db.query<{ id: string; candidate_id: string }, [string, string]>(`
			SELECT i.id, a.candidate_id FROM runtime_attempts a
			JOIN runtime_decisions d ON d.attempt_key=a.attempt_key AND d.candidate_id=a.candidate_id
			JOIN runtime_integrations i ON i.id=d.integration_id
			WHERE a.run_id=? AND a.superseded_at IS NULL AND d.decision='accepted'
			AND i.workspace=? AND i.state='applied' AND NOT EXISTS (
				SELECT 1 FROM runtime_decision_corrections c WHERE c.attempt_key=a.attempt_key)
			-- rowid is journal insertion order, which is apply order: the owner index makes a workspace's
			-- integrations strictly sequential. The manifest digest (i.id) is not apply order, so ordering by
			-- it lets an earlier write shadow a later fix iteration in the per-path dedup below.
			ORDER BY i.rowid`).all(runId, root);
		return rows.map(({ id, candidate_id }) => {
			const row = this.row(id);
			const manifest = parseManifest(row.manifest_json);
			if (row.state !== "applied" || manifest.candidateId !== candidate_id || manifest.workspace !== root || (!manifest.gitChecks && manifest.baseRevision !== "vm-create-only")) throw new Error("VM integration binding mismatch");
			return manifest;
		});
	}

	publishAccepted(runId: string, workspace: string, target: string, revision: string, expected: number): IntegrationStatus {
		const candidateId = `publication:${runId}`;
		const previous = this.forCandidate(target, candidateId);
		if (previous) return this.apply(previous.id);
		const manifests = this.acceptedManifests(runId, workspace);
		if (!manifests.length || manifests.length !== expected || manifests.some(m => !m.vmRepository || m.baseRevision !== revision)) throw new Error('missing or stale build integrations');
		const all = manifests.flatMap(m => m.entries.map(({ path, after }) => {
			if (!after) return { path, after: null, mode: 0o644 };
			if (after.mode !== 0o644) throw new Error('unsupported publication image');
			return { path, after: after.content, mode: after.mode };
		}));
		// A fix iteration rewrites a path an earlier iteration already integrated. Manifests are in apply
		// order, so keep only the latest image per path; otherwise the combined journal holds overlapping
		// entries for the same path and prepare() refuses the publication.
		const changes = [...new Map(all.map(entry => [entry.path.toLowerCase(), entry])).values()];
		const prepared = this.prepare({ candidateId, workspace: target, baseRevision: revision, vmRepository: true,
			ownedPaths: [...new Set(manifests.flatMap(m => m.ownedPaths))], changes });
		return this.apply(prepared.id);
	}

	/** Only retained postimages, never bytes from a dirty working tree. */
	acceptedVmFiles(runId: string, workspace: string): { revision: string; path: string; text: string }[] {
		let remaining = 16 * 1024 * 1024;
		// Manifests arrive in apply order; a path rewritten by a later fix iteration keeps only its latest postimage.
		const latest = new Map<string, { revision: string; path: string; text: string }>();
		for (const manifest of this.acceptedManifests(runId, workspace)) {
			for (const { path, after } of manifest.entries) {
				if (!after && manifest.vmRepository) {
					latest.set(path.toLowerCase(), { revision: manifest.baseRevision, path, text: '\0!removed' });
					continue;
				}
				if (!after || after.mode !== 0o644) throw new Error("unsupported VM integration image");
				const bytes = this.content.read(after.content, Math.min(4 * 1024 * 1024, remaining));
				remaining -= bytes.length;
				const decoded = bytes.toString("utf8");
				const text = decoded.includes("\0") || !Buffer.from(decoded).equals(bytes) ? "\0" + bytes.toString("base64") : decoded;
				latest.set(path.toLowerCase(), { revision: manifest.baseRevision, path, text });
			}
		}
		return [...latest.values()];
	}

	/** Whether an earlier integration in this workspace already applied this exact path. */
	private appliedHere(workspace: string, path: string): boolean {
		const rows = this.db.query<{ manifest_json: string }, [string]>("SELECT manifest_json FROM runtime_integrations WHERE workspace=? AND state='applied'").all(workspace);
		return rows.some((row) => {
			try { return parseManifest(row.manifest_json).entries.some((entry) => entry.path === path); } catch { return false; }
		});
	}

	/** Whether an earlier applied integration in this workspace produced exactly this content at this path. */
	private appliedContentHere(workspace: string, path: string, address: string): boolean {
		const rows = this.db.query<{ manifest_json: string }, [string]>("SELECT manifest_json FROM runtime_integrations WHERE workspace=? AND state='applied'").all(workspace);
		return rows.some((row) => {
			try { return parseManifest(row.manifest_json).entries.some((entry) => entry.path === path && entry.after?.content.sha256 === address); } catch { return false; }
		});
	}

	/** The accepted, applied postimages for this workspace as a dispatch-style projection, so a later write's preimage is validated against this run's own output rather than the original HEAD. */
	private appliedProjection(workspace: string): { revision: string; path: string; text: string }[] {
		const root = realpathSync(workspace);
		// rowid is apply order (see acceptedManifests); the manifest digest id is not.
		const rows = this.db.query<{ manifest_json: string }, [string]>("SELECT manifest_json FROM runtime_integrations WHERE workspace=? AND state='applied' ORDER BY rowid").all(root);
		let remaining = 16 * 1024 * 1024;
		const latest = new Map<string, { revision: string; path: string; text: string }>();
		for (const row of rows) {
			const manifest = parseManifest(row.manifest_json);
			for (const { path, after } of manifest.entries) {
				if (!after && manifest.vmRepository) latest.set(path.toLowerCase(), { revision: manifest.baseRevision, path, text: '\0!removed' });
				if (!after || after.mode !== 0o644) continue;
				const bytes = this.content.read(after.content, Math.min(4 * 1024 * 1024, remaining));
				remaining -= bytes.length;
				const decoded = bytes.toString("utf8");
				const text = decoded.includes("\0") || !Buffer.from(decoded).equals(bytes) ? "\0" + bytes.toString("base64") : decoded;
				latest.set(path.toLowerCase(), { revision: manifest.baseRevision, path, text });
			}
		}
		return [...latest.values()];
	}

	/** Dirty applied output covered by prospective file or directory ownership, including deletions. */
	dirtyAppliedPaths(workspace: string, ownedPaths: readonly string[]): string[] {
		const root = realpathSync(resolve(workspace));
		const owned = ownedPaths.map((path) => realpathExistingPrefix(resolve(root, path)));
		const rows = this.db.query<{ id: string }, [string]>("SELECT id FROM runtime_integrations WHERE workspace=? AND state='applied'").all(root);
		const paths = new Set<string>();
		for (const row of rows) {
			const manifest = parseManifest(this.row(row.id).manifest_json);
			for (const entry of manifest.entries) {
				const target = resolve(root, entry.path);
				if (!owned.some((path) => target === path || target.startsWith(`${path}/`) || path.startsWith(`${target}/`))) continue;
				const options = { encoding: "utf8" as const, timeout: 10_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } };
				const status = execFileSync("git", ["--literal-pathspecs", "-C", root, "status", "--porcelain", "--untracked-files=all", "--", entry.path], options);
				if (!status.trim()) continue;
				const lastCommit = (revision: string) => execFileSync("git", ["--literal-pathspecs", "-C", root, "log", "-1", "--format=%H", revision, "--", entry.path], options).trim();
				if (!manifest.gitChecks || lastCommit(manifest.baseRevision) === lastCommit("HEAD")) paths.add(entry.path);
			}
		}
		return [...paths].sort();
	}

	/** The integration journaled for a candidate in a workspace, if any, and whether it ran Git checks. */
	forCandidate(workspace: string, candidateId: string): (IntegrationStatus & { readonly gitChecks: boolean }) | null {
		const row = this.db.query<JournalRow, [string, string]>("SELECT * FROM runtime_integrations WHERE workspace=? AND json_extract(manifest_json,'$.candidateId')=?").get(realpathSync(resolve(workspace)), candidateId);
		return row ? { ...this.get(row.id), gitChecks: parseManifest(row.manifest_json).gitChecks } : null;
	}

	get(id: string): IntegrationStatus {
		const row = this.row(id);
		return { id, state: row.state, direction: row.direction, error: row.error, overrideReason: row.override_reason };
	}

	/**
	 * Resolves an entry's absolute target. Every existing parent must be a real directory and, with Git
	 * checks, must not hold a nested repository or submodule. A missing parent means the file is absent
	 * (null); `createParents` makes the missing directories when a file is about to be written. A directory
	 * made here is new and empty, so it holds no nested repository and nothing in Git's index.
	 */
	private target(workspace: string, path: string, gitChecks: boolean, createParents = false): string | null {
		relativePath(path);
		const parts = path.split("/");
		let parent = workspace;
		for (const [index, part] of parts.slice(0, -1).entries()) {
			parent = join(parent, part);
			const name = parts.slice(0, index + 1).join("/");
			const refused = (cause?: unknown) => new Error(`integration parent ${name} of ${path} is missing or not a real directory`, { cause });
			let stat;
			try { stat = lstatSync(parent); }
			catch (error) {
				if (!absent(error)) throw refused(error);
				if (!createParents) return null;
				mkdirSync(parent);
				syncDirectory(dirname(parent));
				stat = lstatSync(parent);
			}
			if (!stat.isDirectory() || stat.isSymbolicLink()) throw refused();
			if (!gitChecks) continue;
			try { lstatSync(join(parent, ".git")); }
			catch (error) { if (absent(error)) continue; throw error; }
			throw new Error(`integration parent ${name} of ${path} is a submodule or nested repository, which is unsupported`);
		}
		return join(workspace, ...parts);
	}

	/** The parents of `path` that do not exist in the workspace, shallowest first. */
	private absentParents(workspace: string, path: string): string[] {
		const parts = path.split("/").slice(0, -1);
		for (let index = 0; index < parts.length; index++) {
			try { lstatSync(join(workspace, ...parts.slice(0, index + 1))); }
			catch (error) {
				if (!absent(error)) throw error;
				return parts.slice(index).map((_, offset) => parts.slice(0, index + offset + 1).join("/"));
			}
		}
		return [];
	}

	/**
	 * Removes the directories this integration's apply created, deepest first. A directory that holds
	 * anything is kept; one whose path now crosses a symlink or a non-directory stops the rollback.
	 */
	private removeNewDirectories(manifest: Manifest): void {
		for (const directory of manifest.newDirectories ?? []) {
			const parts = directory.split("/");
			let missing = false;
			for (let index = 0; index < parts.length && !missing; index++) {
				const component = parts.slice(0, index + 1).join("/");
				let stat;
				try { stat = lstatSync(join(manifest.workspace, component)); }
				catch (error) { if (!absent(error)) throw error; missing = true; continue; }
				if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`integration rollback cannot remove ${directory}: ${component} is not a real directory`);
			}
			if (missing) continue;
			const path = join(manifest.workspace, directory);
			try { rmdirSync(path); syncDirectory(dirname(path)); }
			catch (error) { if (!absent(error) && !notEmpty(error)) throw error; }
		}
	}

	private snapshot(workspace: string, path: string, retain: boolean, gitChecks: boolean): FileImage | null {
		const target = this.target(workspace, path, gitChecks);
		if (target === null) return null;
		let stat;
		try { stat = lstatSync(target); } catch (error) { if (absent(error)) return null; throw error; }
		if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("integration requires a regular file without symlinks or hard links");
		if (stat.size > 16 * 1024 * 1024) throw new Error("integration file exceeds 16 MiB limit");
		const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
		let bytes: Buffer;
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error("integration preimage changed while reading");
			bytes = readBounded(fd);
		} finally { closeSync(fd); }
		const content = retain ? this.content.retain(bytes) : { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
		return { content, mode: stat.mode & 0o777 };
	}

	prepare(input: IntegrationInput, validate: () => void = () => {}): IntegrationStatus {
		const workspace = realpathSync(resolve(input.workspace));
		const ownedPaths = input.ownedPaths.map(relativePath);
		const gitChecks = input.gitChecks !== false;
		if (!input.changes.length) throw new Error("integration requires file changes");
		return this.transaction(() => {
			validate();
			const previous = this.db.query<JournalRow, [string, string]>("SELECT * FROM runtime_integrations WHERE workspace=? AND json_extract(manifest_json,'$.candidateId')=?").get(workspace, input.candidateId);
			if (previous) {
				const manifest = parseManifest(previous.manifest_json);
				const changes = manifest.entries.map((entry) => ({ path: entry.path, after: entry.after?.content ?? null, mode: entry.after?.mode ?? 0o644 }));
				const requested = input.changes.map((change) => ({ ...change, mode: change.after === null ? 0o644 : change.mode }));
				if (manifest.baseRevision !== input.baseRevision || manifest.gitChecks !== gitChecks || manifest.vmRepository !== input.vmRepository || canonical(manifest.ownedPaths) !== canonical(ownedPaths) || canonical(changes) !== canonical(requested)) throw new Error("conflicting candidate integration");
				for (const entry of manifest.entries) { if (entry.before) this.content.verify(entry.before.content); if (entry.after) this.content.verify(entry.after.content); }
				return this.get(previous.id);
			}
			this.stagingDirectory(workspace);
			if (gitChecks) {
				if (realpathSync(git(workspace, "--show-toplevel")) !== workspace) throw new Error("integration workspace must be the Git root");
				if (git(workspace, "HEAD") !== input.baseRevision && !(input.branchModel === true && admitsMovedTip(workspace, input.baseRevision))) throw new Error("candidate base revision changed");
			} else if (!lstatSync(workspace).isDirectory()) throw new Error("integration workspace must be a directory");
			const active = this.db.query("SELECT id FROM runtime_integrations WHERE workspace=? AND state IN ('prepared','applying','needs_reconciliation')").get(workspace);
			if (active) throw new Error("workspace has an active integration");
			const seen: string[] = [];
			const newDirectories = new Set<string>();
			if (input.vmRepository) validateVmCheckout(workspace, input.baseRevision, ownedPaths, this.appliedProjection(workspace), input.branchModel === true);
			const entries = input.changes.map((change): Entry => {
				const path = relativePath(change.path);
				if (!ownedPaths.some((owned) => path === owned || path.startsWith(`${owned}/`))) throw new Error("unowned integration path");
				if (seen.some((other) => other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`))) throw new Error("overlapping integration entries");
				seen.push(path);
				const before = this.snapshot(workspace, path, true, gitChecks);
				// A create-only destination may be overwritten only when it is exactly the accepted output of an
				// earlier applied integration at this path (a second write); unrelated pre-existing files stay refused.
				if (before && input.baseRevision === "vm-create-only" && !this.appliedContentHere(workspace, path, before.content.sha256)) throw new Error("VM destination exists");
				if (gitChecks && !input.vmRepository) {
					const status = execFileSync("git", ["--literal-pathspecs", "-C", workspace, "status", "--porcelain", "--untracked-files=all", "--", path], { encoding: "utf8", timeout: 10_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
					// A path this journal already applied and nobody committed is the graph's own doing, not the
					// operator's: rounds hand their output to each other through the workspace, so the duty to commit
					// between them is named here rather than surfacing as a bare dirty-preimage refusal.
					if (status.trim() && this.appliedHere(workspace, path)) throw new Error(`candidate preimage ${path} is uncommitted output of an earlier applied integration in this workspace; discard this candidate, obtain an authorized commit of the previous integration, then dispatch a replacement worker; committing beneath this candidate invalidates its base revision`);
					if (status.trim()) throw new Error("candidate preimage is dirty or untracked");
					if (before) {
						try { execFileSync("git", ["--literal-pathspecs", "-C", workspace, "ls-files", "--error-unmatch", "--", path], { stdio: "pipe", timeout: 10_000 }); }
						catch { throw new Error("candidate preimage is untracked or ignored"); }
					}
				}
				const after = change.after === null ? null : { content: parseRuntimeContent(change.after), mode: mode(change.mode) };
				if (after) {
					if (after.content.bytes > 16 * 1024 * 1024) throw new Error("integration file exceeds 16 MiB limit");
					this.content.verify(after.content);
					for (const directory of this.absentParents(workspace, path)) newDirectories.add(directory);
				}
				return { path, before, after };
			});
			const created = [...newDirectories].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0));
			const manifest: Manifest = { version: 1, workspace, baseRevision: input.baseRevision, candidateId: text(input.candidateId), ownedPaths, entries, gitChecks, ...(input.vmRepository ? { vmRepository: true } : {}), ...(input.branchModel === true ? { branchModel: true } : {}), ...(created.length ? { newDirectories: created } : {}) };
			const id = runtimeDigest(manifest);
			// The override is not part of the manifest: it records how this integration came to be prepared, not
			// what it does, so it must not change the digest two identical candidates share.
			this.db.query("INSERT INTO runtime_integrations(id,workspace,manifest_json,state,override_reason) VALUES (?,?,?,'prepared',?)").run(id, workspace, canonical(manifest), input.overrideReason ?? null);
			return this.get(id);
		});
	}

	private stagingDirectory(workspace: string): void {
		mkdirSync(this.stagingRoot, { recursive: true, mode: 0o700 });
		const stat = lstatSync(this.stagingRoot);
		if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new Error("integration staging requires a private real directory");
		if (stat.dev !== lstatSync(workspace).dev) throw new Error("integration staging and workspace must be on the same filesystem");
		syncDirectory(dirname(this.stagingRoot));
	}

	private temporary(manifest: Manifest, entry: Entry): string {
		this.stagingDirectory(manifest.workspace);
		return join(this.stagingRoot, runtimeDigest({ manifest, path: entry.path }));
	}

	private clearTemporary(path: string): void {
		try {
			const stat = lstatSync(path);
			if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("unsafe integration staging file");
			unlinkSync(path);
			syncDirectory(this.stagingRoot);
		} catch (error) { if (!absent(error)) throw error; }
	}

	private replace(manifest: Manifest, entry: Entry, image: FileImage | null): void {
		const target = this.target(manifest.workspace, entry.path, manifest.gitChecks, image !== null);
		if (target === null) throw new Error(`integration parent of ${entry.path} is missing`);
		if (image === null) { unlinkSync(target); syncDirectory(dirname(target)); return; }
		this.content.verify(image.content);
		const contentFd = openSync(this.content.path(image.content), constants.O_RDONLY | constants.O_NOFOLLOW);
		let bytes: Buffer;
		try { bytes = readBounded(contentFd); } finally { closeSync(contentFd); }
		if (bytes.length !== image.content.bytes || createHash("sha256").update(bytes).digest("hex") !== image.content.sha256) throw new Error("integration content digest mismatch");
		const temporary = this.temporary(manifest, entry);
		this.clearTemporary(temporary);
		const fd = openSync(temporary, "wx", 0o600);
		try {
			try { writeFileSync(fd, bytes); fchmodSync(fd, image.mode); fsyncSync(fd); }
			finally { closeSync(fd); }
			syncDirectory(this.stagingRoot);
			renameSync(temporary, target); syncDirectory(dirname(target)); syncDirectory(this.stagingRoot);
		}
		finally { try { unlinkSync(temporary); } catch (error) { if (!absent(error)) throw error; } }
	}

	/** One filesystem step per transaction; content states remain authoritative after a lost acknowledgement. */
	advance(id: string, direction: Direction): IntegrationStatus {
		// Commit the recovery direction before any filesystem mutation; a rollback intent must
		// survive a crash even when the next file's acknowledgement never reaches SQLite.
		this.transaction(() => {
			const row = this.row(id);
			if (row.state === "applied" || row.state === "rolled_back") return;
			if (row.direction === "rollback" && direction === "apply") throw new Error("integration is rolling back");
			this.db.query("UPDATE runtime_integrations SET direction=? WHERE id=?").run(direction, id);
		});
		const result = this.transaction((): { status: IntegrationStatus; failure?: Error } => {
			const row = this.row(id);
			if (row.state === "applied" || row.state === "rolled_back") {
				if ((row.state === "applied") !== (direction === "apply")) throw new Error(`integration is ${row.state}`);
				return { status: this.get(id) };
			}
			if (row.direction === "rollback" && direction === "apply") throw new Error("integration is rolling back");
			const manifest = parseManifest(row.manifest_json);
			const branchTip = manifest.branchModel === true;
			if (manifest.vmRepository && row.state === "prepared" && direction === "apply") {
				validateVmCheckout(manifest.workspace, manifest.baseRevision, manifest.ownedPaths, this.appliedProjection(manifest.workspace), branchTip);
			}
			try {
				if (realpathSync(manifest.workspace) !== manifest.workspace || (manifest.gitChecks && git(manifest.workspace, "HEAD") !== manifest.baseRevision && !(branchTip && admitsMovedTip(manifest.workspace, manifest.baseRevision)))) throw new Error("integration base revision changed");
				const observed = manifest.entries.map((entry) => {
					this.clearTemporary(this.temporary(manifest, entry));
					for (const image of [entry.before, entry.after]) if (image) this.content.verify(image.content);
					const image = this.snapshot(manifest.workspace, entry.path, false, manifest.gitChecks);
					if (canonical(image) !== canonical(entry.before) && canonical(image) !== canonical(entry.after)) throw new Error(`integration conflict at ${entry.path}`);
					return image;
				});
				const index = manifest.entries.findIndex((entry, index) => canonical(observed[index]) !== canonical(direction === "apply" ? entry.after : entry.before));
				if (index === -1) {
					if (direction === "rollback") this.removeNewDirectories(manifest);
					this.db.query("UPDATE runtime_integrations SET state=?,direction=?,error=NULL WHERE id=?").run(direction === "apply" ? "applied" : "rolled_back", direction, id);
				} else {
					const entry = manifest.entries[index];
					this.replace(manifest, entry, direction === "apply" ? entry.after : entry.before);
					this.db.query("UPDATE runtime_integrations SET state='applying',direction=?,error=NULL WHERE id=?").run(direction, id);
				}
				return { status: this.get(id) };
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(String(error));
				this.db.query("UPDATE runtime_integrations SET state='needs_reconciliation',direction=?,error=? WHERE id=?").run(direction, failure.message, id);
				return { status: this.get(id), failure };
			}
		});
		if (result.failure) throw result.failure;
		return result.status;
	}

	apply(id: string): IntegrationStatus { return this.finish(id, "apply"); }
	rollback(id: string): IntegrationStatus { return this.finish(id, "rollback"); }

	/**
	 * Reverses an `applied` placement, which `rollback` refuses, with or without Git checks. Each file
	 * must still equal its placed image or its preimage, so a later edit stops the undo in
	 * `needs_reconciliation` and is never overwritten. Undo writes files only and never runs Git.
	 */
	undo(id: string): IntegrationStatus {
		this.transaction(() => {
			const row = this.row(id);
			const manifest = parseManifest(row.manifest_json);
			if (row.state !== "applied") return;
			const active = this.db.query("SELECT id FROM runtime_integrations WHERE workspace=? AND id<>? AND state IN ('prepared','applying','needs_reconciliation')").get(manifest.workspace, id);
			if (active) throw new Error("undo refused: the workspace has an active integration");
			this.db.query("UPDATE runtime_integrations SET state='applying',direction='rollback',error=NULL WHERE id=?").run(id);
		});
		return this.finish(id, "rollback");
	}
	private finish(id: string, direction: Direction): IntegrationStatus {
		let result = this.advance(id, direction);
		while (result.state === "applying") result = this.advance(id, direction);
		return result;
	}
	close(): void { this.db.close(); }
}
