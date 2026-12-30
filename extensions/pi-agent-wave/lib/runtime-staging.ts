import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, lstatSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { makeScratchDir } from "./agent-paths.mjs";
import { type AgentFsAudit, DEFAULT_IGNORED_PATHS, auditAgentFsChanges, agentFsAuditErrorMessage, ownedRelativePaths } from "./agentfs-sandbox.ts";
import { RuntimeContentStore } from "./runtime-content.ts";
import { canonical, parseRuntimeContent, type RuntimeContent } from "./runtime-results.ts";

export interface RuntimeStagingManifest {
	readonly version: 1;
	readonly attemptKey: string;
	readonly workspace: string;
	readonly baseRevision: string;
	readonly snapshotDigest: string;
	readonly vmRepository?: true;
	readonly ownedPaths: readonly string[];
	readonly changes: readonly { readonly path: string; readonly after: RuntimeContent | null; readonly mode: number }[];
	readonly readOnly: boolean;
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function text(value: unknown): string { if (typeof value !== "string" || !value.trim()) throw new Error("invalid staging manifest text"); return value; }

export function parseRuntimeStagingManifest(value: unknown): RuntimeStagingManifest {
	if (!object(value) || value.version !== 1 || typeof value.readOnly !== "boolean" || !Array.isArray(value.ownedPaths) || !Array.isArray(value.changes)) throw new Error("invalid staging manifest");
	if (typeof value.snapshotDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.snapshotDigest)) throw new Error("invalid staging snapshot digest");
	const changes = value.changes.map((change: unknown) => {
		if (!object(change) || typeof change.mode !== "number" || !Number.isInteger(change.mode) || change.mode < 0 || change.mode > 0o777) throw new Error("invalid staging file mode");
		return { path: text(change.path), after: change.after === null ? null : parseRuntimeContent(change.after), mode: change.mode };
	});
	if (value.readOnly && changes.length) throw new Error("read-only staging cannot contain changes");
	return { version: 1, ...(value.vmRepository === true ? { vmRepository: true } : {}), attemptKey: text(value.attemptKey), workspace: text(value.workspace), baseRevision: text(value.baseRevision), snapshotDigest: value.snapshotDigest, ownedPaths: value.ownedPaths.map(text), changes, readOnly: value.readOnly };
}

type VmBase = Pick<RuntimeStagingInput, "baseDir" | "baseRevision" | "attemptKey" | "ownedPaths"> & {
	/** Accepted postimages projected into this attempt; a second write is compared against them, not HEAD. */
	readonly vmRenames?: unknown;
	readonly vmAppliedBase?: readonly { readonly path: string; readonly revision: string; readonly text: string }[];
};

function projectedBytes(value: string): Buffer {
	return value.startsWith("\0") ? Buffer.from(value.slice(1), "base64") : Buffer.from(value);
}

/**
 * The one guest path grammar (US-011). A path the guest cannot represent must be refused where it
 * is first adopted, never silently dropped or escaped into a different name. Callers keep their own
 * diagnostic; the rule itself lives here so init, staging and publication cannot drift apart.
 */
export function guestPathSupported(path: string): boolean {
	if (!path || Buffer.byteLength(path) > 256 || path.normalize("NFC") !== path || /\.py[co]$/i.test(path)) return false;
	return path.split("/").every(part => Buffer.byteLength(part) <= 255 && /^[\p{L}\p{Nd}_.-]+$/u.test(part)
		&& ![".", "..", ".git", "__pycache__"].includes(part.toLowerCase()));
}

/** Fail closed before launch if a projected postimage is malformed, unsafe or oversize. */
export function validateVmAppliedBase(files: readonly { readonly path: string; readonly revision: string; readonly text: string }[]): void {
	let total = 0;
	const seen = new Set<string>();
	for (const { path, text } of files) {
		if (seen.has(path.toLowerCase())) throw new Error("duplicate projected postimage");
		seen.add(path.toLowerCase());
		if (!guestPathSupported(path)) throw new Error("unsafe projected postimage path");
		if (typeof text !== "string" || text.length > 6 * 1024 * 1024) throw new Error("oversize projected postimage");
		if (text === '\0!removed') continue;
		const bytes = projectedBytes(text);
		if (bytes.length > 4 * 1024 * 1024) throw new Error("oversize projected postimage");
		if (text.startsWith("\0") ? bytes.toString("base64") !== text.slice(1) : text.includes("\0") || bytes.toString() !== text) throw new Error("invalid projected postimage encoding");
		total += bytes.length;
		if (total > 16 * 1024 * 1024) throw new Error("projected postimages exceed budget");
	}
}

