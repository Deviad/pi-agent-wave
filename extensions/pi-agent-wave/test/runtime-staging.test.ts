import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stageRuntimeAgentFs } from "../lib/runtime-staging.ts";
import { RuntimeContentStore } from "../lib/runtime-content.ts";
import { buildAgentFsDelta } from "./support/agentfs-delta.ts";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

// The fixtures express the worker's overlay writes as a synthetic AgentFS schema-0.4 delta
// (test/support/agentfs-delta.ts). The retained staging/audit readers consume a closed delta database,
// not a live mount, so the retired `agentfs run` launch is not needed to prove their behavior; the
// delta records the same directory dentries, origin rows and chunks a real run recorded.

test("staging compares unchanged snapshot files without per-file CLI reads", () => {
	const root = mkdtempSync(join(tmpdir(), "runtime-stage-reads-"));
	try {
		const base = join(root, "base"); mkdirSync(base);
		const home = join(root, "home"); mkdirSync(home, { mode: 0o700 });
		// The worker read every dep unchanged (host bytes recorded as existing-file chunks) and created `owned`.
		const files: Record<string, { bytes: Buffer; base: "existing" } | string> = { owned: "work" };
		for (let i = 0; i < 12; i++) {
			const bytes = Buffer.alloc(9001, i);
			writeFileSync(join(base, `dep-${i}`), bytes);
			files[`dep-${i}`] = { bytes, base: "existing" };
		}
		const snapshotPath = join(root, "closed.db");
		buildAgentFsDelta(snapshotPath, { files });
		const cli = join(root, "counted-agentfs");
		writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" "$4" >> "${0}.calls"\nexec agentfs "$@"\n', { mode: 0o700 });
		const stage = () => stageRuntimeAgentFs({ agentFsExecutable: cli, snapshotPath, baseDir: base, baseRevision: "base", attemptKey: "attempt", ownedPaths: ["owned"], readOnly: false }, new RuntimeContentStore(join(home, "graph.db")));
		assert.deepEqual(stage().changes.map(change => change.path), ["owned"]);
		assert.deepEqual(readFileSync(`${cli}.calls`, "utf8").trim().split("\n"), ["/owned"]);
		const changed = readFileSync(join(base, "dep-2")); changed[9000] ^= 1; writeFileSync(join(base, "dep-2"), changed);
		assert.throws(stage, /unowned changes: dep-2/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

for (const readOnly of [false, true]) test(`closed AgentFS snapshot stages ${readOnly ? "read-only research without exports" : "owned code without host writes"}`, () => {
	const root = mkdtempSync(join(tmpdir(), "runtime-stage-"));
	try {
		const base = join(root, "base"); mkdirSync(base); const home = join(root, "home"); mkdirSync(home, { mode: 0o700 });
		writeFileSync(join(base, "note.txt"), "before");
		const snapshotPath = join(root, "closed.db");
		// The worker edited the existing note inside the overlay.
		buildAgentFsDelta(snapshotPath, { files: { "note.txt": { bytes: "after", base: "existing" } } });
		const content = new RuntimeContentStore(join(home, "graph.db"));
		const staged = stageRuntimeAgentFs({ agentFsExecutable: "agentfs", snapshotPath, baseDir: base, baseRevision: "recorded-base", attemptKey: "attempt-1", ownedPaths: readOnly ? [] : ["note.txt"], readOnly }, content);
		assert.equal(readFileSync(join(base, "note.txt"), "utf8"), "before");
		assert.equal(staged.files.length, readOnly ? 0 : 1);
		content.verify(staged.manifest);
		if (!readOnly) assert.equal(readFileSync(content.path(staged.files[0]), "utf8"), "after");
		// A later worker also created an unowned file.
		buildAgentFsDelta(snapshotPath, { files: { "note.txt": { bytes: "after", base: "existing" }, "unowned.txt": "unowned" } });
		if (!readOnly) assert.throws(() => stageRuntimeAgentFs({ agentFsExecutable: "agentfs", snapshotPath, baseDir: base, baseRevision: "recorded-base", attemptKey: "attempt-1", ownedPaths: ["note.txt"], readOnly }, content), /unowned/);
		writeFileSync(`${snapshotPath}-wal`, "uncheckpointed");
		assert.throws(() => stageRuntimeAgentFs({ agentFsExecutable: "agentfs", snapshotPath, baseDir: base, baseRevision: "recorded-base", attemptKey: "attempt-1", ownedPaths: ["note.txt"], readOnly }, content), /self-contained/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("stages an owned file the worker created inside new directories, and still refuses an unowned sibling", () => {
	const root = mkdtempSync(join(tmpdir(), "runtime-stage-dirs-"));
	try {
		const base = join(root, "base"); mkdirSync(base);
		const home = join(root, "home"); mkdirSync(home, { mode: 0o700 });
		const snapshotPath = join(root, "clean.db");
		buildAgentFsDelta(snapshotPath, { dirs: ["app", "app/topics"], files: { "app/topics/index.ts": "module\n" } });
		const content = new RuntimeContentStore(join(home, "graph.db"));
		const staged = stageRuntimeAgentFs({ agentFsExecutable: "agentfs", snapshotPath, baseDir: base, baseRevision: "recorded-base", attemptKey: "attempt-dirs", ownedPaths: ["app/topics/index.ts"], readOnly: false }, content);
		assert.equal(staged.files.length, 1, "only the owned file carries content");
		assert.deepEqual(staged.changes.map((change) => change.path), ["app/topics/index.ts"], "container directories are created implicitly, never staged as changes");
		assert.equal(readFileSync(content.path(staged.files[0]), "utf8"), "module\n");
		assert.equal(existsSync(join(base, "app")), false, "the host tree keeps none of the worker's writes");

		const straySnapshot = join(root, "stray.db");
		buildAgentFsDelta(straySnapshot, { dirs: ["app", "app/topics"], files: { "app/topics/index.ts": "module\n", "app/stray.txt": "stray\n" } });
		assert.throws(
			() => stageRuntimeAgentFs({ agentFsExecutable: "agentfs", snapshotPath: straySnapshot, baseDir: base, baseRevision: "recorded-base", attemptKey: "attempt-stray", ownedPaths: ["app/topics/index.ts"], readOnly: false }, content),
			/unowned changes: app\/stray\.txt/,
			"a container grants its other children no ownership",
		);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("an owned directory the worker created but left empty stages no change", () => {
	const root = mkdtempSync(join(tmpdir(), "runtime-stage-empty-"));
	try {
		const base = join(root, "base"); mkdirSync(base);
		const home = join(root, "home"); mkdirSync(home, { mode: 0o700 });
		// The worker creates the directory it owns and writes nothing into it. A directory is not content:
		// there is no file to stage, so the attempt must settle with nothing staged rather than an empty change.
		const snapshotPath = join(root, "empty.db");
		buildAgentFsDelta(snapshotPath, { dirs: ["app", "app/topics"] });
		const content = new RuntimeContentStore(join(home, "graph.db"));
		const staged = stageRuntimeAgentFs({ agentFsExecutable: "agentfs", snapshotPath, baseDir: base, baseRevision: "recorded-base", attemptKey: "attempt-empty", ownedPaths: ["app/topics"], readOnly: false }, content);
		assert.equal(staged.files.length, 0, "an empty owned directory stages no file");
		assert.deepEqual(staged.changes, [], "and records no change");
		assert.equal(existsSync(join(base, "app")), false, "the host tree is untouched either way");
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("staging scratch does not depend on an inherited TMPDIR, and no shipped module reaches for tmpdir()", () => {
	// The Python lifecycle pins its scratch to /tmp (delegate_core.py SCRATCH_ROOT, run directories now live under the
	// graph home) because a launcher-supplied TMPDIR can outlive nothing: the 2026-09-16 live run lost a settlement to
	// exactly that. Staging must not trust it either.
	const root = mkdtempSync(join(tmpdir(), "runtime-stage-tmpdir-"));
	const savedTmpdir = process.env.TMPDIR;
	try {
		const base = join(root, "base"); mkdirSync(base);
		const home = join(root, "home"); mkdirSync(home, { mode: 0o700 });
		writeFileSync(join(base, "note.txt"), "before");
		const snapshotPath = join(root, "closed.db");
		buildAgentFsDelta(snapshotPath, { files: { "note.txt": { bytes: "after", base: "existing" } } });
		const content = new RuntimeContentStore(join(home, "graph.db"));
		// A TMPDIR whose directory has already been reclaimed, as a per-call sandbox does between calls.
		const vanished = mkdtempSync(join(root, "vanished-")); rmSync(vanished, { recursive: true, force: true });
		process.env.TMPDIR = vanished;
		assert.equal(tmpdir(), vanished, "the test really runs with a dead TMPDIR");
		const staged = stageRuntimeAgentFs({ agentFsExecutable: "agentfs", snapshotPath, baseDir: base, baseRevision: "recorded-base", attemptKey: "attempt-1", ownedPaths: ["note.txt"], readOnly: false }, content);
		assert.equal(staged.changes.length, 1);
		assert.equal(readFileSync(content.path(staged.files[0]!), "utf8"), "after");
		assert.equal(readFileSync(join(base, "note.txt"), "utf8"), "before", "staging never writes the host tree");
		// Scoped to this process: the sweep used to match every "pi-wave-staging-" entry in /tmp, so a staging call
		// running concurrently in another test file failed this assertion for a directory it did not create.
		assert.deepEqual(readdirSync("/tmp").filter((entry) => entry.startsWith(`pi-wave-staging-${process.pid}-`)), [], "no scratch directory from this run survives");
	} finally {
		if (savedTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmpdir;
		rmSync(root, { recursive: true, force: true });
	}
	// The grep gate: shipped code under lib/ and scripts/ has no remaining tmpdir() call.
	const shipped = ["lib", "scripts"].flatMap((dir) => readdirSync(join(PACKAGE, dir)).filter((name) => /\.(ts|mjs)$/.test(name)).map((name) => join(dir, name)));
	// Comments may name os.tmpdir() to explain why it is avoided; only code lines count.
	const codeLines = (text: string) => text.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
	const offenders = shipped.filter((file) => codeLines(readFileSync(join(PACKAGE, file), "utf8")).some((line) => /\btmpdir\(\)/.test(line)));
	assert.deepEqual(offenders, [], "shipped modules must allocate temporaries under the pinned root, never os.tmpdir()");
});
