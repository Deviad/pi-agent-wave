import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseRuntimeSettleConfig, settleRuntimeWorker } from "../scripts/runtime-settle.ts";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeContentStore } from "../lib/runtime-content.ts";
import { parseRuntimeStagingManifest, stageVmDelta } from "../lib/runtime-staging.ts";

test('read-only VM settlement retains snapshot-bound check hashes, not exclusions, and refuses a different base', () => {
	const root = mkdtempSync(join(tmpdir(), 'wave-vm-proof-'));
	try {
		const workerResultPath = join(root, 'result');
		writeFileSync(workerResultPath, JSON.stringify({ schemaVersion: 2, resultContract: 'runtime-v1', attemptKey: 'worker', outputDir: root,
			output: { outcome: { kind: 'exited', exitCode: 0 }, capture: { sessionId: 'session', captureStatus: 'complete' } } }));
		writeFileSync(join(root, 'public-answer.txt'), 'Checked.\nVERDICT: PASS');
		const proof = { revision: 'a'.repeat(40), snapshotSha256: 'b'.repeat(64),
			checks: [{ status: 0, programSha256: 'c'.repeat(64), outputSha256: 'd'.repeat(64) }] };
		const config = parseRuntimeSettleConfig({ schemaVersion: 1, attemptKey: 'worker', workerResultPath, kind: 'research', baseDir: root,
			baseRevision: proof.revision, ownedPaths: [], readOnly: true, snapshotPath: null, vmProof: JSON.stringify({ ...proof, excluded: ['private'] }),
			evidencePath: join(root, 'evidence'), dbPath: join(root, 'graph.db') });
		assert.throws(() => settleRuntimeWorker({ ...config, baseRevision: 'e'.repeat(40) }), /invalid build proof revision/);
		assert.deepEqual(settleRuntimeWorker(config).observation.buildProof, proof);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("VM coding settlement carries verified buildProof.submission into observation and refuses malformed submission proofs", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-vm-sub-proof-"));
	try {
		const workerResultPath = join(root, "result");
		writeFileSync(workerResultPath, JSON.stringify({ schemaVersion: 2, resultContract: "runtime-v1", attemptKey: "worker", outputDir: root,
			output: { outcome: { kind: "exited", exitCode: 0 }, capture: { sessionId: "session", captureStatus: "complete" } } }));
		writeFileSync(join(root, "public-answer.txt"), "Wrote pkg/out.txt.");
		const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
		const program = 'open("pkg/out.txt", "w").write("ok")';
		const cmd = "python3 -m py_compile pkg/out.txt";
		const submission = { program, programSha256: sha(program), status: 0, output: "ok", outputSha256: sha("ok"),
			checks: [{ kind: "py_compile", command: cmd, commandSha256: sha(cmd), status: 0, output: "ok", outputSha256: sha("ok") }] };
		const vmDelta = { attemptKey: "worker", baseRevision: "a".repeat(40), ownedPaths: ["pkg"], edits: { "pkg/out.txt": "ok" } };
		const baseProof = { revision: "a".repeat(40), snapshotSha256: "b".repeat(64), checks: [] };
		const config = parseRuntimeSettleConfig({ schemaVersion: 1, attemptKey: "worker", workerResultPath, kind: "coding", baseDir: root,
			baseRevision: "a".repeat(40), ownedPaths: ["pkg"], readOnly: false, snapshotPath: null, vmDelta, vmProof: JSON.stringify({ ...baseProof, submission }),
			evidencePath: join(root, "evidence"), dbPath: join(root, "graph.db") });
		const settled = settleRuntimeWorker(config);
		assert.deepEqual(settled.observation.buildProof?.submission, submission);
		const badConfig = { ...config, vmProof: JSON.stringify({ ...baseProof, submission: { ...submission, programSha256: "0".repeat(64) } }), evidencePath: join(root, "evidence-bad") };
		assert.throws(() => settleRuntimeWorker(badConfig), /submission program sha256 mismatch/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("VM operations observe staged checkpoint, never an existing host destination", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-vm-op-"));
	try {
		const workerResultPath = join(root, "result");
		writeFileSync(workerResultPath, JSON.stringify({ schemaVersion: 2, resultContract: "runtime-v1", attemptKey: "worker", outputDir: root, output: { outcome: { kind: "exited", exitCode: 0 }, capture: { sessionId: "session", captureStatus: "complete" } } }));
		writeFileSync(join(root, "public-answer.txt"), "Saved.\nVERDICT: DONE");
		const vmDelta = { attemptKey: "worker", baseRevision: "vm-create-only", ownedPaths: ["out"], edits: { out: JSON.stringify({ jobsSaved: 3, status: "ok" }) } };
		const config = parseRuntimeSettleConfig({ schemaVersion: 1, ...vmDelta, workerResultPath, kind: "operational", baseDir: root, checkpointPath: "out", readOnly: false, snapshotPath: null, vmProof: "proof", vmDelta, evidencePath: join(root, "evidence"), dbPath: join(root, "graph.db") });
		const { candidate } = settleRuntimeWorker(config);
		assert.ok(candidate?.kind === "operational");
		assert.equal(candidate.checkpoint?.jobsSaved, 3);
		writeFileSync(join(root, "out"), "host");
		assert.throws(() => settleRuntimeWorker(config), /destination exists/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("native VM staging binds the stopped edit to ownership and preserves exact bytes", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-native-"));
	try {
		const store = new RuntimeContentStore(join(root, "graph.db"));
		const input = { baseDir: root, baseRevision: "revision", attemptKey: "worker", ownedPaths: [join(root, "pkg")] };
		const delta = { attemptKey: "worker", baseRevision: "revision", ownedPaths: ["pkg"], edits: { "pkg/file": "é\r\n" } };
		const result = stageVmDelta(input, delta, store);
		const manifest = parseRuntimeStagingManifest(JSON.parse(store.read(result.manifest, 4096).toString()));
		assert.deepEqual(manifest.ownedPaths, ["pkg"]);
		assert.deepEqual(manifest.changes, [{ path: "pkg/file", after: result.files[0], mode: 0o644 }]);
		assert.deepEqual(store.read(result.files[0], 1024), Buffer.from("é\r\n"));
		const binary = stageVmDelta(input, { ...delta, edits: { "pkg/image": "\0/wA=" } }, store);
		assert.deepEqual(store.read(binary.files[0], 1024), Buffer.from([255, 0]));
		assert.throws(() => stageVmDelta(input, { ...delta, edits: { "pkg/image": "\0!!" } }, store));
		for (const override of [{ attemptKey: "other" }, { baseRevision: "other" }, { ownedPaths: ["other"] }, { edits: {} },
			{ edits: { "pkg/file": "a", "pkg/FILE": "b" } }, { edits: { "pkg/a": "a", "pkg/a/b": "b" } }]) {
			assert.throws(() => stageVmDelta(input, { ...delta, ...override }, store));
		}
		for (const path of ["pkg2/a", "pkg/../outside", "pkg/.git/config", "pkg/__pycache__/x", "pkg/a.pyc", "/pkg/file"]) {
			assert.throws(() => stageVmDelta(input, { ...delta, edits: { [path]: "x" } }, store));
		}
		symlinkSync(tmpdir(), join(root, "pkg"));
		assert.throws(() => stageVmDelta(input, delta, store));
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("a second write is compared against the projected base, not HEAD", () => {
	const root = mkdtempSync(join(tmpdir(), "wave-second-"));
	try {
		const store = new RuntimeContentStore(join(root, "graph.db"));
		const input = { baseDir: root, baseRevision: "revision", attemptKey: "worker", ownedPaths: [join(root, "pkg")] };
		const projected = [{ path: "pkg/file", revision: "revision", text: "first write\n" }];
		const delta = { attemptKey: "worker", baseRevision: "revision", ownedPaths: ["pkg"], edits: { "pkg/file": "first write\n" } };
		// An edit equal to the projected base is unchanged and rejected.
		assert.throws(() => stageVmDelta({ ...input, vmAppliedBase: projected }, delta, store), /unchanged/);
		// A genuine second edit is staged even though it differs from HEAD too.
		const second = stageVmDelta({ ...input, vmAppliedBase: projected }, { ...delta, edits: { "pkg/file": "second write\n" } }, store);
		assert.deepEqual(store.read(second.files[0]!, 1024), Buffer.from("second write\n"));
		// Without a projected base the same first-write text is a normal new edit.
		const fresh = stageVmDelta(input, delta, store);
		assert.deepEqual(store.read(fresh.files[0]!, 1024), Buffer.from("first write\n"));
		// A projected base for another revision is ignored.
		const otherRev = stageVmDelta({ ...input, vmAppliedBase: [{ path: "pkg/file", revision: "other", text: "first write\n" }] }, delta, store);
		assert.deepEqual(store.read(otherRev.files[0]!, 1024), Buffer.from("first write\n"));
	} finally { rmSync(root, { recursive: true, force: true }); }
});