/** Retain the verified stopped delta without reading any guest-named file from the checkout. */
export function stageVmDelta(input: VmBase, delta: unknown, content: RuntimeContentStore) {
	const workspace = realpathSync(input.baseDir);
	const roots = ownedRelativePaths(workspace, input.ownedPaths.map(path => resolve(workspace, path)), "VM ownership", false);
	if (roots.errors.length || !object(delta) || delta.attemptKey !== input.attemptKey || delta.baseRevision !== input.baseRevision ||
		JSON.stringify(delta.ownedPaths) !== JSON.stringify(roots.relative) || !object(delta.edits)) throw new Error("VM snapshot binding mismatch");
	const entries = Object.entries(delta.edits).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
	if (!entries.length || entries.length > 128) throw new Error("invalid VM edit count");
	const removed = new Set<string>();
	if (input.vmRenames !== undefined || delta.renames !== undefined) {
		if (input.baseRevision === 'vm-create-only' || !Array.isArray(input.vmRenames) || !Array.isArray(delta.renames) ||
			!delta.renames.length || entries.length + delta.renames.length > 128 || canonical(input.vmRenames) !== canonical(delta.renames)) {
			throw new Error('VM rename binding mismatch');
		}
		const targets = new Set<string>();
		const written = new Set(entries.map(([name]) => name.toLowerCase()));
		for (const pair of delta.renames) {
			if (!object(pair) || typeof pair.from !== 'string' || typeof pair.to !== 'string' || !guestPathSupported(pair.from) ||
				!roots.relative.some(root => pair.from === root || String(pair.from).startsWith(`${root}/`)) ||
				written.has(pair.from.toLowerCase()) || targets.has(pair.to) || !Object.hasOwn(delta.edits, pair.to)) throw new Error('invalid VM rename');
			written.add(pair.from.toLowerCase());
			removed.add(pair.from);
			targets.add(pair.to);
		}
	}
	const base = new Map((input.vmAppliedBase ?? []).filter(item => item.revision === input.baseRevision && item.text !== '\0!removed').map(item => [item.path, projectedBytes(item.text)]));
	const names = new Map<string, string>();
	const filesSeen = new Set(entries.map(([path]) => path.toLowerCase()));
	const validated = entries.map(([path, value]) => {
		if (path.length > 256 || !roots.relative.some(root => path === root || path.startsWith(`${root}/`)) ||
			/\.py[co]$/i.test(path) || typeof value !== "string") throw new Error("invalid or unowned VM edit");
		const binary = value.startsWith("\0");
		const bytes = binary ? Buffer.from(value.slice(1), "base64") : Buffer.from(value);
		if (bytes.length > 4 * 1024 * 1024 || (binary ? bytes.toString("base64") !== value.slice(1) : value.includes("\0") || bytes.toString() !== value)) {
			throw new Error("invalid VM edit encoding or size");
		}
		if (!guestPathSupported(path)) throw new Error("invalid VM path");
		let prefix = "";
		for (const part of path.split("/")) {
			prefix = prefix ? `${prefix}/${part}` : part;
			const key = prefix.toLowerCase();
			if ((names.has(key) && names.get(key) !== prefix) || (prefix !== path && filesSeen.has(key))) throw new Error("ambiguous VM path");
			names.set(key, prefix);
		}
		if (input.baseRevision === "vm-create-only" && existsSync(join(workspace, path)) && !base.has(path)) throw new Error("VM destination exists");
		const projected = base.get(path);
		if (projected !== undefined && projected.equals(bytes)) throw new Error(`second write leaves ${path} unchanged`);
		return { path, bytes };
	});
	const writes = validated.map(({ path, bytes }) => ({ path, after: content.retain(bytes), mode: 0o644 }));
	const changes = [...writes, ...Array.from(removed, path => ({ path, after: null, mode: 0o644 }))];
	const snapshotDigest = createHash("sha256").update(canonical(delta)).digest("hex");
	const manifest = content.retain(Buffer.from(canonical({ version: 1, workspace, attemptKey: input.attemptKey,
		baseRevision: input.baseRevision, ownedPaths: roots.relative, snapshotDigest, changes, readOnly: false,
		...(input.baseRevision === "vm-create-only" ? {} : { vmRepository: true }) })));
	return { manifest, files: writes.map(change => change.after), changes };
}

export interface RuntimeStagingInput {
	readonly onRejectedAudit?: (audit: AgentFsAudit, snapshotDigest: string) => void;
	readonly agentFsExecutable: string;
	readonly snapshotPath: string;
	readonly baseDir: string;
	readonly baseRevision: string;
	readonly attemptKey: string;
	readonly ownedPaths: readonly string[];
	readonly readOnly: boolean;
	/**
	 * A home run owns its whole working directory. Paths inside a `.git` directory and paths under
	 * `excludedRoots` (the graph home) are dropped rather than staged: the journal refuses the first, and the
	 * second must never be placed over the live store. Platform sidecars never reach staging in any mode
	 * (`auditAgentFsChanges` ignores them).
	 */
	readonly ownWholeBase?: boolean;
	readonly excludedRoots?: readonly string[];
}

