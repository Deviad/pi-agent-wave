import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../sqlite.ts";
import { RuntimeContentStore } from "../lib/runtime-content.ts";
import { RuntimeIntegration } from "../lib/runtime-integration.ts";
import { GraphStore } from "../store.ts";
import { stageVmDelta, validateVmAppliedBase } from '../lib/runtime-staging.ts';

function base(workspace: string): string { return execFileSync("git", ["-C", workspace, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(); }

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "runtime-integration-")); roots.push(root);
	const workspace = join(root, "repo"); mkdirSync(workspace);
	execFileSync("git", ["init", "-q", workspace]);
	writeFileSync(join(workspace, "a.txt"), "before-a"); writeFileSync(join(workspace, "b.txt"), "before-b");
	execFileSync("git", ["-C", workspace, "add", "."]);
	execFileSync("git", ["-C", workspace, "-c", "user.name=Runtime Test", "-c", "user.email=runtime@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "base"]);
	const home = join(root, "private"); mkdirSync(home, { mode: 0o700 });
	const dbPath = join(home, "graph.db");
	const content = new RuntimeContentStore(dbPath);
	const journal = new RuntimeIntegration(dbPath);
	return { root, workspace, dbPath, content, journal };
}

test('edited rename binds both paths, projects absence, publishes and rolls back', () => {
	const { root, workspace, dbPath, content, journal } = fixture();
	const store = new GraphStore({ dbPath });
	const seed = new Database(dbPath);
	try {
		const target = join(root, 'target');
		execFileSync('git', ['clone', '-q', workspace, target]);
		const revision = base(workspace);
		const ownedPaths = ['a.txt', 'new.ts'];
		const renames = [{ from: 'a.txt', to: 'new.ts' }];
		const input = { baseDir: workspace, baseRevision: revision, ownedPaths, attemptKey: 'move' };
		const delta = { ...input, edits: { 'new.ts': 'const n: number = 1;' }, renames };
		assert.throws(() => stageVmDelta(input, delta, content), /binding/);
		const staged = stageVmDelta({ ...input, vmRenames: renames }, delta, content);
		const prepared = journal.prepare({ workspace, baseRevision: revision, candidateId: 'move', vmRepository: true, ownedPaths, changes: staged.changes });
		journal.apply(prepared.id);
		const run = store.initRun('rename', 'build', 'move', { input: { kind: 'model', model: 'openai-codex/gpt-5.6-sol', reason: 'test' }, routes: [{ role: 'thinker', tier: 'exact', chain: ['openai-codex/gpt-5.6-sol'], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null }] }, undefined, 'runtime-v1');
		const stamp = new Date().toISOString();
		seed.query('INSERT INTO runtime_attempts(attempt_key,run_id,operation_id,identity_json,outcome_json,candidate_json,candidate_id,started_at,finished_at) VALUES (?,?,?,?,?,?,?,?,?)')
			.run('move', run.runId, store.operations(run.runId)[0]!.id, '{}', JSON.stringify({ kind: 'exited', exitCode: 0 }), JSON.stringify({kind:'coding', baseRevision:revision}), 'move', stamp, stamp);
		seed.query('INSERT INTO runtime_decisions(attempt_key,candidate_id,decision,reason,integration_id,decided_at) VALUES (?,?,?,?,?,?)')
			.run('move', 'move', 'accepted', 'fixture', prepared.id, stamp);
		const applied = journal.acceptedVmFiles(run.runId, workspace);
		validateVmAppliedBase(applied);
		const snapshot = () => JSON.parse(execFileSync('python3', ['-ISB', join(import.meta.dirname, '../scripts/vm_snapshot.py'), revision, '--owned'],
			{ cwd: workspace, input: JSON.stringify({owned: [], applied}), encoding: 'utf8', stdio: 'pipe' }));
		assert.deepEqual(snapshot(), {'b.txt':'before-b', ...delta.edits});
		writeFileSync(join(workspace, 'a.txt'), 'unexpected');
		assert.throws(snapshot, /conflict/);
		const publication = journal.publishAccepted(run.runId, workspace, target, revision, 1);
		assert.equal(existsSync(join(target, 'a.txt')), false);
		assert.equal(readFileSync(join(target, 'new.ts'), 'utf8'), delta.edits['new.ts']);
		journal.undo(publication.id);
		assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'before-a');
		assert.equal(existsSync(join(target, 'new.ts')), false);
	} finally { seed.close(); journal.close(); store.close(); }
});

