import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { GraphStore } from "../store.ts";
import { Database } from "../sqlite.ts";
import { readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";

test("prepared run keeps its verified lease across selection changes and restart", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-pin-"));
	const dbPath = join(root, "graph.db");
	const env = { ...process.env };
	let store = new GraphStore({ dbPath });
	try {
		process.env.PI_WAVE_VM_IMAGES = root;
		const pin = createHash("sha256").update("fixture").digest("hex");
		process.env.PI_WAVE_VM_GENERATION = pin;
		const base = join(root, "generations", pin);
		mkdirSync(base, { recursive: true });
		writeFileSync(join(base, "manifest.json"), "fixture");
		const id = store.initRun("prepared", "research", "inspect fixture").runId;
		const settled = store.initRun("settled", "research", "inspect fixture").runId;
		const db = new Database(dbPath);
		try {
			db.query("UPDATE runs SET status='cancelled',updated_at='2020-01-01' WHERE id=?").run(settled);
		} finally { db.close(); }
		const manifest = join(base, "manifest.json");
		assert.equal(statSync(manifest).nlink, 3);
		assert.equal(store.prune(1), 1);
		assert.equal(statSync(manifest).nlink, 2);
		const failure = new Database(dbPath);
		try {
			failure.exec("CREATE TRIGGER reject_graph BEFORE INSERT ON graphs BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END");
			assert.throws(() => store.initRun("failed", "research", "fixture"), /fixture rollback/);
			failure.exec("DROP TRIGGER reject_graph");
		} finally { failure.close(); }
		store.close();
		store = new GraphStore({ dbPath });
		assert.equal(statSync(manifest).nlink, 2, "reopen released only the rolled-back lease");
		process.env.PI_WAVE_VM_GENERATION = "a".repeat(64);
		assert.deepEqual(store.vmGeneration(id), { images: root, pin });
		assert.throws(() => store.initRun("missing", "research", "inspect fixture"), /generation/);
		delete process.env.PI_WAVE_VM_GENERATION;
		assert.equal(store.vmGeneration(store.initRun("ordinary", "research", "inspect fixture").runId), null);
		rmSync(join(root, "evidence", id, "vm-manifest.json"));
		assert.throws(() => store.vmGeneration(id), /generation/);
	} finally {
		for (const name of ["PI_WAVE_VM_IMAGES", "PI_WAVE_VM_GENERATION"]) {
			if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
		}
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("automatic VM choice requires the exact committed marker combination and freezes it", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-choice-"));
	const repo = join(root, "repo");
	const env = { ...process.env };
	const store = new GraphStore({ dbPath: join(root, "graph.db") });
	try {
		delete process.env.PI_WAVE_VM_GENERATION;
		process.env.PI_WAVE_VM_IMAGES = root;
		const pin = createHash("sha256").update("web").digest("hex");
		const base = join(root, "generations", pin);
		mkdirSync(base, { recursive: true });
		writeFileSync(join(base, "manifest.json"), "web");
		mkdirSync(join(repo, "nested"), { recursive: true });
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
		git("init", "-q");
		const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "markers");
		writeFileSync(join(repo, "nested/tsconfig.json"), "{}");
		git("add", "."); commit();
		writeFileSync(join(repo, "go.mod"), "ignored until committed");
		git("add", ".");
		const web = { markers: ["tsconfig.json"], pin };
		process.env.PI_WAVE_VM_GENERATIONS = JSON.stringify([web, { markers: ["go.mod"], pin }]);
		const start = () => store.initRun("auto", "research", "fixture", undefined, undefined, { dispatchWorkspaceRoot: repo }).runId;
		const id = start();
		assert.deepEqual(store.vmGeneration(id), { images: root, pin });
		commit();
		assert.throws(start, /combination/);
		process.env.PI_WAVE_VM_GENERATIONS = JSON.stringify([web, web]);
		assert.throws(start, /duplicate/);
		process.env.PI_WAVE_VM_GENERATIONS = "invalid";
		assert.throws(start, /PI_WAVE_VM_GENERATIONS/);
		assert.equal(store.vmGeneration(id)?.pin, pin);
		process.env.PI_WAVE_VM_GENERATION = pin;
		assert.equal(store.vmGeneration(start())?.pin, pin);
	} finally {
		for (const name of ["PI_WAVE_VM_IMAGES", "PI_WAVE_VM_GENERATION", "PI_WAVE_VM_GENERATIONS"]) {
			if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
		}
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

const snapshot = join(import.meta.dirname, "../scripts/vm_snapshot.py");

test("Unicode names survive Git snapshot and stopped inventory without aliasing", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-unicode-"));
	try {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
		git("init", "-q");
		writeFileSync(join(root, "Cáceres.json"), "{}");
		git("add", ".");
		git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
		execFileSync("python3", ["-I", "-B", "-c", `
import pathlib, sys
sys.path.insert(0,sys.argv[1])
from vm_snapshot import snapshot
from stopped_tree import check_paths, derive_delta, valid
s = snapshot(pathlib.Path.cwd(), sys.argv[2])
assert s == {'Cáceres.json': '{}'}
assert derive_delta(s, ['note'], {'Cáceres.json':'e30=', 'note':'eA=='}, None)['owned'] == {'note':'x'}
assert valid('資料/頁２')
for name in ['e\\u0301', 'a\\u202eb', '../é', '.Git/é', 'é'*128, 'é/'*90+'x']:
    assert not valid(name), name
try: check_paths({'Straße', 'STRASSE'})
except ValueError: pass
else: raise AssertionError('ambiguous inventory')`, join(import.meta.dirname, "../scripts"), git("rev-parse", "HEAD").toString().trim()], { cwd: root });
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("binary expansion fits independently of raw source and serialized limits", () => {
	execFileSync("python3", ["-I", "-B", "-c", `
import sys
sys.path.insert(0,sys.argv[1])
from vm_snapshot import projected_create_only
from stopped_tree import encode_file
mib = 1024**2
binary = encode_file(bytes(4*mib))
files = [dict(path=str(i), text=binary, revision='base') for i in range(4)]
assert len(projected_create_only(files, 'base')) == 4
for oversized in [files + [dict(path='extra', text='x', revision='base')],
                  [dict(item, text=chr(1)*(4*mib)) for item in files[:2]]]:
    try: projected_create_only(oversized, 'base')
    except ValueError: pass
    else: raise AssertionError('oversize projection accepted')`, join(import.meta.dirname, "../scripts")]);
});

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

const vmTests = join(import.meta.dirname, 'support/vm');
const isProgressSuite = (file: string) => /^test_(progress_\w+|adaptive_bridge|work_detail)\.py$/.test(file);
const progressSuites = readdirSync(vmTests).filter(isProgressSuite).sort();
test('VM progress: required Python suites are discovered', () => {
	const required = ['test_progress_accumulator.py', 'test_progress_compat.py', 'test_progress_mailbox.py',
		'test_progress_publish.py', 'test_adaptive_bridge.py', 'test_work_detail.py', 'test_progress_remediation.py'];
	assert.deepEqual(required.filter(file => !progressSuites.includes(file)), []);
	assert.ok(isProgressSuite('test_progress_remediation.py'), 'new progress suites must not require registration');
});

for (const file of progressSuites) {
	test(`VM progress: ${file} without provider or boot`, () => {
		execFileSync('python3', ['-I', '-B', '-m', 'unittest', 'discover', '-s', vmTests, '-p', file, '-v'],
			{ stdio: 'inherit', timeout: 120_000 });
	});
}

for (const [file, ...checks] of [
	["test_attempt_policy.py", "AttemptPolicyTest"],
	["test_attempt_binding.py", "AttemptBindingTest"],
	["test_service_budget.py", "ServiceBudgetTest"],
	["test_workspace_grant.py", "WorkspaceGrant"],
	["test_bound_broker.py", "BoundBroker"],
	["test_inspection.py", "InspectionTest"],
	["test_output_capture.py", "OutputCapture"],
	["test_output_reader.py", "OutputReaderTest"],
	["test_input_broker.py", "InputBroker"],
	["test_frozen_input_reader.py", "FrozenInputReaderTest"],
	["test_replay.py", "Recovery"],
	["test_adaptive_units.py", "BudgetControllerUnitTest", "StepSchedulerUnitTest", "CheckpointStoreUnitTest"],
	["test_adaptive_steps.py", "Budget"],
	["test_adaptive_provider.py", "Provider"],
	["test_adaptive_chain.py", "Chain"],
	["test_dispatch.py", "MandatoryVM"],
	["test_dispatch.py", "ProviderPreparation", "StoppedCollection"],
	["test_failure.py", "FailureCause"],
	["test_transfer.py", "Transport.test_refuse_ambiguous_frames", "Transport.test_authenticate_before_parsing"],
]) {
	test(`VM recovery: ${file} without provider or boot (${checks.join(', ')})`, () => {
		const script = join(import.meta.dirname, 'support/vm', file);
		const run = (names: string[]) => execFileSync('python3', ['-I', '-B', script, ...names], { stdio: 'pipe', timeout: 30_000 });
		if (checks[0] !== 'MandatoryVM') { run(checks); return; }
		// The full class exceeds the subprocess watchdog. Discover every case and keep the watchdog per batch.
		const discover = `import runpy, sys, unittest
suite = runpy.run_path(sys.argv[1])['MandatoryVM']
for name in unittest.defaultTestLoader.getTestCaseNames(suite): print('MandatoryVM.' + name)`;
		const names = execFileSync('python3', ['-I', '-B', '-c', discover, script], { encoding: 'utf8', timeout: 30_000 }).trim().split('\n');
		assert.ok(names.every(name => /^MandatoryVM\.test_\w+$/.test(name)));
		for (let start = 0; start < names.length; start += 10) run(names.slice(start, start + 10));
	});
}

test("build admission excludes unrelated edits but protects the complete owned subtree", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-build-"));
	const options = { cwd: root, encoding: "utf8" as const, stdio: "pipe" as const };
	const git = (...args: string[]) => execFileSync("git", args, options).trim();
	const put = (path: string, text: string) => writeFileSync(join(root, path), text);
	try {
		git("init", "-q");
		mkdirSync(join(root, "ui"));
		put("ui/a", "before"); put("tests", "original"); put(".gitignore", "ignored\n");
		git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
		const head = git("rev-parse", "HEAD");
		const build = (...owned: string[]) => execFileSync("python3", ["-ISB", snapshot, head, "--owned"], { ...options, input: JSON.stringify(owned) });
		put("tests", "private-unstaged");
		assert.throws(() => execFileSync("python3", ["-ISB", snapshot, head, "--clean"], options), /clean repository/);
		assert.doesNotMatch(build(), /private/);
		git("add", "tests"); assert.doesNotMatch(build("ui"), /private/);
		put("tests", "private-later"); put("journeys", "private-attached");
		assert.doesNotMatch(build("ui"), /private/);
		assert.throws(() => build("tests"), /conflict/);
		assert.throws(() => build("journeys"), /conflict/);
		assert.throws(() => build("tests/sub"), /conflict/);
		put("ui/ignored", "private"); assert.throws(() => build("ui"), /conflict/);
		rmSync(join(root, "ui/ignored")); chmodSync(join(root, "ui/a"), 0o755);
		assert.throws(() => build("ui"), /conflict/);
		chmodSync(join(root, "ui/a"), 0o644); git("mv", "ui/a", "moved");
		for (const path of ["ui", "moved"]) assert.throws(() => build(path), /conflict/);
		symlinkSync("tests", join(root, "link")); assert.throws(() => build("link/file"), /conflict/);
		git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "moved");
		assert.throws(() => build(), /revision changed/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("a repository second write admits the accepted applied preimage but still refuses unrelated files", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-second-write-repo-"));
	const options = { cwd: root, encoding: "utf8" as const, stdio: "pipe" as const };
	const git = (...args: string[]) => execFileSync("git", args, options).trim();
	try {
		git("init", "-q");
		writeFileSync(join(root, "README.md"), "base\n");
		git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
		const head = git("rev-parse", "HEAD");
		mkdirSync(join(root, "src"));
		// An applied-but-uncommitted first write sits in the checkout, untracked against the original HEAD.
		writeFileSync(join(root, "src/greeting.py"), "first\n");
		const owned = (payload: unknown) => execFileSync("python3", ["-ISB", snapshot, head, "--owned"], { ...options, input: JSON.stringify(payload) });
		// Without the accepted projection that preimage is a local conflict (the reported live failure).
		assert.throws(() => owned(["src/greeting.py"]), /conflict/);
		// With the accepted projection the same preimage is admitted: this is the second write.
		assert.doesNotThrow(() => owned({ owned: ["src/greeting.py"], applied: [{ revision: head, path: "src/greeting.py", text: "first\n" }] }));
		// An unrelated untracked file under the owned subtree is still refused.
		writeFileSync(join(root, "src/other.py"), "unrelated\n");
		assert.throws(() => owned({ owned: ["src"], applied: [{ revision: head, path: "src/greeting.py", text: "first\n" }] }), /conflict/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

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
