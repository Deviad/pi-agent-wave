import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_IGNORED_PATHS, auditAgentFsChanges } from "../lib/agentfs-sandbox.ts";
import { stageRuntimeAgentFs } from "../lib/runtime-staging.ts";
import { RuntimeContentStore } from "../lib/runtime-content.ts";
import { buildAgentFsDelta } from "./support/agentfs-delta.ts";

const agentFsAvailable = spawnSync("sh", ["-c", "command -v agentfs"], { encoding: "utf8" }).status === 0;

// The committed form of the feasibility probe in
// agent-output/agentfs-phase2-investigation-2026-12-15/report.md §5.2: a hand-built schema-0.4 delta
// satisfies every reader and staging path the retired `agentfs run` launch fixtures used, with the real
// CLI still available for `fs cat`. This pins the synthetic builder the Phase-2 fixtures rely on.
test("synthetic delta feeds the closed-snapshot audit, the CLI audit and staging identically", () => {
	const root = mkdtempSync(join(tmpdir(), "agentfs-delta-proof-"));
	try {
		const base = join(root, "base"); mkdirSync(base);
		const dep = Buffer.alloc(9001, 7);
		writeFileSync(join(base, "note.txt"), "before");
		writeFileSync(join(base, "dep-0"), dep);

		const delta = join(root, "delta.db");
		const spec = {
			files: {
				"note.txt": { bytes: "after", base: "existing" as const },
				"owned.txt": "accepted\n",
				"app/topics/index.ts": "module\n",
				"dep-0": { bytes: dep, base: "existing" as const },
			},
		};
		buildAgentFsDelta(delta, spec);
		assert.equal(existsSync(`${delta}-wal`), false, "the builder emits a self-contained snapshot");

		// A clean copy for staging: the CLI-compare audit below creates -wal/-shm beside the file it reads.
		const staging = join(root, "staging.db");
		copyFileSync(delta, staging);

		const ignored = DEFAULT_IGNORED_PATHS.map((path) => resolve(base, path));
		const owned = [join(base, "owned.txt"), join(base, "app/topics/index.ts")];
		const closed = auditAgentFsChanges(delta, base, owned, { closedSnapshot: true, ignoredPaths: ignored });
		assert.deepEqual(closed.owned.map((change) => [change.path, change.kind]),
			[["app", "directory"], ["app/topics", "directory"], ["app/topics/index.ts", "file"], ["owned.txt", "file"]]);
		assert.deepEqual(closed.violations.map((change) => change.path), ["note.txt"]);
		assert.deepEqual(closed.errors, []);

		if (agentFsAvailable) {
			const cli = auditAgentFsChanges(delta, base, owned, { ignoredPaths: ignored });
			assert.deepEqual(cli.owned.map((change) => change.path), closed.owned.map((change) => change.path));
			assert.deepEqual(cli.violations.map((change) => change.path), ["note.txt"]);
			assert.deepEqual(cli.errors, []);
			// The real CLI reads the hand-built schema.
			const cat = spawnSync("agentfs", ["fs", delta, "cat", "/owned.txt"], { encoding: "utf8" });
			assert.equal(cat.status, 0, cat.stderr);
			assert.equal(cat.stdout, "accepted\n");
		}

		// Tampering an unchanged existing file surfaces it as a violation (the counted-CLI mechanism).
		const tampered = Buffer.from(dep); tampered[9000] ^= 1; writeFileSync(join(base, "dep-0"), tampered);
		const afterTamper = auditAgentFsChanges(delta, base, owned, { closedSnapshot: true, ignoredPaths: ignored });
		assert.deepEqual(afterTamper.violations.map((change) => change.path).sort(), ["dep-0", "note.txt"]);
		writeFileSync(join(base, "dep-0"), dep);

		// Staging refuses the unowned modification, then stages it once owned; the host tree is never written.
		const content = new RuntimeContentStore(join(root, "graph.db"));
		const input = { agentFsExecutable: "agentfs", snapshotPath: staging, baseDir: base, baseRevision: "recorded-base", attemptKey: "attempt", ownedPaths: ["owned.txt", "app/topics/index.ts"], readOnly: false };
		assert.throws(() => stageRuntimeAgentFs(input, content), /unowned changes: note\.txt/);
		const staged = stageRuntimeAgentFs({ ...input, ownedPaths: ["note.txt", "owned.txt", "app/topics/index.ts"] }, content);
		assert.deepEqual(staged.changes.map((change) => change.path).sort(), ["app/topics/index.ts", "note.txt", "owned.txt"]);
		assert.equal(readFileSync(join(base, "note.txt"), "utf8"), "before", "staging never writes the host tree");
		const ownedFile = staged.changes.find((change) => change.path === "owned.txt")!;
		assert.equal(readFileSync(content.path(ownedFile.after!), "utf8"), "accepted\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("synthetic delta records empty owned directories and whiteouts", () => {
	const root = mkdtempSync(join(tmpdir(), "agentfs-delta-empty-"));
	try {
		const base = join(root, "base"); mkdirSync(base);
		const delta = join(root, "delta.db");
		buildAgentFsDelta(delta, { dirs: ["app/topics"], whiteouts: ["removed.txt"] });
		const audit = auditAgentFsChanges(delta, base, [join(base, "app/topics")], { closedSnapshot: true });
		assert.deepEqual(audit.owned.map((change) => [change.path, change.kind]), [["app", "directory"], ["app/topics", "directory"]]);
		assert.deepEqual(audit.changes.filter((change) => change.kind === "delete").map((change) => change.path), ["removed.txt"]);
		assert.deepEqual(audit.errors, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