test("VM apply rechecks all owned paths and preserves unrelated staged and local edits", () => {
	for (const conflict of [true, false]) {
		const { workspace, content, journal } = fixture();
		const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" });
		try {
			writeFileSync(join(workspace, "b.txt"), "staged"); git("add", "b.txt");
			writeFileSync(join(workspace, "b.txt"), "local");
			const state = () => [git("ls-files", "--stage"), git("stash", "list"), readFileSync(join(workspace, "b.txt"), "utf8")];
			const before = state();
			const prepared = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "vm", vmRepository: true,
				ownedPaths: ["a.txt", "ui"], changes: [{ path: "a.txt", after: content.retain(Buffer.from("after")), mode: 0o644 }] });
			if (conflict) {
				mkdirSync(join(workspace, "ui")); writeFileSync(join(workspace, "ui/local"), "later");
				assert.throws(() => journal.advance(prepared.id, "apply"), /conflict/);
			} else journal.advance(prepared.id, "apply");
			assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), conflict ? "before-a" : "after");
			assert.deepEqual(state(), before);
		} finally { journal.close(); }
	}
});

test("prepare retains preimages without writes and reserves the workspace across reopen", () => {
	const { workspace, content, journal, dbPath } = fixture();
	const changes = [{ path: "a.txt", after: content.retain(Buffer.from("after-a")), mode: 0o644 }];
	const prepared = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "candidate-a", ownedPaths: ["a.txt"], changes });
	assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "before-a");
	journal.close();
	const reopened = new RuntimeIntegration(dbPath);
	try {
		assert.equal(reopened.get(prepared.id).state, "prepared");
		assert.throws(() => reopened.prepare({ workspace, baseRevision: base(workspace), candidateId: "candidate-a", ownedPaths: ["a.txt"], changes: [{ ...changes[0], after: content.retain(Buffer.from("different")) }] }), /conflicting candidate integration/);
		assert.throws(() => reopened.prepare({ workspace, baseRevision: base(workspace), candidateId: "candidate-b", ownedPaths: ["a.txt"], changes }), /active integration/);
		assert.equal(reopened.apply(prepared.id).state, "applied");
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "after-a");
		assert.equal(reopened.apply(prepared.id).state, "applied");
	} finally { reopened.close(); }
});

test("changed base or any conflicting path prevents the first workspace write", () => {
	const { workspace, content, journal } = fixture();
	try {
		const prepared = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "candidate", ownedPaths: ["a.txt", "b.txt"], changes: [
			{ path: "a.txt", after: content.retain(Buffer.from("after-a")), mode: 0o644 },
			{ path: "b.txt", after: content.retain(Buffer.from("after-b")), mode: 0o644 },
		] });
		writeFileSync(join(workspace, "b.txt"), "user edit");
		assert.throws(() => journal.apply(prepared.id), /conflict/);
		assert.equal(journal.get(prepared.id).state, "needs_reconciliation");
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "before-a");
		writeFileSync(join(workspace, "b.txt"), "before-b");
		execFileSync("git", ["-C", workspace, "-c", "user.name=Runtime Test", "-c", "user.email=runtime@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "changed base"]);
		assert.throws(() => journal.apply(prepared.id), /base revision/);
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "before-a");
	} finally { journal.close(); }
});

test("recovery recognizes an applied file with a lost acknowledgement and can roll back a partial integration", () => {
	const { workspace, content, journal, dbPath } = fixture();
	const prepared = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "candidate", ownedPaths: ["a.txt", "b.txt"], changes: [
		{ path: "a.txt", after: content.retain(Buffer.from("after-a")), mode: 0o644 },
		{ path: "b.txt", after: null, mode: 0o644 },
	] });
	assert.equal(journal.advance(prepared.id, "apply").state, "applying");
	assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "after-a");
	journal.close();
	const reopened = new RuntimeIntegration(dbPath);
	try {
		assert.equal(reopened.rollback(prepared.id).state, "rolled_back");
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "before-a");
		assert.equal(readFileSync(join(workspace, "b.txt"), "utf8"), "before-b");
		assert.throws(() => reopened.apply(prepared.id), /rolled_back/);
	} finally { reopened.close(); }
});

