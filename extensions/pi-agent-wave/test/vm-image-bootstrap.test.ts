import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const PKG = join(import.meta.dirname, "..");
const TEST_VM_SH = join(PKG, "scripts", "test-vm.sh");
const BOOTSTRAP_PY = join(PKG, "scripts", "bootstrap_vm_images.py");

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
	const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
	return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

test("bootstrap_vm_images.py offline unit suite passes", () => {
	const r = run("python3", ["-I", "-B", join(PKG, "test", "support", "vm", "test_vm_image_bootstrap.py"), "-v"]);
	assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
	assert.match(r.stderr, /Ran \d+ tests/);
});

test("bootstrap_vm_images.py CLI dry-run writes nothing, prints pins, and rejects bad destinations", () => {
	const scratch = mkdtempSync(join(tmpdir(), "wave-boot-cli-"));
	try {
		const dest = join(scratch, "images");
		const dry = run("python3", ["-I", "-B", BOOTSTRAP_PY, "--destination", dest], { HOME: scratch, PI_WAVE_VM_IMAGES: "" });
		assert.equal(dry.status, 0, dry.stderr);
		assert.equal(existsSync(dest), false, "dry-run must not create destination directory");
		assert.match(dry.stdout, /DRY-RUN/);
		assert.match(dry.stdout, /ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f/);
		assert.match(dry.stdout, /https:\/\//);

		const rel = run("python3", ["-I", "-B", BOOTSTRAP_PY, "--destination", "relative/images"], { HOME: scratch });
		assert.notEqual(rel.status, 0);
		const relEnv = run("python3", ["-I", "-B", BOOTSTRAP_PY], { HOME: scratch, PI_WAVE_VM_IMAGES: "relative/env" });
		assert.notEqual(relEnv.status, 0);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

// Run a real copy of test-vm.sh inside a mirrored mini-repo with stub gate scripts so no VM or typecheck boots.
function makeMiniRepo(scratch: string): string {
	const repo = join(scratch, "repo");
	mkdirSync(join(repo, "scripts"), { recursive: true });
	mkdirSync(join(repo, "test", "support", "vm"), { recursive: true });
	copyFileSync(TEST_VM_SH, join(repo, "scripts", "test-vm.sh"));
	chmodSync(join(repo, "scripts", "test-vm.sh"), 0o755);
	writeFileSync(
		join(repo, "scripts", "test-isolated.sh"),
		`#!/bin/sh\necho "isolated $*" >> "${scratch}/calls.log"\nexit 0\n`,
	);
	chmodSync(join(repo, "scripts", "test-isolated.sh"), 0o755);
	writeFileSync(
		join(repo, "scripts", "bootstrap_vm_images.py"),
		`import os, sys\nfrom pathlib import Path\nlog = Path(${JSON.stringify(scratch)}) / "calls.log"\nargs = sys.argv[1:]\nwith log.open("a") as f: f.write("bootstrap " + " ".join(args) + "\\n")\nif "--apply" in args:\n    dest = Path(args[args.index("--destination") + 1])\n    dest.mkdir(parents=True, exist_ok=True)\n    for name in ("Image", "noble-server-cloudimg-arm64-root.tar.xz", "node", "node-v24.21.0-linux-arm64.tar.xz", "pip.whl"):\n        (dest / name).write_bytes(b"ok")\n`,
	);
	for (const name of ["test_parallel_runner.py", "run_parallel.py"]) {
		writeFileSync(
			join(repo, "test", "support", "vm", name),
			`import sys\nfrom pathlib import Path\nwith open(${JSON.stringify(scratch + "/calls.log")}, "a") as f: f.write("${name}\\n")\n`,
		);
	}
	const bin = join(scratch, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "npm $*" >> "${scratch}/calls.log"\nexit 0\n`);
	chmodSync(join(bin, "npm"), 0o755);
	return repo;
}

test("test-vm.sh defaults, preflight and --prepare-images flag behavior", () => {
	const scratch = mkdtempSync(join(tmpdir(), "wave-vmsh-"));
	try {
		const repo = makeMiniRepo(scratch);
		const sh = join(repo, "scripts", "test-vm.sh");
		const cacheDir = join(scratch, "default-cache");
		const baseEnv = {
			HOME: scratch,
			PATH: `${join(scratch, "bin")}:${process.env.PATH}`,
			PI_WAVE_VM_IMAGES: cacheDir,
			WAVE_TEST_IMAGE_DIR: "",
			WAVE_TEST_RUNTIME_DIR: "",
		};

		// 1. Default test-vm.sh never fetches: empty cache fails fast naming bootstrap commands.
		const missing = run(sh, [], baseEnv);
		assert.equal(missing.status, 2, missing.stdout + missing.stderr);
		assert.match(missing.stderr, /bootstrap_vm_images\.py --apply/);
		assert.match(missing.stderr, /--prepare-images/);
		assert.equal(existsSync(join(scratch, "calls.log")), false, "must not run gate when artifacts missing");

		// 2. Unknown flag rejected with exit 2.
		const unknown = run(sh, ["--bogus"], baseEnv);
		assert.equal(unknown.status, 2);

		// 3. Relative WAVE_TEST_IMAGE_DIR rejected with exit 2.
		const relDir = run(sh, [], { ...baseEnv, WAVE_TEST_IMAGE_DIR: "rel/dir" });
		assert.equal(relDir.status, 2);

		// 4. --prepare-images refuses differing runtime dir before bootstrap runs.
		const diffDirs = run(sh, ["--prepare-images"], { ...baseEnv, WAVE_TEST_RUNTIME_DIR: join(scratch, "other-runtime") });
		assert.equal(diffDirs.status, 2, diffDirs.stderr);
		assert.equal(existsSync(join(scratch, "calls.log")), false);

		// 5. --prepare-images runs bootstrap --apply into WAVE_TEST_IMAGE_DIR then the normal gate (PI_WAVE_VM_IMAGES still unset for gate).
		const prep = run(sh, ["--prepare-images"], baseEnv);
		assert.equal(prep.status, 0, prep.stdout + prep.stderr);
		const log = readFileSync(join(scratch, "calls.log"), "utf8");
		assert.match(log, new RegExp(`bootstrap --apply --destination ${escapeRe(cacheDir)}`));
		assert.match(log, /npm run typecheck/);
		assert.match(log, /isolated /);
		assert.match(log, /test_parallel_runner\.py/);
		assert.match(log, /run_parallel\.py/);

		// 6. Without --prepare-images and with all 5 files present, gate runs without bootstrap and defaults dirs.
		rmSync(join(scratch, "calls.log"), { force: true });
		const cached = run(sh, [], baseEnv);
		assert.equal(cached.status, 0, cached.stdout + cached.stderr);
		const log2 = readFileSync(join(scratch, "calls.log"), "utf8");
		assert.doesNotMatch(log2, /bootstrap --apply/);

		// 7. Missing only pip.whl fails preflight (never boots gate).
		rmSync(join(cacheDir, "pip.whl"), { force: true });
		const noPip = run(sh, [], baseEnv);
		assert.equal(noPip.status, 2);
		assert.match(noPip.stderr, /pip\.whl/);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
