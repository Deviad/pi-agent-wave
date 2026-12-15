import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_IGNORED_PATHS, agentFsAuditErrorMessage, auditAgentFsChanges } from "../lib/agentfs-sandbox.ts";
import { buildAgentFsDelta, type AgentFsDeltaSpec } from "./support/agentfs-delta.ts";
import { packageRoot } from "./support/repoRoot.ts";
import { workerEnvironment } from "../scripts/acpx-worker.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(name: string): { root: string; base: string; home: string; privateDir: string } {
	const root = mkdtempSync(join(tmpdir(), `agentfs-${name}-`));
	roots.push(root);
	const base = join(root, "base");
	const home = join(root, "home");
	const privateDir = join(root, "private");
	for (const path of [base, home, privateDir]) mkdirSync(path, { mode: 0o700 });
	writeFileSync(join(base, "owned.txt"), "original\n");
	return { root, base, home, privateDir };
}

// Phase 2b: the retired `agentfs run` launch fixture is replaced by the synthetic schema-0.4 delta
// builder (test/support/agentfs-delta.ts). Each former shell body is expressed as the dirs/files the
// worker's overlay would have recorded; the audit under test reads the delta exactly as before.
function delta(f: ReturnType<typeof fixture>, name: string, spec: AgentFsDeltaSpec): string {
	const dbPath = join(f.privateDir, `${name}.db`);
	buildAgentFsDelta(dbPath, spec);
	return dbPath;
}