test("result digest reconciles a filesystem change made before its journal acknowledgement", () => {
	const { workspace, content, journal } = fixture();
	try {
		const prepared = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "candidate", ownedPaths: ["a.txt", "new.txt"], changes: [
			{ path: "a.txt", after: content.retain(Buffer.from("after-a")), mode: 0o644 },
			{ path: "new.txt", after: content.retain(Buffer.from("new")), mode: 0o644 },
		] });
		writeFileSync(join(workspace, "a.txt"), "after-a");
		assert.equal(journal.apply(prepared.id).state, "applied");
		assert.equal(readFileSync(join(workspace, "new.txt"), "utf8"), "new");
	} finally { journal.close(); }
});

test("ownership, symlink and internal Git paths fail during preparation", () => {
	const { workspace, root, content, journal } = fixture();
	try {
		writeFileSync(join(root, "outside"), "outside"); symlinkSync(join(root, "outside"), join(workspace, "link"));
		for (const path of ["../outside", ".git/config", "link", "b.txt"]) {
			assert.throws(() => journal.prepare({ workspace, baseRevision: base(workspace), candidateId: path, ownedPaths: ["a.txt", "link", ".git"], changes: [{ path, after: content.retain(Buffer.from("replacement")), mode: 0o644 }] }));
		}
		assert.equal(readFileSync(join(root, "outside"), "utf8"), "outside");
	} finally { journal.close(); }
});

function tree(workspace: string): string {
	return execFileSync("find", [".", "-path", "./.git", "-prune", "-o", "-print"], { cwd: workspace, encoding: "utf8" }).split("\n").filter(Boolean).sort().join("\n");
}

test("a candidate file in a new directory integrates with Git checks, and rollback removes the directories it created", () => {
	const { workspace, content, journal } = fixture();
	try {
		mkdirSync(join(workspace, "keep"));
		const before = tree(workspace);
		const changes = [
			{ path: "a/b/new.txt", after: content.retain(Buffer.from("new")), mode: 0o644 },
			{ path: "a.txt", after: content.retain(Buffer.from("after-a")), mode: 0o644 },
		];
		const applied = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "new-dir", ownedPaths: ["a", "a.txt"], changes });
		assert.equal(existsSync(join(workspace, "a")), false, "prepare writes nothing");
		assert.equal(journal.apply(applied.id).state, "applied");
		assert.equal(readFileSync(join(workspace, "a/b/new.txt"), "utf8"), "new");
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "after-a");

		execFileSync("git", ["-C", workspace, "checkout", "-q", "--", "a.txt"]);
		rmSync(join(workspace, "a"), { recursive: true });
		const partial = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "new-dir-rollback", ownedPaths: ["a", "a.txt"], changes });
		assert.equal(journal.advance(partial.id, "apply").state, "applying");
		assert.equal(readFileSync(join(workspace, "a/b/new.txt"), "utf8"), "new");
		assert.equal(journal.rollback(partial.id).state, "rolled_back");
		assert.equal(tree(workspace), before, "the file and both created directories are gone; keep/ is untouched");
	} finally { journal.close(); }
});

test("rollback keeps parent directories the operator created before preparation", () => {
	const { workspace, content, journal } = fixture();
	try {
		mkdirSync(join(workspace, "a/b"), { recursive: true });
		const prepared = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "pre-created", ownedPaths: ["a", "a.txt"], changes: [
			{ path: "a/b/new.txt", after: content.retain(Buffer.from("new")), mode: 0o644 },
			{ path: "a.txt", after: content.retain(Buffer.from("after-a")), mode: 0o644 },
		] });
		assert.equal(journal.advance(prepared.id, "apply").state, "applying");
		assert.equal(journal.rollback(prepared.id).state, "rolled_back");
		assert.equal(existsSync(join(workspace, "a/b/new.txt")), false);
		assert.equal(existsSync(join(workspace, "a/b")), true, "directories that existed at preparation are never removed");
	} finally { journal.close(); }
});

