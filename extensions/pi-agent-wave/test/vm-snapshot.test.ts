import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const snapshot = join(import.meta.dirname, "../scripts/vm_snapshot.py");

test("expanded snapshot permits only owned binary replacement", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-binary-"));
	try {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
		git("init", "-q");
		writeFileSync(join(root, "image"), Buffer.alloc(4 * 1024 * 1024, 255));
		writeFileSync(join(root, "data"), "a\0b");
		git("add", ".");
		git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "assets");
		execFileSync("python3", ["-I", "-B", "-c", `
import sys,base64,pathlib
sys.path.insert(0,sys.argv[1])
from vm_snapshot import snapshot
from stopped_tree import derive_delta
protected=[]
s=snapshot(pathlib.Path.cwd(),sys.argv[2],clean=True,protected=protected)
assert protected==[]
t={p:base64.b64encode(pathlib.Path(p).read_bytes()).decode() for p in s}
t['note']='eA=='
assert derive_delta(s,['note'],t,None,protected=protected)['owned']=={'note':'x'}
t['image']='/wA='
try: derive_delta(s,['note'],t,None,protected=protected)
except ValueError as e: assert 'unowned' in str(e)
else: raise AssertionError('accepted unowned binary overwrite')
assert derive_delta(s,['note','image'],t,None,protected=protected)['owned']['image']==chr(0)+'/wA='`, join(import.meta.dirname, "../scripts"), git("rev-parse", "HEAD").toString().trim()], { cwd: root });
	} finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [file, ...checks] of [
	["test_replay.py", "Recovery"],
	["test_dispatch.py", "MandatoryVM", "StoppedCollection"],
	["test_transfer.py", "Transport.test_refuse_ambiguous_frames", "Transport.test_authenticate_before_parsing"],
]) {
	test(`VM recovery: ${file} without provider or boot`, () => {
		execFileSync("python3", ["-I", "-B", join(import.meta.dirname, "support/vm", file), ...checks], { stdio: "pipe", timeout: 30_000 });
	});
}

test("VM admission checks raw tracked bytes, index and extra files without running host filters", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-admission-"));
	const options = { cwd: root, env: { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" as const };
	const git = (...args: string[]) => execFileSync("git", args, options).trim();
	try {
		git("init", "-q");
		mkdirSync(join(root, "src"));
		const file = join(root, "src", "a");
		writeFileSync(file, "original");
		writeFileSync(join(root, ".gitattributes"), "src/a filter=sentinel\n");
		git("add", ".");
		git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "snapshot");
		git("config", "filter.sentinel.clean", "touch filter-invoked; cat");
		const base = git("rev-parse", "HEAD");
		const admit = () => execFileSync("python3", ["-I", "-S", "-B", snapshot, base, "--clean"], { ...options, stdio: "pipe" });
		assert.equal(JSON.parse(admit())["src/a"], "original");
		writeFileSync(file, "modified");
		assert.throws(admit, /clean repository/);
		writeFileSync(file, "original");
		writeFileSync(join(root, "extra"), "untracked");
		assert.throws(admit, /clean repository/);
		rmSync(join(root, "extra"));
		git("update-index", "--force-remove", "src/a");
		assert.throws(admit, /clean repository/);
		git("read-tree", "HEAD");
		rmSync(file);
		symlinkSync("../.gitattributes", file);
		assert.throws(admit);
		assert.equal(existsSync(join(root, "filter-invoked")), false);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("VM snapshot uses pinned raw Git blobs, not host paths, replacement objects or a moving ref", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-objects-"));
	const repo = join(root, "repo");
	const options = { cwd: repo, env: { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" as const };
	const git = (...args: string[]) => execFileSync("git", args, options).trim();
	const read = (revision: string) => JSON.parse(execFileSync("python3", ["-I", "-S", "-B", snapshot, revision], { ...options, stdio: "pipe" }));
	function commit() {
		git("add", "-A");
		git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "snapshot");
		return git("rev-parse", "HEAD");
	}
	try {
		mkdirSync(repo);
		git("init", "-q");
		const file = join(repo, "one");
		writeFileSync(file, "original\r\n");
		writeFileSync(join(repo, "two"), "other");
		const base = commit();
		git("replace", git("rev-parse", "HEAD:one"), git("rev-parse", "HEAD:two"));
		rmSync(file);
		symlinkSync("../private", file);
		writeFileSync(join(root, "private"), "host-only");
		assert.deepEqual(read(base), { one: "original\r\n", two: "other" });
		assert.throws(() => read("HEAD"));
		const linked = commit();
		assert.throws(() => read(base));
		assert.throws(() => read(linked));
		rmSync(file);
		for (const content of ["\0", "z".repeat(256 * 1024 + 1), "executable"]) {
			writeFileSync(file, content);
			if (content === "executable") chmodSync(file, 0o755);
			const unsupported = commit();
			assert.throws(() => read(unsupported));
		}
	} finally { rmSync(root, { recursive: true, force: true }); }
});
