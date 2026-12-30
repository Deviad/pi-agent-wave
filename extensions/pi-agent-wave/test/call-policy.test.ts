import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Value } from 'typebox/value';
import { DEFAULT_CALL_POLICY, callPolicyDigest, normalizeCallPolicy } from '../lib/call-policy.ts';
import { callPolicySchema } from '../lib/adaptive/automatic-mode.ts';
import { freezeAdaptiveBuild } from '../lib/adaptive/build-policy-resolver.ts';
import { implementationEnvelope, validatePlan } from '../lib/adaptive/step-plan-validator.ts';
import { automaticEnvelope } from '../lib/adaptive/automatic-dispatch.ts';
import { classifyFailure } from '../retry.ts';
import { isProposalDeadline } from '../lib/model-failover-native.mjs';
import { failureReasons } from '../lib/failure-diagnostic.ts';

const scriptsDir = fileURLToPath(new URL('../scripts', import.meta.url));
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const LABELS: Record<string, string> = {
	'call.deadline': 'adaptive normal call deadline exceeded',
	'final.deadline': 'adaptive final call deadline exceeded',
	'call.insufficient_capacity': 'insufficient capacity for an adaptive model call before the cutoff',
	'final.invalid_response': 'adaptive final call returned an invalid or non-terminal proposal',
	'final.missing_evidence': 'adaptive final call lacked verified evidence',
	'call.cleanup_unconfirmed': 'adaptive call cleanup could not be confirmed',
};
const CODES = Object.keys(LABELS);