test("rollback keeps a created directory that gained other content", () => {
	const { workspace, content, journal } = fixture();
	try {
		const prepared = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "gained", ownedPaths: ["a", "a.txt"], changes: [
			{ path: "a/b/new.txt", after: content.retain(Buffer.from("new")), mode: 0o644 },
			{ path: "a.txt", after: content.retain(Buffer.from("after-a")), mode: 0o644 },
		] });
		assert.equal(journal.advance(prepared.id, "apply").state, "applying");
		writeFileSync(join(workspace, "a/operator.txt"), "mine");
		assert.equal(journal.rollback(prepared.id).state, "rolled_back");
		assert.equal(existsSync(join(workspace, "a/b")), false);
		assert.equal(readFileSync(join(workspace, "a/operator.txt"), "utf8"), "mine");
	} finally { journal.close(); }
});

test("a symlinked or nested-repository parent is refused with a message naming the entry", () => {
	const { workspace, root, content, journal } = fixture();
	try {
		mkdirSync(join(root, "elsewhere")); symlinkSync(join(root, "elsewhere"), join(workspace, "linked"));
		mkdirSync(join(workspace, "vendor/lib"), { recursive: true }); execFileSync("git", ["init", "-q", join(workspace, "vendor/lib")]);
		const after = content.retain(Buffer.from("x"));
		assert.throws(() => journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "linked", ownedPaths: ["linked"], changes: [{ path: "linked/new/x.txt", after, mode: 0o644 }] }), /integration parent linked of linked\/new\/x\.txt is missing or not a real directory/);
		assert.throws(() => journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "nested", ownedPaths: ["vendor"], changes: [{ path: "vendor/lib/new/x.txt", after, mode: 0o644 }] }), /integration parent vendor\/lib of vendor\/lib\/new\/x\.txt is a submodule or nested repository/);
		assert.equal(existsSync(join(root, "elsewhere/new")), false);
		assert.equal(existsSync(join(workspace, "vendor/lib/new")), false);
	} finally { journal.close(); }
});

test("preparation refuses dirty, untracked and ignored preimages despite unchanged HEAD", () => {
	const { workspace, content, journal } = fixture();
	try {
		writeFileSync(join(workspace, "a.txt"), "user's uncommitted edit");
		writeFileSync(join(workspace, "untracked.txt"), "user's untracked file");
		writeFileSync(join(workspace, ".git", "info", "exclude"), "ignored.txt\n");
		writeFileSync(join(workspace, "ignored.txt"), "user's ignored file");
		for (const path of ["a.txt", "untracked.txt", "ignored.txt"]) {
			assert.throws(() => journal.prepare({ workspace, baseRevision: base(workspace), candidateId: path, ownedPaths: [path], changes: [{ path, after: content.retain(Buffer.from("replacement")), mode: 0o644 }] }), /dirty|untracked/);
		}
		assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "user's uncommitted edit");
	} finally { journal.close(); }
});