describe("AgentFS operation-attempt sandbox", () => {
	// The launch-time proof retired with `agentfs run` (report §3.1, §7.3): that a real `git status`
	// with GIT_OPTIONAL_LOCKS=1 refreshes .git/index while the worker environment avoids the write is
	// git's behavior under the retired sandbox, no longer witnessed here. What remains is the
	// package-side contract: the worker environment disables optional index locks, an unignored
	// .git/index overlay change is a violation, and DEFAULT_IGNORED_PATHS discards it.
	test("worker environment disables optional Git index locks and index overlay changes are refused unless ignored", () => {
		const f = fixture("git-index-refresh");
		for (const args of [["init", "--quiet"], ["add", "owned.txt"]]) {
			const result = spawnSync("git", args, { cwd: f.base, encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
		}
		const originalIndex = readFileSync(join(f.base, ".git", "index"));
		const owned = [join(f.base, "owned.txt")];
		const environment = workerEnvironment({ agent: "pi", acpxHome: f.home });
		assert.equal(environment.GIT_OPTIONAL_LOCKS, "0");

		// Control: the overlay records a refreshed .git/index beside the owned write.
		const controlDb = delta(f, "git-index-control", { files: { ".git/index": { bytes: "refreshed\n", base: "existing" }, "owned.txt": { bytes: "accepted\n", base: "existing" } } });
		const control = auditAgentFsChanges(controlDb, f.base, owned);
		assert.ok(control.violations.some((change) => change.path === ".git/index"));
		const ignoredControl = auditAgentFsChanges(controlDb, f.base, owned, { ignoredPaths: DEFAULT_IGNORED_PATHS.map((path) => resolve(f.base, path)) });
		assert.deepEqual(ignoredControl.violations, []);
		assert.ok(ignoredControl.ignored.some((change) => change.path === ".git/index"));

		// Worker: the overlay records only the owned write.
		const db = delta(f, "git-index-worker", { files: { "owned.txt": { bytes: "accepted\n", base: "existing" } } });
		const audit = auditAgentFsChanges(db, f.base, owned);
		assert.deepEqual(audit.violations, []);
		assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");
		assert.deepEqual(readFileSync(join(f.base, ".git", "index")), originalIndex);

		const tamperedDb = delta(f, "git-index-tampered", { files: { ".git/index": { bytes: "tampered\n", base: "existing" } } });
		const tampered = auditAgentFsChanges(tamperedDb, f.base, owned);
		assert.ok(tampered.violations.some((change) => change.path === ".git/index"));
		assert.deepEqual(readFileSync(join(f.base, ".git", "index")), originalIndex);
	});
	// The copy-on-write confinement proof retired with the `agentfs run` launch path (report §3.2,
	// §7.3): nothing runs in a sandbox here, so the host-unchanged line below witnesses only that the
	// audit never writes the host tree. The owned/unowned classification is the retained proof.
	test("classifies owned overlay writes and rejects unowned overlay paths", () => {
		const f = fixture("audit");
		const db = delta(f, "attempt-audit", { files: { "owned.txt": { bytes: "changed\n", base: "existing" }, "unowned.txt": "escape\n" } });
		assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");
		const audit = auditAgentFsChanges(db, f.base, [join(f.base, "owned.txt")]);
		assert.deepEqual(audit.owned.map((change) => change.path), ["owned.txt"]);
		assert.ok(audit.violations.some((change) => change.path === "unowned.txt"));
	});

	test("treats a directory created for an owned file as a container but still refuses its other children", () => {
		const f = fixture("container");
		const db = delta(f, "attempt-container", { dirs: ["app", "app/topics", "stray-dir"], files: { "app/topics/index.ts": "module\n", "app/stray.txt": "stray\n" } });
		const audit = auditAgentFsChanges(db, f.base, [join(f.base, "app/topics/index.ts")]);
		assert.deepEqual(audit.owned.filter((change) => change.kind === "directory").map((change) => change.path).sort(), ["app", "app/topics"]);
		assert.deepEqual(audit.owned.filter((change) => change.kind === "file").map((change) => change.path), ["app/topics/index.ts"]);
		assert.deepEqual(audit.violations.map((change) => change.path).sort(), ["app/stray.txt", "stray-dir"]);
	});

	// Retired with the `agentfs run` launch path (Phase 2b; report §3.4, §7.3): "prevents writes
	// through credential symlinks to real provider homes" proved the launch sandbox's own refusal of
	// a write through a symlink into the real provider home. No synthetic delta can witness a refused
	// write, and a fabricated equivalent would pretend to prove confinement. VM credential isolation
	// is proven by the VM gate's no-host-mount invariant instead.
	test("unchanged large files do not become ownership violations", () => {
		const f = fixture("large-unchanged");
		const largePath = join(f.base, "large.txt");
		const content = Buffer.alloc(5 * 1024 * 1024, "a");
		writeFileSync(largePath, content);
		const ownedPaths = [join(f.base, "owned.txt")];
		const db = delta(f, "large-unchanged", { files: { "large.txt": { bytes: content, base: "existing" }, "owned.txt": { bytes: "accepted\n", base: "existing" } } });
		const audit = auditAgentFsChanges(db, f.base, ownedPaths);
		assert.deepEqual(audit.violations, []);
		assert.deepEqual(audit.owned.map((change) => change.path), ["owned.txt"]);
		// The dead export's application is retired; the audit must leave the host tree untouched.
		assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");
		assert.deepEqual(readFileSync(largePath), content);

		const changedDb = delta(f, "large-changed", { files: { "large.txt": { bytes: "changed\n", base: "existing" }, "owned.txt": { bytes: "rejected\n", base: "existing" } } });
		const changedAudit = auditAgentFsChanges(changedDb, f.base, ownedPaths);
		assert.ok(changedAudit.violations.some((change) => change.path === "large.txt"));
		assert.deepEqual(readFileSync(largePath), content);
		assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");
	});
	test("a failed agentfs cat during audit is an audit error, not a modified file", () => {
		const f = fixture("audit-cat-failure");
		writeFileSync(join(f.base, "untouched.txt"), "same\n");
		const owned = [join(f.base, "owned.txt")];
		const db = delta(f, "audit-cat-failure", { files: { "untouched.txt": { bytes: "same\n", base: "existing" }, "owned.txt": "accepted\n" } });
		const broken = join(f.privateDir, "broken-agentfs.sh");
		writeFileSync(broken, "#!/bin/sh\necho 'simulated agentfs outage' >&2\nexit 7\n", { mode: 0o700 });
		const audit = auditAgentFsChanges(db, f.base, owned, { agentFsExecutable: broken });
		assert.deepEqual(audit.violations, [], "an unreadable overlay file must not be promoted to an unowned change");
		assert.ok(audit.errors.some((error) => error.path === "untouched.txt" && error.kind === "audit_error" && /exited 7/.test(error.detail)), JSON.stringify(audit.errors));
		// The dead export's refusal and the harness receipt are re-expressed directly on the audit.
		assert.match(agentFsAuditErrorMessage(audit.errors), /AgentFS audit error/);
		assert.doesNotMatch(agentFsAuditErrorMessage(audit.errors), /unowned changes/);
		assert.equal(audit.errors[0]!.kind, "audit_error");
		assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");

		// A genuine difference still surfaces as a violation with the working binary.
		const genuine = auditAgentFsChanges(db, f.base, []);
		assert.deepEqual(genuine.errors, []);
		assert.ok(genuine.violations.some((change) => change.path === "owned.txt"));
	});

	test("host read failures produce an audit error and preserve owned files", () => {
		const f = fixture("host-read-error");
		const untouched = join(f.base, "untouched.txt");
		writeFileSync(untouched, "same\n");
		const db = delta(f, "host-read-error", { files: { "untouched.txt": { bytes: "same\n", base: "existing" }, "owned.txt": "accepted\n" } });
		chmodSync(untouched, 0);
		try {
			assert.throws(() => readFileSync(untouched), /EACCES|EPERM/, "requires real denied host reads");
			const audit = auditAgentFsChanges(db, f.base, [join(f.base, "owned.txt")]);
			assert.deepEqual(audit.violations, []);
			assert.ok(audit.errors.some((error) => error.path === "untouched.txt" && error.kind === "audit_error"));
			assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");
		} finally {
			chmodSync(untouched, 0o600);
		}
	});

	test("audit uses the configured agentfs executable when PATH lacks agentfs", () => {
		const f = fixture("configured-executable");
		const realAgentFs = spawnSync("sh", ["-c", "command -v agentfs"], { encoding: "utf8" }).stdout.trim();
		assert.ok(realAgentFs, "agentfs must be installed for this suite");
		writeFileSync(join(f.base, "untouched.txt"), "same\n");
		const owned = [join(f.base, "owned.txt")];
		const db = delta(f, "configured-executable", { files: { "untouched.txt": { bytes: "same\n", base: "existing" }, "owned.txt": "accepted\n" } });
		const originalPath = process.env.PATH;
		process.env.PATH = "/usr/bin:/bin";
		try {
			assert.equal(spawnSync("agentfs", ["--version"], { encoding: "utf8" }).error?.code, "ENOENT", "PATH must genuinely lack agentfs for this proof");
			const audit = auditAgentFsChanges(db, f.base, owned, { agentFsExecutable: realAgentFs });
			assert.deepEqual(audit.violations, []);
			assert.deepEqual(audit.errors, []);
			assert.deepEqual(audit.owned.map((change) => change.path), ["owned.txt"]);
		} finally {
			process.env.PATH = originalPath;
		}
		assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");
	});

	test("owned paths resolve through a symlinked base and escapes are per-path errors", () => {
		const f = fixture("realpath-owned");
		const linkRoot = join(f.root, "link");
		symlinkSync(f.base, linkRoot);
		const db = delta(f, "realpath-owned", { files: { "owned.txt": { bytes: "accepted\n", base: "existing" } } });
		// Base given through the symlink, owned path given through the real directory (and vice versa).
		for (const [base, ownedPath] of [[linkRoot, join(realpathSync(f.base), "owned.txt")], [realpathSync(f.base), join(linkRoot, "owned.txt")]] as const) {
			const audit = auditAgentFsChanges(db, base, [ownedPath]);
			assert.deepEqual(audit.errors, [], JSON.stringify(audit.errors));
			assert.deepEqual(audit.owned.map((change) => change.path), ["owned.txt"]);
			assert.deepEqual(audit.violations, []);
		}
		// An owned path that does not exist yet still resolves through its existing prefix.
		const pending = auditAgentFsChanges(db, linkRoot, [join(linkRoot, "not-yet", "created.txt"), join(f.base, "owned.txt")]);
		assert.deepEqual(pending.errors, []);
		assert.deepEqual(pending.owned.map((change) => change.path), ["owned.txt"]);

		const escaped = auditAgentFsChanges(db, f.base, [join(f.base, "..", "outside.txt"), join(f.base, "owned.txt")]);
		assert.equal(escaped.errors.length, 1);
		assert.equal(escaped.errors[0]!.kind, "owned_path_escape");
		assert.deepEqual(escaped.owned.map((change) => change.path), ["owned.txt"], "the contained entry still classifies while the escape is reported");
		// The dead export's refusal and the harness receipt are re-expressed directly on the audit.
		assert.match(agentFsAuditErrorMessage(escaped.errors), /AgentFS audit error/);
		assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");
	});

	test("whole-base ownership is refused unless ownWholeBase is set", () => {
		const f = fixture("whole-base");
		// The AppleDouble entry is recorded explicitly in the delta: a real macOS overlay could add
		// `._*` entries beside the worker's files, and they are never owned, even under whole-base ownership.
		const db = delta(f, "whole-base", { files: { "owned.txt": { bytes: "accepted\n", base: "existing" }, "other.txt": "new\n", "._owned.txt": "metadata\n" } });
		for (const entry of [f.base, `${f.base}/`, join(f.base, "sub", "..")]) {
			const refused = auditAgentFsChanges(db, f.base, [entry]);
			assert.equal(refused.owned.length, 0, entry);
			assert.ok(refused.errors.some((error) => error.kind === "owned_path_escape" && /whole base/.test(error.detail)), JSON.stringify(refused.errors));
			assert.match(agentFsAuditErrorMessage(refused.errors), /AgentFS audit error/);
		}
		assert.equal(readFileSync(join(f.base, "owned.txt"), "utf8"), "original\n");
		assert.equal(existsSync(join(f.base, "other.txt")), false);

		const allowed = auditAgentFsChanges(db, f.base, [f.base], { ownWholeBase: true });
		assert.deepEqual(allowed.errors, []);
		assert.deepEqual(allowed.owned.map((change) => change.path).sort(), ["other.txt", "owned.txt"]);
		// The dead export's application is retired; the audit must leave the host tree untouched.
		assert.equal(existsSync(join(f.base, "other.txt")), false);
	});

	test("the delta snapshot folds in the WAL and fails closed when SQLite backup fails", () => {
		const f = fixture("snapshot-backup");
		const script = `
import json, sqlite3, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import delegate_core as core
root = Path(sys.argv[2])
attempt = root / 'attempt'; attempt.mkdir()
source = attempt / 'agentfs-home' / 'delta.db'
source.parent.mkdir()
db = sqlite3.connect(source)
db.execute('PRAGMA journal_mode=WAL')
db.execute('CREATE TABLE rows(id INTEGER PRIMARY KEY, value TEXT)')
db.executemany('INSERT INTO rows(value) VALUES (?)', [(f'row-{i}',) for i in range(50)])
db.commit()  # committed, but still living in the -wal until a checkpoint
wal_present = (attempt / 'agentfs-home' / 'delta.db-wal').exists()
resource = {'agentfs_db_path': str(source), 'attempt_dir': str(attempt)}  # runtime resources carry no legacy export config
snapshot = core.snapshot_agentfs_db(resource)
db.close()
copied = sqlite3.connect(f'file:{snapshot}?mode=ro', uri=True)
count = copied.execute('SELECT count(*) FROM rows').fetchone()[0]
integrity = copied.execute('PRAGMA integrity_check').fetchone()[0]
copied.close()
backup = {'method': resource['agentfs_snapshot']['method'], 'count': count, 'integrity': integrity, 'walPresent': wal_present,
          'snapshotWal': (snapshot.parent / 'delta.db-wal').exists(), 'recordedPath': resource['agentfs_snapshot']['path'] == str(snapshot), 'strayFiles': sorted(p.name for p in attempt.iterdir()),
          'mode': oct(snapshot.stat().st_mode & 0o777)}
# Corrupt source: never pass a raw copy to the export auditor.
source.write_bytes(b'not a sqlite database at all')
(attempt / 'agentfs-home' / 'delta.db-wal').write_bytes(b'wal-bytes')
resource2 = {'agentfs_db_path': str(source), 'attempt_dir': str(attempt)}
try:
    core.snapshot_agentfs_db(resource2)
except core.DelegateError as error:
    failure = str(error)
else:
    failure = None
fallback = {'method': resource2['agentfs_snapshot']['method'], 'error': resource2['agentfs_snapshot']['backupError'],
            'failure': failure, 'partialFiles': list(p.name for p in snapshot.parent.iterdir())}
# A real exclusive writer lock must not leave backup retrying forever.
source.unlink()
Path(str(source) + '-wal').unlink(missing_ok=True)
locked = sqlite3.connect(source)
locked.execute('CREATE TABLE locked_rows(id INTEGER)')
locked.commit()
locked.execute('BEGIN EXCLUSIVE')
started = time.monotonic()
try:
    core.snapshot_agentfs_db(resource2, timeout_ms=100)
except core.DelegateError as error:
    lock_error = str(error)
else:
    lock_error = None
finally:
    locked.rollback(); locked.close()
elapsed = time.monotonic() - started
print(json.dumps({'backup': backup, 'fallback': fallback, 'lockError': lock_error, 'elapsed': elapsed}))
`;
		const result = spawnSync("python3", ["-c", script, join(packageRoot, "scripts"), f.privateDir], { encoding: "utf8", timeout: 5000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
		assert.equal(result.status, 0, result.stderr);
		const { backup, fallback, lockError, elapsed } = JSON.parse(result.stdout);
		assert.equal(backup.walPresent, true, "the fixture must exercise a WAL-resident commit");
		assert.equal(backup.method, "backup");
		assert.equal(backup.count, 50, "the backup must fold the WAL into one consistent file");
		assert.equal(backup.integrity, "ok");
		assert.equal(backup.snapshotWal, false, "a backup snapshot needs no sidecar files");
		assert.equal(backup.recordedPath, true, "the resource records the snapshot path for the settle configuration");
		assert.deepEqual(backup.strayFiles, ["agentfs-home", "agentfs-snapshot"], "no legacy export configuration is written");
		assert.equal(backup.mode, "0o600");
		assert.equal(fallback.method, "failed");
		assert.ok(fallback.error, "the receipt must record why backup failed");
		assert.match(fallback.failure, /AgentFS snapshot failed/);
		assert.deepEqual(fallback.partialFiles, []);
		assert.match(lockError, /backup timed out after 100ms/);
		assert.ok(elapsed < 2, `backup must settle within a bounded time: ${elapsed}s`);
	});
});
