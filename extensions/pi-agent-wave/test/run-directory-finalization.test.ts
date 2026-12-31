import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { finalizeRunDirectory, retainedDebugEvidence } from "../index.ts";
import { GraphStore } from "../store.ts";
import { failureDiagnostic } from "../lib/failure-diagnostic.ts";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function fixture(): { root: string; runId: string; privateRunDir: string; store: GraphStore } {
	const root = mkdtempSync(join(tmpdir(), "run-finalize-"));
	directories.push(root);
	// The launcher's own location and name: <graph home>/runs/delegate-graph-herdr-<label>. Finalization
	// refuses anything else (lib/run-directory.ts).
	const privateRunDir = join(root, "runs", "delegate-graph-herdr-run-finalize.fixture");
	mkdirSync(privateRunDir, { recursive: true, mode: 0o700 });
	const store = new GraphStore({ dbPath: join(root, "graph.db") });
	return { root, runId: "run_finalize", privateRunDir, store };
}

describe("run directory finalization", () => {
	test("only matching private redacted evidence reaches manual collection", () => {
		const { store, runId } = fixture();
		try {
			const attemptKey = "attempt-a";
			const operationId = "op_a";
			const evidence = { binding: createHash("sha256").update(attemptKey).digest("hex"), broker: "snapshot.unknown-key", proposalRejections: [{ namespace: "declared-input" }, { shape: "text+toolCall" }], settlement: "FileNotFoundError", checks: [], execution: { output: "TypeError: [redacted]", status: 1, patch: "", program: "raise TypeError()" } };
			const path = store.retainRunEvidence(runId, "failure-op_a.json", JSON.stringify({ runId, operationId, attemptKey, untrustedDebugEvidence: evidence, workerResult: "private" }));
			assert.deepEqual(retainedDebugEvidence(store, runId, operationId, attemptKey, path), evidence);
			assert.equal(retainedDebugEvidence(store, runId, operationId, "attempt-b", path), undefined);
			assert.equal(retainedDebugEvidence(store, runId, operationId, attemptKey, path + ".elsewhere"), undefined);
			for (const [i, proposalRejections] of [[{ shape: "text+credential" }], [{ namespace: "unknown", key: "private" }], Array(3).fill({ shape: "empty" })].entries()) {
				const op = `op_bad${i}`;
				const tampered = store.retainRunEvidence(runId, `failure-${op}.json`, JSON.stringify({ runId, operationId: op, attemptKey, untrustedDebugEvidence: { ...evidence, proposalRejections } }));
				assert.equal(retainedDebugEvidence(store, runId, op, attemptKey, tampered), undefined);
			}
		} finally { store.close(); }
	});
	test('only bound fixed causes and safe rejection history are rendered; earlier corrections are not causes', () => {
		const { store, runId } = fixture();
		try {
			const identity = { runId, operationId: 'op_a', attemptKey: 'attempt-a' };
			const binding = createHash('sha256').update(identity.attemptKey).digest('hex');
			const proposalRejections = [{ call: 1, reason: 'schema-policy', detail: 'tool-unavailable' }, { call: 3, reason: 'schema-policy', detail: 'missing-field' }];
			const debug = { binding, checks: [], proposalRejections };
			const write = (vmFailure: string, untrustedDebugEvidence: unknown = debug) => store.retainRunEvidence(runId, 'failure-op_a.json', JSON.stringify({ ...identity, vmFailure, untrustedDebugEvidence, reason: 'token=secret-canary /Users/private' }));
			const report = (error = '') => failureDiagnostic(store.dbPath, identity, error);
			assert.match(report('application test timed out: secret-canary'), /application test timeout.*reported.*unverified/);
			assert.match(report('VM provider stream failed'), /cause unknown/);
			const path = write('inventory.unowned-change');
			assert.deepEqual(retainedDebugEvidence(store, runId, identity.operationId, identity.attemptKey, path), debug);
			assert.match(report(), /unowned-change.*ownership.*call 1: tool-unavailable.*call 3: missing-field.*attempt-a/);
			assert.doesNotMatch(report(), /secret-canary|Users|consecutive/);
			assert.match(failureDiagnostic(store.dbPath, { ...identity, attemptKey: 'superseded' }), /cause unknown/);
			for (const [cause, match] of [['provider.stream', /provider stream/], ['verification.timeout', /verification timed out/], ['guest.program-failed', /guest execution/], ['snapshot.invalid-offset', /frozen inventory/], ['inventory.missing-owned-edit', /owned edit/]] as const) {
				write(cause);
				assert.match(report(), match);
			}
			for (const injected of [{ call: 3, reason: 'syntax', raw: 'secret-canary' }, { call: 0, reason: 'syntax' }, { call: null, reason: 'schema-policy', detail: 'secret-canary' }]) {
				write('secret-canary', { ...debug, proposalRejections: [injected] });
				assert.equal(retainedDebugEvidence(store, runId, identity.operationId, identity.attemptKey, path), undefined);
				assert.match(report(), /cause unknown/);
				assert.doesNotMatch(report(), /secret-canary/);
			}
		} finally { store.close(); }
	});
	test("rejection history admits only closed context vocabularies and renders fixed tokens", () => {
		const { store, runId } = fixture();
		try {
			const identity = { runId, operationId: 'op_ctx', attemptKey: 'attempt-ctx' };
			const binding = createHash('sha256').update(identity.attemptKey).digest('hex');
			const secret = 'context-canary-never-shown';
			const good = {
				binding,
				checks: [],
				proposalRejections: [
					{ call: 1, reason: 'schema-policy', detail: 'tool-unavailable', offered: 'unknown', remaining: { reads: 8, checks: 3, services: 3 }, size: 'lt-4k' },
					{ call: 3, reason: 'syntax', offered: 'not-offered', remaining: { reads: 0, checks: 0, services: 0 }, size: '32k-128k' },
				],
			};
			const write = (proposalRejections: unknown) => {
				const path = store.retainRunEvidence(runId, 'failure-op_ctx.json', JSON.stringify({
					...identity, vmFailure: 'inventory.unowned-change', untrustedDebugEvidence: { ...good, proposalRejections }, reason: secret,
				}));
				return retainedDebugEvidence(store, runId, identity.operationId, identity.attemptKey, path);
			};
			const report = failureDiagnostic;
			const first = write(good.proposalRejections);
			assert.deepEqual(first, good);
			const path = store.retainRunEvidence(runId, 'failure-op_ctx.json', JSON.stringify({
				...identity, vmFailure: 'inventory.unowned-change', untrustedDebugEvidence: good, reason: secret,
			}));
			const rendered = report(store.dbPath, identity, path);
			assert.match(rendered, /call 1: tool-unavailable \(offered:unknown, remaining:8\/3\/3, size:lt-4k\)/);
			assert.match(rendered, /call 3: syntax \(offered:not-offered, remaining:0\/0\/0, size:32k-128k\)/);
			assert.doesNotMatch(rendered, new RegExp(secret));
			const badItems: Record<string, unknown>[] = [
				{ call: 1, reason: 'syntax', offered: secret },
				{ call: 1, reason: 'syntax', offered: 'maybe' },
				{ call: 1, reason: 'syntax', size: 'huge' },
				{ call: 1, reason: 'syntax', size: 10 },
				{ call: 1, reason: 'syntax', remaining: { reads: 65, checks: 0, services: 0 } },
				{ call: 1, reason: 'syntax', remaining: { reads: 8, checks: 4, services: 0 } },
				{ call: 1, reason: 'syntax', remaining: { reads: 8, checks: 3, services: -1 } },
				{ call: 1, reason: 'syntax', remaining: { reads: 8, checks: 3, services: 1.5 } },
				{ call: 1, reason: 'syntax', remaining: { reads: 8, checks: 3, services: 0, extra: 1 } },
				{ call: 1, reason: 'syntax', remaining: secret },
				{ call: 1, reason: 'syntax', context: { offered: 'offered' } },
			];
			for (const item of badItems) {
				assert.equal(write([item]), undefined, JSON.stringify(item));
			}
		} finally { store.close(); }
	});
	test('rejection history accepts fixed review-report detail only and never echoes injected data', () => {
		const { store, runId } = fixture();
		try {
			const identity = { runId, operationId: 'op_rr', attemptKey: 'attempt-rr' };
			const binding = createHash('sha256').update(identity.attemptKey).digest('hex');
			const expectedItem = { call: 1, reason: 'schema-policy', detail: 'review-report', field: 'attempt or policy binding', offered: 'offered', remaining: { reads: 0, checks: 3, services: 3 }, size: 'lt-4k' };
			const path = store.retainRunEvidence(runId, 'failure-op_rr.json', JSON.stringify({
				...identity, vmFailure: 'proposal.invalid',
				untrustedDebugEvidence: {
					binding, checks: [], proposalRejections: [expectedItem],
				},
			}));
			assert.deepEqual(retainedDebugEvidence(store, runId, identity.operationId, identity.attemptKey, path)?.proposalRejections, [expectedItem]);
			const report = failureDiagnostic(store.dbPath, identity, 'proposal.invalid');
			assert.match(report, /call 1: review-report .*field:attempt or policy binding/);
			for (const bad of [
				[{ call: 1, reason: 'syntax', detail: 'review-report' }],
				[{ call: 1, reason: 'schema-policy', detail: 'review-report-secret' }],
				[{ call: 1, reason: 'schema-policy', detail: 'review-report', extra: 'canary-review-secret' }],
				[{ call: 1, reason: 'schema-policy', detail: 'review-report', field: 'canary-review-secret-field' }],
				[{ call: 1, reason: 'schema-policy', detail: 'tool-unavailable', field: 'JSON' }],
			]) {
				store.retainRunEvidence(runId, 'failure-op_rr.json', JSON.stringify({
					...identity, vmFailure: 'proposal.invalid',
					untrustedDebugEvidence: { binding, checks: [], proposalRejections: bad },
				}));
				assert.equal(retainedDebugEvidence(store, runId, identity.operationId, identity.attemptKey, path), undefined);
				const failed = failureDiagnostic(store.dbPath, identity, 'proposal.invalid');
				assert.doesNotMatch(failed, /review-report|canary-review-secret|review-report-secret/);
			}
		} finally { store.close(); }
	});
	test("a settled operation leaves no run directory and keeps its evidence", () => {
		const { runId, privateRunDir, store } = fixture();
		try {
			const records: Record<string, string> = {};
			const originals: Record<string, Buffer> = {};
			for (const name of ["runtime-settlement-worker.json", "cleanup-worker.json", "failure-op-1.json"]) {
				records[name] = join(privateRunDir, name);
				originals[name] = Buffer.from(`${JSON.stringify({ name })}\n`);
				writeFileSync(records[name], originals[name], { mode: 0o600 });
			}
			const capture = join(privateRunDir, "runtime-capture-worker.ndjson");
			const captureBytes = Buffer.from('{"jsonrpc":"2.0","method":"session/update"}\n{"jsonrpc":"2.0","result":{"stopReason":"end_turn"}}\n');
			writeFileSync(capture, captureBytes, { mode: 0o600 });

			const result: Record<string, unknown> = {
				settlementEvidencePath: records["runtime-settlement-worker.json"],
				cleanupEvidencePath: records["cleanup-worker.json"],
				diagnosticsPath: records["failure-op-1.json"],
				captureRetainedPath: capture,
			};
			finalizeRunDirectory(store, runId, privateRunDir, result);

			assert.equal(existsSync(privateRunDir), false, "a settled operation leaves no run directory");
			for (const name of Object.keys(records)) {
				const retained = String(result[name === "runtime-settlement-worker.json" ? "settlementEvidencePath" : name === "cleanup-worker.json" ? "cleanupEvidencePath" : "diagnosticsPath"]);
				assert.equal(basename(retained), basename(records[name]), "the record keeps its name");
				assert.ok(retained.includes(join("evidence", runId)), "the record names the durable home, not the removed directory");
				assert.equal(existsSync(retained), true, `${name} must survive the removal`);
				assert.deepEqual(readFileSync(retained), originals[name], `${name} must be retained byte-exact`);
				assert.equal(statSync(retained).mode & 0o777, 0o600, "retained evidence stays private");
			}
			// The capture stream is NDJSON read back as written: byte equality is the whole point of copying
			// bytes rather than re-serializing the record.
			const retainedCapture = String(result.captureRetainedPath);
			assert.deepEqual(readFileSync(retainedCapture), captureBytes, "the capture stream must be retained byte-exact");
		} finally { store.close(); }
	});

	test("an already-durable record is not copied onto itself", () => {
		const { runId, privateRunDir, store } = fixture();
		try {
			const durable = store.retainRunEvidence(runId, "failure-op-1.json", "{\"already\":\"retained\"}\n");
			const result: Record<string, unknown> = { diagnosticsPath: durable };
			finalizeRunDirectory(store, runId, privateRunDir, result);
			assert.equal(result.diagnosticsPath, durable, "a path outside the run directory is left alone");
			assert.equal(readFileSync(durable, "utf8"), "{\"already\":\"retained\"}\n");
		} finally { store.close(); }
	});

	test("finalizing an already-removed directory converges", () => {
		const { runId, privateRunDir, store } = fixture();
		try {
			rmSync(privateRunDir, { recursive: true, force: true });
			const result: Record<string, unknown> = { settlementEvidencePath: join(privateRunDir, "runtime-settlement-worker.json") };
			assert.doesNotThrow(() => finalizeRunDirectory(store, runId, privateRunDir, result));
			assert.equal(existsSync(privateRunDir), false);
		} finally { store.close(); }
	});
});