for (const checkpoint of ["writeFileSync", "renameSync"] as const) for (const direction of ["apply", "rollback"] as const) {
	test(`SIGKILL after ${direction} ${checkpoint} preserves recovery direction and candidate bytes`, () => {
		const { workspace, content, journal, dbPath } = fixture();
		const prepared = journal.prepare({ workspace, baseRevision: base(workspace), candidateId: "crash", ownedPaths: ["a.txt", "b.txt"], changes: [
			{ path: "a.txt", after: content.retain(Buffer.from("after-a")), mode: 0o644 },
			{ path: "b.txt", after: content.retain(Buffer.from("after-b")), mode: 0o644 },
		] });
		if (direction === "rollback") journal.advance(prepared.id, "apply");
		journal.close();
		const script = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
import { RuntimeIntegration } from ${JSON.stringify(new URL("../lib/runtime-integration.ts", import.meta.url).href)};
const original = fs[${JSON.stringify(checkpoint)}];
fs[${JSON.stringify(checkpoint)}] = (...args) => { original(...args); process.kill(process.pid, 'SIGKILL'); };
syncBuiltinESMExports();
new RuntimeIntegration(process.argv[1]).advance(process.argv[2], process.argv[3]);`;
		const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, dbPath, prepared.id, direction], { encoding: "utf8", timeout: 10_000 });
		assert.equal(child.signal, "SIGKILL", child.stderr);
		const reopened = new RuntimeIntegration(dbPath);
		try {
			assert.equal(reopened.get(prepared.id).direction, direction);
			if (direction === "rollback") {
				assert.throws(() => reopened.apply(prepared.id), /rolling back/);
				assert.equal(reopened.rollback(prepared.id).state, "rolled_back");
				assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "before-a");
			} else {
				assert.equal(reopened.apply(prepared.id).state, "applied");
				assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "after-a");
				assert.equal(readFileSync(join(workspace, "b.txt"), "utf8"), "after-b");
			}
		} finally { reopened.close(); }
	});
}

test("a home second write integrates over the accepted first write, but an unrelated pre-existing file is refused", () => {
	const root = mkdtempSync(join(tmpdir(), "runtime-second-write-")); roots.push(root);
	const workspace = join(root, "home"); mkdirSync(workspace);
	const dbPath = join(root, "graph.db");
	const content = new RuntimeContentStore(dbPath);
	const journal = new RuntimeIntegration(dbPath);
	try {
		const first = journal.prepare({ workspace, baseRevision: "vm-create-only", gitChecks: false, candidateId: "first", ownedPaths: ["out"], changes: [{ path: "out/screen.py", after: content.retain(Buffer.from("first\n")), mode: 0o644 }] });
		journal.apply(first.id);
		assert.equal(readFileSync(join(workspace, "out/screen.py"), "utf8"), "first\n");
		// The fix iteration rewrites the same owned file; the destination is the accepted first write, so it integrates.
		const second = journal.prepare({ workspace, baseRevision: "vm-create-only", gitChecks: false, candidateId: "second", ownedPaths: ["out"], changes: [{ path: "out/screen.py", after: content.retain(Buffer.from("second\n")), mode: 0o644 }] });
		journal.apply(second.id);
		assert.equal(readFileSync(join(workspace, "out/screen.py"), "utf8"), "second\n");
		// A third rewrite projects only the latest applied postimage per path, not one entry per integration.
		const third = journal.prepare({ workspace, baseRevision: "vm-create-only", gitChecks: false, candidateId: "third", ownedPaths: ["out"], changes: [{ path: "out/screen.py", after: content.retain(Buffer.from("third\n")), mode: 0o644 }] });
		journal.apply(third.id);
		assert.equal(readFileSync(join(workspace, "out/screen.py"), "utf8"), "third\n");
		// An unrelated pre-existing file in the owned directory is still refused; the safety property does not regress.
		writeFileSync(join(workspace, "out/other.py"), "unrelated\n");
		assert.throws(() => journal.prepare({ workspace, baseRevision: "vm-create-only", gitChecks: false, candidateId: "unrelated", ownedPaths: ["out"], changes: [{ path: "out/other.py", after: content.retain(Buffer.from("changed\n")), mode: 0o644 }] }), /VM destination exists/);
		assert.equal(readFileSync(join(workspace, "out/other.py"), "utf8"), "unrelated\n");
	} finally { journal.close(); }
});

test("acceptedVmFiles keeps the latest applied postimage per path when an earlier write's manifest digest sorts later", () => {
	// The projection dedups per path in apply order, but its query used to order by the manifest content
	// digest (i.id). When an earlier write's digest sorts after a later fix iteration's, the stale write
	// shadowed the fix and a read-only successor reviewed old content (handoff-vm-projection-stale-order.md).
	const root = mkdtempSync(join(tmpdir(), "runtime-projection-order-")); roots.push(root);
	const workspace = join(root, "home"); mkdirSync(workspace);
	const dbPath = join(root, "graph.db");
	const store = new GraphStore({ dbPath });
	const content = new RuntimeContentStore(dbPath);
	const journal = new RuntimeIntegration(dbPath);
	const seed = new Database(dbPath);
	try {
		const run = store.initRun("projection-order", "build", "Implement", { input: { kind: "model", model: "openai-codex/gpt-5.6-sol", reason: "test" }, routes: [{ role: "thinker", tier: "exact", chain: ["openai-codex/gpt-5.6-sol"], thinking: "high", session: true, capabilityFloor: "planning", selectionSource: "model", promoted: false, promotionReason: null }] }, undefined, "runtime-v1");
		const firstOperation = store.operations(run.runId)[0]!;
		// A second operation gives the second accepted attempt its own identity (operation_id is unique).
		const secondOperationId = "op_projection_second";
		seed.query("INSERT INTO operations(id,run_id,node,slice_id,status,read_only,owned_paths_json,round,fix_iteration,command_json,task,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
			.run(secondOperationId, run.runId, "implement", null, "pending", 0, "[]", 1, 1, null, "second write", new Date().toISOString());
		const path = "src/greeting.py";
		const firstAfter = content.retain(Buffer.from("def greet():\n    return 'hi'\n"));
		const secondAfter = content.retain(Buffer.from("def greet():\n    return 'hi'\n\ndef farewell():\n    return 'bye'\n"));
		const first = journal.prepare({ workspace, baseRevision: "vm-create-only", gitChecks: false, candidateId: "candidate-first", ownedPaths: ["src"], changes: [{ path, after: firstAfter, mode: 0o644 }] });
		journal.apply(first.id);
		// Force the second write's manifest digest to sort BEFORE the first's so digest order inverts apply
		// order. The journal reserves the workspace per prepare; a non-matching try is rolled back (the file is
		// still at its before image, so rollback leaves disk untouched) and the next nonce is tried.
		let secondId = ""; let secondCandidateId = "";
		for (let nonce = 0; ; nonce++) {
			const candidateId = `candidate-second-${nonce}`;
			const prepared = journal.prepare({ workspace, baseRevision: "vm-create-only", gitChecks: false, candidateId, ownedPaths: ["src"], changes: [{ path, after: secondAfter, mode: 0o644 }] });
			if (prepared.id < first.id) { secondId = prepared.id; secondCandidateId = candidateId; journal.apply(prepared.id); break; }
			journal.rollback(prepared.id);
		}
		// Seed the accepted attempts and decisions the projection reads, through real SQLite triggers/FKs.
		const stamp = new Date().toISOString();
		const insertAttempt = seed.query("INSERT INTO runtime_attempts(attempt_key,run_id,operation_id,identity_json,outcome_json,candidate_json,candidate_id,started_at,finished_at) VALUES (?,?,?,?,?,?,?,?,?)");
		const insertDecision = seed.query("INSERT INTO runtime_decisions(attempt_key,candidate_id,decision,reason,integration_id,decided_at) VALUES (?,?,?,?,?,?)");
		const accept = (operationId: string, attemptKey: string, candidateId: string, integrationId: string) => {
			insertAttempt.run(attemptKey, run.runId, operationId, JSON.stringify({ attemptKey }), JSON.stringify({ kind: "exited", exitCode: 0 }), JSON.stringify({ kind: "coding", answer: null, artifacts: [], baseRevision: "vm-create-only" }), candidateId, stamp, stamp);
			insertDecision.run(attemptKey, candidateId, "accepted", "test", integrationId, stamp);
		};
		accept(firstOperation.id, "attempt-first", "candidate-first", first.id);
		accept(secondOperationId, "attempt-second", secondCandidateId, secondId);
		const files = journal.acceptedVmFiles(run.runId, workspace);
		const greeting = files.find((file) => file.path === path);
		assert.ok(greeting, "the rewritten path is projected");
		assert.ok(greeting.text.includes("farewell"), `the latest applied postimage wins over an earlier write whose digest sorts later: ${greeting.text}`);
	} finally { seed.close(); journal.close(); store.close(); }
});