function snapshotDigest(path: string): string {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.isSymbolicLink() || existsSync(`${path}-wal`)) throw new Error("AgentFS staging requires a self-contained regular SQLite snapshot");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const hash = createHash("sha256"); const buffer = Buffer.alloc(64 * 1024);
		for (;;) { const size = readSync(fd, buffer, 0, buffer.length, null); if (!size) return hash.digest("hex"); hash.update(buffer.subarray(0, size)); }
	} finally { closeSync(fd); }
}

/** Reads an audited, closed AgentFS snapshot into private content storage; never exports host files. */
export function stageRuntimeAgentFs(input: RuntimeStagingInput, content: RuntimeContentStore): { manifest: RuntimeContent; files: readonly RuntimeContent[]; changes: readonly { readonly path: string; readonly after: RuntimeContent | null; readonly mode: number }[] } {
	if (!input.attemptKey.trim() || !input.baseRevision.trim()) throw new Error("staging requires attempt and base identity");
	const workspace = realpathSync(input.baseDir);
	const before = snapshotDigest(input.snapshotPath);
	const scratch = makeScratchDir(`pi-wave-staging-${process.pid}-`);
	try {
		const workingSnapshot = join(scratch, "snapshot.db");
		copyFileSync(input.snapshotPath, workingSnapshot);
		// Owned paths may arrive through a symlinked prefix (macOS /var -> /private/var); the manifest records them relative to the real workspace.
		const ownedPaths = input.ownedPaths.map((path) => { const absolute = resolve(workspace, path); try { return realpathSync(absolute); } catch { return absolute; } });
		const ownWholeBase = input.ownWholeBase === true;
		const audit = auditAgentFsChanges(workingSnapshot, workspace, ownedPaths, { closedSnapshot: true, ignoredPaths: DEFAULT_IGNORED_PATHS.map((path) => resolve(workspace, path)), agentFsExecutable: input.agentFsExecutable, ownWholeBase });
		const excluded = (input.excludedRoots ?? [])
			.map((root) => { try { return relative(workspace, realpathSync(root)); } catch { return relative(workspace, resolve(root)); } })
			.filter((path) => path && !path.startsWith("..") && !isAbsolute(path));
		const staged = (path: string): boolean => !ownWholeBase || !(path.split("/").includes(".git") || excluded.some((root) => path === root || path.startsWith(`${root}/`)));
		const errors = input.readOnly ? audit.errors.filter((error) => error.kind !== "audit_error") : audit.errors;
		if (!input.readOnly && (errors.length || audit.violations.length)) input.onRejectedAudit?.(audit, before);
		if (errors.length) throw new Error(agentFsAuditErrorMessage(errors));
		if (!input.readOnly && audit.violations.length) throw new Error(`AgentFS contains unowned changes: ${audit.violations.map((item) => item.path).join(", ")}`);
		const files: RuntimeContent[] = [];
		// Container directories carry no content of their own: an owned file's parents are created when it
		// is applied, so staging the container would only ask integration for a change Git does not model.
		const changes = (input.readOnly ? [] : audit.owned).filter((change) => change.kind !== "directory" && staged(change.path)).map((change) => {
			let after: RuntimeContent | null = null;
			if (change.kind === "file") {
				const result = spawnSync(input.agentFsExecutable, ["fs", workingSnapshot, "cat", `/${change.path}`], { shell: false, encoding: null, maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
				if (result.error || result.status !== 0) throw new Error(`AgentFS staging read failed for ${change.path}: ${result.error?.message ?? result.status}`);
				after = content.retain(result.stdout); files.push(after);
			}
			return { path: change.path, after, mode: change.mode ?? 0o644 };
		});
		if (snapshotDigest(input.snapshotPath) !== before) throw new Error("AgentFS snapshot changed during staging");
		const manifest = content.retain(Buffer.from(canonical({
			version: 1, attemptKey: input.attemptKey, workspace, baseRevision: input.baseRevision, snapshotDigest: before,
			// The whole base has no relative spelling, so a home run's manifest owns exactly the paths it staged.
			ownedPaths: ownWholeBase ? changes.map((change) => change.path) : ownedPaths.map((path) => relative(workspace, path)), changes, readOnly: input.readOnly,
		})));
		return { manifest, files, changes };
	} finally { rmSync(scratch, { recursive: true, force: true }); }
}
