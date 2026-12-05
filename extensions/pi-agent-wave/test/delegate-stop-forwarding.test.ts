import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DELEGATE = new URL("../scripts/delegate.ts", import.meta.url).pathname;

function alive(pid: number): boolean {
	try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return predicate();
}

/**
 * Automatic collection stops a launcher that overran its budget by terminating this wrapper, and holds the
 * attempt's lock until the wrapper exits. That is only sound if the launcher behind it stops as well.
 */
test("stopping the delegate wrapper stops the launcher it started, and the wrapper exits after it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "delegate-stop-"));
	try {
		const pidFile = join(dir, "launcher.pid");
		// Stands in for the Python launcher: a real process that would otherwise wait for a long time.
		const launcher = join(dir, "launcher.sh");
		writeFileSync(launcher, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`, { mode: 0o700 });
		const wrapper = spawn(process.execPath, ["--experimental-strip-types", DELEGATE, "--transport", "headless", "--", "wait", "unused", "unused"], { env: { ...process.env, PYTHON: launcher }, stdio: "ignore" });
		const exited = new Promise<void>((resolve) => { wrapper.on("close", () => resolve()); });
		assert.equal(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0), true, "the launcher started");
		const launcherPid = Number(readFileSync(pidFile, "utf8").trim());
		assert.equal(alive(launcherPid), true);

		wrapper.kill("SIGTERM");
		await exited;
		assert.equal(alive(launcherPid), false, "the launcher is gone by the time the wrapper has exited");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