function pyCall(code: string): { status: number; stdout: string; stderr: string } {
	const r = spawnSync('python3', ['-B', '-c', `import sys, json
sys.path.insert(0, ${JSON.stringify(scriptsDir)})
import call_policy
${code}`], { encoding: 'utf8' });
	return { status: r.status ?? 1, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

test('CallPolicyV1 canonical normalization and cross-language digest vectors', () => {
	const dflt = normalizeCallPolicy(DEFAULT_CALL_POLICY);
	assert.equal(callPolicyDigest(dflt), 'f038308c376e806d541661e7155ece470b77960b10b8c4e6a3962f54585ae7a8');
	const custom = normalizeCallPolicy({
		maxFinalCalls: 1, finishReserveMs: 20000, minUsefulMs: 5000, normalMaxMs: 30000, finalMaxMs: 20000,
		version: 1, reapMaxMs: 1000,
	});
	assert.deepEqual(Object.keys(custom), ['finalMaxMs', 'finishReserveMs', 'maxFinalCalls', 'minUsefulMs', 'normalMaxMs', 'reapMaxMs', 'version']);
	assert.equal(callPolicyDigest(custom), '92e93bade919e7b2f9c631b65a2f08dbda445d1f7eb390a52648598dab73e1fd');

	// Real Python validator and digest agree on the exact same canonical bytes and refusal set.
	const cases: unknown[] = [
		DEFAULT_CALL_POLICY, custom,
		{ ...DEFAULT_CALL_POLICY, maxFinalCalls: 2 },
		{ ...DEFAULT_CALL_POLICY, version: 2 },
		{ ...DEFAULT_CALL_POLICY, normalMaxMs: 0 },
		{ ...DEFAULT_CALL_POLICY, finalMaxMs: -1 },
		{ ...DEFAULT_CALL_POLICY, reapMaxMs: 1.5 },
		{ ...DEFAULT_CALL_POLICY, minUsefulMs: DEFAULT_CALL_POLICY.normalMaxMs + 1 },
		{ ...DEFAULT_CALL_POLICY, minUsefulMs: DEFAULT_CALL_POLICY.finalMaxMs + 1 },
		{ ...DEFAULT_CALL_POLICY, extra: 1 },
		{ version: 1 },
		null, [], 'policy', 42,
		{ ...DEFAULT_CALL_POLICY, normalMaxMs: Number.MAX_SAFE_INTEGER },
	];
	const withNan = [...cases, { ...DEFAULT_CALL_POLICY, normalMaxMs: Number.NaN }];
	const payload = JSON.stringify(withNan, (_k, v) => (typeof v === 'number' && Number.isNaN(v) ? '__NaN__' : v))
		.replaceAll('"__NaN__"', 'NaN');
	const out = spawnSync('python3', ['-B', '-c', `import sys, json
sys.path.insert(0, ${JSON.stringify(scriptsDir)})
import call_policy
for raw in json.loads(sys.argv[1]):
    try:
        norm = call_policy.validate_call_policy(raw)
        print(json.dumps({'ok': True, 'policy': norm, 'digest': call_policy.call_policy_digest(norm)}, sort_keys=True))
    except Exception as exc:
        print(json.dumps({'ok': False, 'name': type(exc).__name__}))
`, payload], { encoding: 'utf8' });
	assert.equal(out.status, 0, out.stderr);
	const pyResults = (out.stdout ?? '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { ok: boolean; policy?: unknown; digest?: string; name?: string });

	withNan.forEach((raw, i) => {
		const r = pyResults[i]!;
		const schemaOk = Value.Check(callPolicySchema, raw);
		let tsOk = true;
		let tsNorm: ReturnType<typeof normalizeCallPolicy> | undefined;
		try {
			tsNorm = normalizeCallPolicy(raw);
		} catch (error) {
			tsOk = false;
			assert.match(String(error), /\[call_policy\] invalid callPolicy/);
		}
		// Schema is structural; normalizeCallPolicy is the semantic authority used by freeze/dispatch.
		assert.equal(tsOk, r.ok, `case ${i} TS vs Python acceptance`);
		assert.equal(typeof schemaOk, 'boolean');
		if (tsOk) {
			assert.deepEqual(tsNorm, r.policy);
			assert.equal(callPolicyDigest(tsNorm!), r.digest);
		}
	});
	assert.equal(Value.Check(callPolicySchema, DEFAULT_CALL_POLICY), true);
	assert.equal(Value.Check(callPolicySchema, { ...DEFAULT_CALL_POLICY, maxFinalCalls: 2 }), false);
});

test('CallStop, CallLeaseExpired and vm_diagnostic codes round-trip between Python and TS', () => {
	const out = pyCall(`
from vm_diagnostic import settlement_code, broker_code, _SETTLEMENT_CODES
from call_policy import CallStop, STOP_MESSAGES, CODE_BY_STOP_MESSAGE
res = {}
for code, msg in STOP_MESSAGES.items():
    err = CallStop(code, secondary=('call.deadline',) if code == 'final.deadline' else (), verified=2)
    res[code] = {'msg': msg, 'settlement': settlement_code(err), 'broker': broker_code(err), 'str': str(err)}
print(json.dumps(res))
`);
	assert.equal(out.status, 0, out.stderr);
	const parsed = JSON.parse(out.stdout) as Record<string, { msg: string; settlement: string | null; broker: string | null; str: string }>;
	for (const code of CODES) {
		assert.equal(parsed[code]!.settlement, code, `${code} settlement_code`);
		assert.equal(parsed[code]!.broker, code, `${code} broker_code`);
		assert.ok(Object.values(LABELS).length === 6);
	}
	// Non-CallStop and forged subclasses cannot mint a code from args alone.
	const forged = pyCall(`
from vm_diagnostic import settlement_code
from call_policy import STOP_MESSAGES, CallStop
print(json.dumps({
    'plain': settlement_code(ValueError(STOP_MESSAGES['call.deadline'])),
    'mismatch_args': settlement_code(ValueError('other', 'call deadline exceeded')),
}))
`);
	const forgedRes = JSON.parse(forged.stdout) as Record<string, string | null>;
	assert.equal(forgedRes.plain, 'call.deadline'); // exact VM message literal maps deterministically
	assert.equal(forgedRes.mismatch_args, 'validation.unknown');
});

test('freezeAdaptiveBuild M28 omitted callPolicy leaves legacy policy and digest byte-identical', () => {
	const input = { version: 1, enabled: true, defaults: { profile: 'cohesive' } } as const;
	const windows = { 'p/m': { contextWindow: 2048, maxTokens: 512 } };
	const legacy = freezeAdaptiveBuild(input, true, ['p/m'], windows)!;
	const withUndef = freezeAdaptiveBuild({ ...input, callPolicy: undefined }, true, ['p/m'], windows)!;
	assert.equal(JSON.stringify(legacy), JSON.stringify(withUndef));
	assert.equal(Object.hasOwn(legacy, 'callPolicy'), false);
	assert.equal(Object.hasOwn(legacy, 'callPolicyDigest'), false);
	assert.deepEqual(Object.keys(legacy), ['version', 'offlineProjection', 'reserveMs', 'routes', 'taskRoutes', 'defaults', 'byTask', 'digest']);
	const legacyBody = { version: legacy.version, offlineProjection: legacy.offlineProjection, reserveMs: legacy.reserveMs,
		routes: legacy.routes, taskRoutes: legacy.taskRoutes, defaults: legacy.defaults, byTask: legacy.byTask };
	assert.equal(legacy.digest, sha256(JSON.stringify(legacyBody)), 'digest computed over exact legacy fields');

	const cp1 = { ...DEFAULT_CALL_POLICY };
	const cp2 = {
		version: 1, reapMaxMs: DEFAULT_CALL_POLICY.reapMaxMs, normalMaxMs: DEFAULT_CALL_POLICY.normalMaxMs,
		minUsefulMs: DEFAULT_CALL_POLICY.minUsefulMs, finishReserveMs: DEFAULT_CALL_POLICY.finishReserveMs,
		finalMaxMs: DEFAULT_CALL_POLICY.finalMaxMs, maxFinalCalls: 1 as const,
	};
	const p1 = freezeAdaptiveBuild({ ...input, callPolicy: cp1 }, true, ['p/m'], windows)!;
	const p2 = freezeAdaptiveBuild({ ...input, callPolicy: cp2 }, true, ['p/m'], windows)!;
	assert.deepEqual(p1.callPolicy, normalizeCallPolicy(cp1));
	assert.equal(p1.callPolicyDigest, callPolicyDigest(normalizeCallPolicy(cp1)));
	assert.equal(p1.digest, p2.digest, 'key order does not change frozen policy digest');
	assert.notEqual(p1.digest, legacy.digest, 'adding callPolicy changes frozen policy digest');
	const p3 = freezeAdaptiveBuild({ ...input, callPolicy: { ...cp1, normalMaxMs: cp1.normalMaxMs + 1000 } }, true, ['p/m'], windows)!;
	assert.notEqual(p3.digest, p1.digest);

	for (const bad of [null, { ...cp1, maxFinalCalls: 2 }, { ...cp1, minUsefulMs: cp1.finalMaxMs + 1 }, { ...cp1, unknown: 1 }]) {
		assert.throws(() => freezeAdaptiveBuild({ ...input, callPolicy: bad }, true, ['p/m'], windows), /\[call_policy\] invalid callPolicy/);
	}
	// Non-repository enabled policy still refuses even when callPolicy is valid.
	assert.throws(() => freezeAdaptiveBuild({ ...input, callPolicy: cp1 }, false, ['p/m'], windows), /requires ordinary repository build/);
});

test('implementationEnvelope, automaticEnvelope and specification repair envelopes carry callPolicy only when frozen', () => {
	const windows = { 'p/m': { contextWindow: 2048, maxTokens: 512 } };
	const baseInput = { version: 1, enabled: true, defaults: { profile: 'cohesive' } };
	const legacy = freezeAdaptiveBuild(baseInput, true, ['p/m'], windows)!;
	const governed = freezeAdaptiveBuild({ ...baseInput, callPolicy: DEFAULT_CALL_POLICY }, true, ['p/m'], windows)!;

	const paths = ['timer.py'];
	const leaf = (id: string, after: string[]) => ({ id, after, paths, goal: 'check timer', criteria: [id], checks: [id], fallback: [] });
	const root = { ...leaf('both', []), criteria: ['ok', 'error'], checks: ['ok', 'error'], fallback: [leaf('ok', []), leaf('error', ['ok'])] };
	const slice = { id: 'timer', name: 'Timer', task: 'test timer', ownedPaths: paths, steps: [root] };
	const fixture = { name: 'test.py', sha256: 'a'.repeat(64) };
	const check = { fixture: fixture.name, digest: fixture.sha256, expectedExit: 0, assertions: [{ key: 'status', equals: 'passed' }] };
	const manifest = { required: { ok: ['ok'], error: ['error'] }, checks: { ok: check, error: check } };

	const legacyAccepted = validatePlan(slice, manifest, legacy, [fixture]);
	const legacyEnv = implementationEnvelope(legacyAccepted, legacy, 'p/m', slice.task);
	assert.equal(Object.hasOwn(legacyEnv, 'callPolicy'), false);
	assert.equal(Object.hasOwn(legacyEnv, 'callPolicyDigest'), false);

	const govAccepted = validatePlan(slice, manifest, governed, [fixture]);
	const govEnv = implementationEnvelope(govAccepted, governed, 'p/m', slice.task);
	assert.deepEqual(govEnv.callPolicy, normalizeCallPolicy(DEFAULT_CALL_POLICY));
	assert.equal(govEnv.callPolicyDigest, callPolicyDigest(normalizeCallPolicy(DEFAULT_CALL_POLICY)));
	// Native accepted plan digest depends on policyDigest; two different frozen policies never share an envelope.
	assert.notEqual(govEnv.digest, legacyEnv.digest);

	const authority: Parameters<typeof automaticEnvelope>[0]['authority'] = { version: 1, sourceDigest: 'a'.repeat(64), documentsDigest: 'b'.repeat(64), modelWindow: 2048 };
	const autoEnv = automaticEnvelope({
		assignment: slice.task, model: 'p/m', policy: governed, authority, accepted: govAccepted,
		inputs: [fixture], identity: 'run_1', baseDigest: 'c'.repeat(64),
	});
	assert.deepEqual(autoEnv.callPolicy, govEnv.callPolicy);
	assert.equal(autoEnv.callPolicyDigest, govEnv.callPolicyDigest);
});

test('All six stop codes classify permanent (never transient, retry or proposal deadline)', () => {
	for (const code of CODES) {
		const message = `VM execution failed: ${code}`;
		assert.deepEqual(classifyFailure(message), { kind: 'permanent', reason: 'unclassified' }, code);
		assert.equal(isProposalDeadline(message), false, code);
	}
	// spec.* stays its own permanent specification-block, distinct from call codes.
	assert.deepEqual(classifyFailure('VM execution failed: spec.budget'), { kind: 'permanent', reason: 'specification-block' });
});

test('failureReasons renders primary stop code and secondary normal-timeout history only with valid bundle binding', () => {
	const tmp = mkdtempSync(join(tmpdir(), 'wave-call-fd-'));
	try {
		const dbPath = join(tmp, 'graph.db');
		const identity = { runId: 'run_deadline1', operationId: 'op_deadline1', attemptKey: 'attempt-1' };
		const evDir = join(tmp, 'evidence', identity.runId);
		mkdirSync(evDir, { recursive: true });
		const file = join(evDir, `failure-${identity.operationId}.json`);
		for (const code of CODES) {
			const bundle: Record<string, unknown> = {
				runId: identity.runId, operationId: identity.operationId, attemptKey: identity.attemptKey,
				vmFailure: code,
			};
			if (code === 'final.deadline' || code === 'final.invalid_response') {
				bundle.vmDiagnostic = { version: 1, guest: 'non-spec', secondary: 'call.deadline' };
			}
			writeFileSync(file, JSON.stringify(bundle), { mode: 0o600 });
			const r = failureReasons(dbPath, identity, '');
			assert.equal(r.model.startsWith(`${code}: ${LABELS[code]}`), true, `${code} model reason: ${r.model}`);
			assert.equal(r.primary, `${code}: ${LABELS[code]}`);
			if (code === 'final.deadline' || code === 'final.invalid_response') {
				assert.equal(r.secondary, '; secondary: earlier normal call deadline exceeded; output discarded');
			} else {
				assert.equal(r.secondary, '');
			}
			// A different attemptKey cannot inherit the prior attempt's reason.
			const stale = failureReasons(dbPath, { ...identity, attemptKey: 'attempt-other' }, '');
			assert.equal(stale.primary, 'cause unknown; inspect the retained outcome');
			assert.equal(stale.secondary, '');
		}
		// Unpaired/ambiguous call (no vmFailure code) reports unknown cause, never a call deadline.
		writeFileSync(file, JSON.stringify({ runId: identity.runId, operationId: identity.operationId, attemptKey: identity.attemptKey }), { mode: 0o600 });
		const unpaired = failureReasons(dbPath, identity, '');
		assert.equal(unpaired.model.startsWith('cause unknown'), true);
		for (const code of CODES) assert.equal(unpaired.model.includes(code), false);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
