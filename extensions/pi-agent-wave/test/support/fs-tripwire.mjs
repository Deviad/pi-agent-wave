// Preloaded into every Node process of an isolated test run (scripts/test-isolated.sh, through
// NODE_OPTIONS). It refuses a removal whose target is, or contains, a directory the suite must never
// remove: the operator's real home, the process's HOME, its temporary directory, its working directory,
// and anything listed in PI_TEST_PROTECTED. A test may remove what it created below those; it may never
// remove them or anything above them.
//
// This is a second line of defence, not the fix. The fix for the 2026-12-04 loss is the ownership check in
// lib/run-directory.ts; this turns the next mistake of the same kind into a failed test.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { delimiter, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function settled(path) {
	try {
		return fs.realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function passwdHome() {
	try {
		return os.userInfo().homedir;
	} catch {
		return undefined;
	}
}

const listed = (process.env.PI_TEST_PROTECTED ?? "").split(delimiter);
const protectedDirectories = [...new Set([passwdHome(), process.env.PI_TEST_REAL_HOME, process.env.HOME, os.tmpdir(), process.cwd(), ...listed]
	.filter((path) => typeof path === "string" && path.length > 0)
	.map(settled))];

function asPath(target) {
	if (target instanceof URL) return fileURLToPath(target);
	if (Buffer.isBuffer(target)) return target.toString();
	return String(target);
}

/** The protected directory a removal of `target` would take with it, if any. */
function casualty(target) {
	const path = settled(asPath(target));
	const prefix = path.endsWith(sep) ? path : `${path}${sep}`;
	return protectedDirectories.find((directory) => directory === path || directory.startsWith(prefix));
}

function refusal(target) {
	const hit = casualty(target);
	if (hit === undefined) return undefined;
	const error = new Error(`test tripwire: refusing to remove ${asPath(target)} because it is or contains the protected directory ${hit}`);
	error.code = "ERR_TEST_TRIPWIRE";
	return error;
}

const original = { rmSync: fs.rmSync, rm: fs.rm, promisesRm: fs.promises.rm };

fs.rmSync = function rmSync(target, options) {
	const error = refusal(target);
	if (error) throw error;
	return original.rmSync.call(fs, target, options);
};

fs.rm = function rm(target, options, callback) {
	const done = typeof options === "function" ? options : callback;
	const error = refusal(target);
	if (error) {
		if (typeof done === "function") queueMicrotask(() => done(error));
		else throw error;
		return;
	}
	return original.rm.call(fs, target, options, callback);
};

fs.promises.rm = async function rm(target, options) {
	const error = refusal(target);
	if (error) throw error;
	return original.promisesRm.call(fs.promises, target, options);
};

syncBuiltinESMExports();
