import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';
import {
	freezeSpecRecoveryPolicy, validateSpecRecoveryPolicy, RECIPE_LIMIT_DESCRIPTION, SPEC_RECIPE_LIMITS,
	validateSpecIssue, buildCapacityIssue, executionBudgetIssue, type SpecCapacityIssue,
} from '../lib/implementation-spec/limits.ts';
import {
	designFields, recipeSchema, decodeRecipe, checkRecipeSemantics,
} from '../lib/implementation-spec/contract.ts';
import { measureSpecProposal, type CapacityMeasurement } from '../lib/implementation-spec/capacity.ts';
import {
	admitSpecExploration, claimRecoveryCorrection, type RecoveryClaimExtra,
} from '../lib/implementation-spec/correction.ts';
import { canonical, runtimeDigest } from '../lib/runtime-results.ts';
import { makeAdaptiveSpec, overflowAdaptiveProposal, toolPolicyFor } from './support/spec-recovery-fixture.ts';

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
const cloneMut = <T,>(value: T): Mutable<T> => structuredClone(value) as Mutable<T>;

const SCRIPTS_DIR = fileURLToPath(new URL('../scripts', import.meta.url));
const VM_TOOLS_PATH = join(SCRIPTS_DIR, 'vm-tools.mjs');
const { toolsFor } = createRequire(import.meta.url)(VM_TOOLS_PATH) as {
	toolsFor: (policy: Record<string, unknown>) => Array<{ name: string; description: string; parameters: TSchema }>;
};
function schemaProp(schema: TSchema, key: string): unknown {
	return (schema as Record<string, unknown>)[key];
}
function makeOverflow(f: ReturnType<typeof makeAdaptiveSpec>, marker?: string) {
	return cloneMut(overflowAdaptiveProposal(f, marker));
}
const CLAIM_BRIDGE_PATH = join(SCRIPTS_DIR, 'spec-correction-claim.mjs');

const GOOD_BUDGET = { calls: 2, tokens: 10000, requiredTokens: 1000, remainingMs: 60000, requiredMs: 25000 };

// Python transport driver: exercises native toolCall blocks and JSON text blocks through
// vm_proposal.decode and captures Rejection fields without printing any recipe content on success.
const PYTHON_DECODE_SCRIPT = [
	'import sys, json, time',
	'sys.path.insert(0, sys.argv[1])',
	'import vm_proposal',
	'p = json.loads(sys.stdin.read())',
	'args = p["args"]',
	'results = []',
	'for native in (True, False):',
	'    if native:',
	'        msg = {"content": [{"type": "toolCall", "id": "c1", "name": "submit_plan", "arguments": args, "rawArguments": json.dumps(args)}], "stopReason": "toolUse"}',
	'    else:',
	'        msg = {"content": [{"type": "text", "text": json.dumps({"name": "submit_plan", "arguments": args})}], "stopReason": "stop"}',
	'    try:',
	'        val = vm_proposal.decode({"schemaNode": p["node"]}, time.monotonic() + 60, p["policy"], msg, native)',
	'        results.append({"ok": True, "value": val})',
	'    except vm_proposal.Rejection as e:',
	'        results.append({"ok": False, "reason": e.reason, "specCode": e.spec_code, "unitId": e.unit_id, "issues": e.issues, "omitted": e.omitted, "hasDraft": e.draft is not None, "draft": e.draft, "strError": str(e), "reprError": repr(e), "issuesJson": json.dumps(e.issues)})',
	'print(json.dumps(results))',
].join('\n');

type PyRejection = {
	ok: false; reason: string; specCode: string | null; unitId: string | null;
	issues: SpecCapacityIssue[] | null; omitted: number; hasDraft: boolean;
	draft: { unaffectedCanonical: Record<string, string>; affectedUnitIds: string[] } | null;
	strError: string; reprError: string; issuesJson: string;
};

function runPythonDecode(policy: Record<string, unknown>, args: unknown): [PyRejection, PyRejection] {
	const res = spawnSync('python3', ['-c', PYTHON_DECODE_SCRIPT, SCRIPTS_DIR], {
		input: JSON.stringify({ args, policy, node: process.execPath }),
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	});
	assert.equal(res.status, 0, `python decode stderr: ${res.stderr}`);
	const parsed = JSON.parse(res.stdout) as Array<PyRejection | { ok: true; value: unknown }>;
	assert.equal(parsed.length, 2);
	assert.equal(parsed[0]?.ok, false, `native decode must reject overflow: ${JSON.stringify(parsed[0])}`);
	assert.equal(parsed[1]?.ok, false, 'JSON decode must reject overflow');
	return [parsed[0] as PyRejection, parsed[1] as PyRejection];
}

function makeTempDir(t: { after: (fn: () => void) => void }, label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `wave-${label}-`));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function submitParameters(policy: Record<string, unknown>): TSchema {
	const submit = toolsFor(policy).find(tool => tool.name === 'submit_plan');
	assert.ok(submit, 'submit_plan tool exists');
	return submit.parameters;
}

function measureAdaptive(f: ReturnType<typeof makeAdaptiveSpec>, args: unknown): CapacityMeasurement {
	const pol = toolPolicyFor(f.workflow);
	return measureSpecProposal(args, { parameters: submitParameters(pol), policy: pol, ledger: f.ledger });
}

function asCapacity(m: CapacityMeasurement): Extract<CapacityMeasurement, { kind: 'capacity' }> {
	if (m.kind !== 'capacity') throw new Error(`expected capacity measurement, got ${m.kind}`);
	return m;
}

function asBlocked(m: CapacityMeasurement): Extract<CapacityMeasurement, { kind: 'capacity-blocked' }> {
	if (m.kind !== 'capacity-blocked') throw new Error(`expected capacity-blocked measurement, got ${m.kind}`);
	return m;
}

function runVmTools(policy: Record<string, unknown>, args: unknown) {
	const res = spawnSync(process.execPath, [VM_TOOLS_PATH], {
		input: JSON.stringify({ policy, call: { name: 'submit_plan', arguments: args } }),
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	});
	assert.equal(res.status, 0, `vm-tools stderr: ${res.stderr}`);
	return { stdout: res.stdout, stderr: res.stderr, body: JSON.parse(res.stdout) as Record<string, unknown> };
}

function runBridge(input: Record<string, unknown>): Record<string, unknown> {
	const res = spawnSync(process.execPath, [CLAIM_BRIDGE_PATH], {
		input: JSON.stringify(input),
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	});
	assert.equal(res.status, 0, `bridge stderr: ${res.stderr}`);
	return JSON.parse(res.stdout) as Record<string, unknown>;
}

test('FR-1 recipe limits and RECIPE_LIMIT_DESCRIPTION match schema and keep outer envelope bounds separate', () => {
	assert.deepEqual({ ...SPEC_RECIPE_LIMITS }, { version: 1, stringBytes: 1024, recipeBytes: 8192, listItems: 32 });
	assert.ok(Object.isFrozen(SPEC_RECIPE_LIMITS));

	assert.equal(schemaProp(recipeSchema.properties.steps.items.properties.detail, 'maxLength'), 1024);
	assert.equal(schemaProp(recipeSchema.properties.exclusions.items, 'maxLength'), 1024);
	assert.equal(schemaProp(recipeSchema.properties.artifacts.items.properties.path, 'maxLength'), 1024);
	assert.equal(schemaProp(recipeSchema.properties.cases.items.properties.input, 'maxLength'), 1024);
	assert.equal(schemaProp(recipeSchema.properties.obligations, 'maxItems'), 32);
	assert.equal(schemaProp(recipeSchema.properties.steps, 'maxItems'), 32);
	assert.equal(schemaProp(recipeSchema.properties.decisions, 'maxItems'), 32);
	assert.equal(schemaProp(recipeSchema.properties.cases, 'maxItems'), 32);
	assert.equal(schemaProp(recipeSchema.properties.exclusions, 'maxItems'), 32);
	assert.equal(schemaProp(recipeSchema.properties.done.properties.proofRefs, 'maxItems'), 32);

	// Outer plan envelope bounds are not indiscriminately collapsed to recipe limits.
	assert.equal(schemaProp(designFields.units, 'maxItems'), undefined);
	assert.equal(schemaProp(designFields.units.items.properties.goal, 'maxLength'), 8192);
	assert.equal(schemaProp(designFields.units.items.properties.after, 'maxItems'), undefined);

	// Base schema has no description so policies without frozen specRecovery stay byte-exact.
	assert.equal(schemaProp(recipeSchema, 'description'), undefined);
	assert.match(RECIPE_LIMIT_DESCRIPTION, /1024 UTF-8 bytes/);
	assert.match(RECIPE_LIMIT_DESCRIPTION, /8192 canonical UTF-8 bytes/);
	assert.match(RECIPE_LIMIT_DESCRIPTION, /32 entries per bounded\s+recipe list/);
	assert.match(RECIPE_LIMIT_DESCRIPTION, /apply to each recipe separately, never to the whole plan envelope/);
});

test('FR-1 freezeSpecRecoveryPolicy and validateSpecRecoveryPolicy round-trip, determinism and strict rejection', () => {
	for (const modelLimits of [null, { contextWindow: 200000, maxTokens: 8192 }]) {
		const frozen = freezeSpecRecoveryPolicy(modelLimits);
		assert.equal(frozen.version, 1);
		assert.deepEqual(frozen.limits, { version: 1, stringBytes: 1024, recipeBytes: 8192, listItems: 32 });
		assert.deepEqual(frozen.modelLimits, modelLimits);
		assert.deepEqual(validateSpecRecoveryPolicy(frozen), frozen);
		assert.equal(freezeSpecRecoveryPolicy(modelLimits).digest, frozen.digest);
	}
	assert.deepEqual(freezeSpecRecoveryPolicy().modelLimits, null);
	const ml = { contextWindow: 200000, maxTokens: 8192 };
	assert.equal(freezeSpecRecoveryPolicy(ml).digest,
		runtimeDigest({ version: 1, limits: { ...SPEC_RECIPE_LIMITS }, modelLimits: ml }));
	assert.notEqual(freezeSpecRecoveryPolicy(null).digest, freezeSpecRecoveryPolicy(ml).digest);

	const base = freezeSpecRecoveryPolicy(ml);
	const withDigest = (body: Record<string, unknown>) => ({ ...body, digest: runtimeDigest(body) });
	const baseBody = () => ({ version: 1, limits: { ...SPEC_RECIPE_LIMITS }, modelLimits: { ...ml } });

	const tamperedLimits: Array<[string, number]> = [
		['stringBytes', 2048], ['recipeBytes', 4096], ['listItems', 64],
	];
	for (const [key, val] of tamperedLimits) {
		const candidate = cloneMut(base) as unknown as Record<string, unknown>;
		(candidate.limits as Record<string, unknown>)[key] = val;
		assert.equal(candidate.digest, base.digest, 'keeps original digest while limits are tampered');
		assert.equal(validateSpecRecoveryPolicy(candidate), null, `tampered limits.${key} rejected`);
	}

	const missingModelLimits = { version: 1, limits: base.limits, digest: base.digest };
	const missingLimitsKey = { version: 1, limits: { version: 1, stringBytes: 1024, recipeBytes: 8192 }, modelLimits: base.modelLimits };
	const invalid: unknown[] = [
		{ ...base, version: 2 },
		{ ...base, digest: 'g'.repeat(64) },
		{ ...base, digest: 'A'.repeat(64) },
		{ ...base, digest: 'abcd' },
		{ ...base, extra: true },
		{ ...base, modelLimits: undefined },
		{ version: 1, limits: base.limits, modelLimits: base.modelLimits }, // missing digest
		missingModelLimits, // missing modelLimits
		missingLimitsKey, // missing limits key
		{ ...base, limits: { ...base.limits, extra: 1 } },
		// Recompute digest so validModelLimits itself (not only digest mismatch) must reject:
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 0, maxTokens: 8192 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 200000, maxTokens: 0 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: -10, maxTokens: 8192 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 200000, maxTokens: -1 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 100.5, maxTokens: 8192 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 200000, maxTokens: 8192.25 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 100000001, maxTokens: 8192 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 200000, maxTokens: 100000001 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 200000, maxTokens: 8192, extra: 1 } }),
		withDigest({ ...baseBody(), modelLimits: { contextWindow: 200000 } }),
		withDigest({ ...baseBody(), modelLimits: 'x' }),
	];
	for (const value of invalid) {
		assert.equal(validateSpecRecoveryPolicy(value), null, `must reject ${JSON.stringify(value)}`);
	}
	const maxLimits = { contextWindow: 100000000, maxTokens: 100000000 };
	assert.deepEqual(validateSpecRecoveryPolicy(freezeSpecRecoveryPolicy(maxLimits)), freezeSpecRecoveryPolicy(maxLimits));
});

test('FR-1 toolsFor submit_plan advertises recipe limits only under specRecovery across adaptive v2, ordinary and marked v1', (t) => {
	const dir = makeTempDir(t, 'tools-desc');
	const f = makeAdaptiveSpec(dir);
	const policy = freezeSpecRecoveryPolicy({ contextWindow: 200000, maxTokens: 8192 });
	const policies: Record<string, unknown>[] = [
		toolPolicyFor(f.workflow),
		{ node: 'thinker_plan', readOnly: true, implementationSpecVersion: 1, specificationSource: f.sourceText, specRecovery: policy },
		{ node: 'thinker_plan', readOnly: true, adaptive: { maxDepth: 1, maxSteps: 4, maxProviderCalls: 4, implementationSpecVersion: 1 }, specRecovery: policy },
	];
	for (const pol of policies) {
		const submit = toolsFor(pol).find(tool => tool.name === 'submit_plan');
		assert.ok(submit);
		assert.ok(submit.description.includes(RECIPE_LIMIT_DESCRIPTION), `limits description present for ${JSON.stringify(Object.keys(pol))}`);
		assert.match(submit.description, /1024 UTF-8 bytes/);

		const legacy = { ...pol };
		delete legacy.specRecovery;
		const legacySubmit = toolsFor(legacy).find(tool => tool.name === 'submit_plan');
		assert.ok(legacySubmit);
		assert.ok(!legacySubmit.description.includes(RECIPE_LIMIT_DESCRIPTION), 'unmarked policy omits limits description');
		assert.ok(!legacySubmit.description.includes('1024 UTF-8 bytes'), 'unmarked policy omits byte limit note');
	}
});

test('FR-1 admitSpecExploration enforces exact time, call and byte transition points without guessing token headroom', (t) => {
	const R = {
		finalReserveMs: 20000, correctionReserveMs: 20000, settlementMarginMs: 5000,
		explorationReserveMs: 10000, finalProposalBytes: 65536, correctionOverheadBytes: 131072,
		explorationOverheadBytes: 32768,
	};
	const base = {
		remainingMs: 60000, remainingCalls: 3, requestBytes: 0, correctionUsed: false, ...R,
	};

	// Defaults match the explicit reserves.
	assert.equal(admitSpecExploration({ remainingMs: 25000, remainingCalls: 1, requestBytes: 0, correctionUsed: false }).canSubmitFinal, true);
	assert.equal(admitSpecExploration({ remainingMs: 24999, remainingCalls: 1, requestBytes: 0, correctionUsed: false }).canSubmitFinal, false);

	// canSubmitFinal: finalMs + settleMs = 25000 ms; remainingCalls >= 1; requestBytes + finalBytes <= inputBudgetBytes.
	assert.equal(admitSpecExploration({ ...base, remainingMs: 20000 + 5000, remainingCalls: 1 }).canSubmitFinal, true);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 20000 + 5000 - 1, remainingCalls: 1 }).canSubmitFinal, false);
	assert.equal(admitSpecExploration({ ...base, remainingCalls: 1 }).canSubmitFinal, true);
	assert.equal(admitSpecExploration({ ...base, remainingCalls: 0 }).canSubmitFinal, false);
	const finalByteEdge = 100000 - 65536;
	assert.equal(admitSpecExploration({ ...base, inputBudgetBytes: 100000, requestBytes: finalByteEdge }).canSubmitFinal, true);
	assert.equal(admitSpecExploration({ ...base, inputBudgetBytes: 100000, requestBytes: finalByteEdge + 1 }).canSubmitFinal, false);

	// canCorrect: finalMs + repairMs + settleMs = 45000 ms; remainingCalls >= 2; repair byte budget; not correctionUsed.
	assert.equal(admitSpecExploration({ ...base, remainingMs: 45000, remainingCalls: 2 }).canCorrect, true);
	const beforeRepair = admitSpecExploration({ ...base, remainingMs: 44999, remainingCalls: 2 });
	assert.equal(beforeRepair.canSubmitFinal, true);
	assert.equal(beforeRepair.canCorrect, false);
	assert.equal(admitSpecExploration({ ...base, remainingMs: 60000, remainingCalls: 1 }).canCorrect, false);
	const repairBudget = 65536 + 131072;
	assert.equal(admitSpecExploration({ ...base, inputBudgetBytes: repairBudget, requestBytes: 0 }).canCorrect, true);
	const overRepairBytes = admitSpecExploration({ ...base, inputBudgetBytes: repairBudget, requestBytes: 1 });
	assert.equal(overRepairBytes.canCorrect, false);
	assert.equal(overRepairBytes.canSubmitFinal, true);
	const used = admitSpecExploration({ ...base, remainingMs: 60000, remainingCalls: 5, correctionUsed: true });
	assert.equal(used.canSubmitFinal, true);
	assert.equal(used.canCorrect, false);
	assert.equal(used.allowExploration, false);
	assert.equal(used.reason, 'correction-exhausted');

	// allowExploration: canCorrect plus exploreMs (total 55000 ms), remainingCalls >= 3 and explore byte budget.
	const exploreBudget = 65536 + 131072 + 32768;
	assert.equal(admitSpecExploration({ ...base, remainingMs: 20000 + 20000 + 5000 + 10000, remainingCalls: 3, inputBudgetBytes: exploreBudget }).allowExploration, true);
	const beforeExplore = admitSpecExploration({ ...base, remainingMs: 55000 - 1, remainingCalls: 3, inputBudgetBytes: exploreBudget });
	assert.equal(beforeExplore.canCorrect, true);
	assert.equal(beforeExplore.allowExploration, false);
	assert.equal(beforeExplore.reason, 'reduced-headroom');
	const callsTwo = admitSpecExploration({ ...base, remainingMs: 60000, remainingCalls: 2, inputBudgetBytes: exploreBudget });
	assert.equal(callsTwo.canCorrect, true);
	assert.equal(callsTwo.allowExploration, false);
	const overExploreBytes = admitSpecExploration({ ...base, remainingMs: 60000, remainingCalls: 3, inputBudgetBytes: exploreBudget, requestBytes: 1 });
	assert.equal(overExploreBytes.canCorrect, true);
	assert.equal(overExploreBytes.allowExploration, false);

	// Headroom reporting: tokens always 'unknown', requestBytesRemaining exact when inputBudgetBytes is set.
	assert.equal(admitSpecExploration(base).headroom.requestBytesRemaining, 'unknown');
	assert.equal(admitSpecExploration(base).headroom.tokens, 'unknown');
	const withBytes = admitSpecExploration({ ...base, inputBudgetBytes: 200000, requestBytes: 12345, modelLimits: { contextWindow: 200000, maxTokens: 8192 } });
	assert.equal(withBytes.headroom.requestBytesRemaining, 200000 - 12345);
	assert.equal(withBytes.headroom.tokens, 'unknown');

	// Non-finite and negative inputs deny final submission (and therefore correction/exploration).
	for (const bad of [
		{ remainingMs: NaN }, { remainingMs: Infinity }, { remainingMs: -1 },
		{ requestBytes: NaN }, { requestBytes: Infinity }, { requestBytes: -1 },
		{ remainingCalls: -1 }, { remainingCalls: 1.5 }, { inputBudgetBytes: 0 },
	]) {
		const out = admitSpecExploration({ ...base, ...bad });
		assert.equal(out.canSubmitFinal, false, `canSubmitFinal must be false for ${JSON.stringify(bad)}`);
		assert.equal(out.canCorrect, false);
		assert.equal(out.allowExploration, false);
	}

	// Bridge admission path agrees on a serializable boundary case.
	const bridged = runBridge({ op: 'admit', admission: { ...base, remainingMs: 25000, remainingCalls: 1 } });
	assert.equal(bridged.canSubmitFinal, true);
	assert.equal(bridged.canCorrect, false);
});

test('FR-2 vm-tools.mjs string_bytes boundaries measure decoded UTF-8 bytes not chars or raw JSON', (t) => {
	const dir = makeTempDir(t, 'str-bytes');
	const f = makeAdaptiveSpec(dir);
	const pol = toolPolicyFor(f.workflow);

	for (const len of [1023, 1024]) {
		const value = 'x'.repeat(len);
		const p = makeOverflow(f, value);
		assert.equal(measureAdaptive(f, p).kind, 'none', `${len}-byte string must pass size measurement`);
		decodeRecipe(p.units[1]!.recipe);
		const vm = runVmTools(pol, p);
		assert.equal(vm.body.rejected, undefined, `vm-tools accepts ${len}-byte string: ${vm.stdout}`);
		const answer = JSON.parse(String(vm.body.answer)) as { units: Array<{ recipe: { steps: Array<{ detail: string }> } }> };
		assert.equal(answer.units[1]!.recipe.steps[0]!.detail, value);
	}

	const cases: Array<[string, number]> = [
		['x'.repeat(1025), 1025],
		['é'.repeat(513), 1026], // 513 JS chars, 1026 UTF-8 bytes -> byte measurement, not char count
		['😀'.repeat(257), 1028], // 257 code points / 514 UTF-16 code units, 1028 UTF-8 bytes
		['\\"'.repeat(600), 1200], // backslash+quote repeated: decoded UTF-8 bytes = 1200, raw JSON is much longer
	];
	for (const [value, expectedBytes] of cases) {
		assert.equal(Buffer.byteLength(value, 'utf8'), expectedBytes);
		const p = makeOverflow(f, value);
		const m = asCapacity(measureAdaptive(f, p));
		const issue = m.issue;
		assert.equal(issue.code, 'SPEC_CAPACITY');
		assert.equal(issue.kind, 'string_bytes');
		assert.equal(issue.actual, expectedBytes);
		assert.equal(issue.limit, 1024);
		assert.equal(issue.measure, 'utf8_bytes');
		assert.equal(issue.version, 1);
		assert.equal(issue.correctable, true);
		assert.equal(issue.unitId, 'timer-green');
		assert.ok(issue.field.endsWith('steps[0].detail'), `field ${issue.field} ends in steps[0].detail`);
		assert.equal(issue.field, 'units[1].recipe.steps[0].detail');
		assert.deepEqual(m.issues[0], issue);
		// Prove measurement is on decoded string UTF-8 bytes, never raw JSON (JSON escapes \\ and " doubling length):
		if (value.startsWith('\\"')) {
			const rawJsonBytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
			assert.equal(rawJsonBytes, 2 * expectedBytes + 2);
			assert.ok(rawJsonBytes > issue.actual * 2 - 2, 'raw JSON token twice as long as measured UTF-8 bytes');
		}

		const vm = runVmTools(pol, p);
		assert.equal(vm.body.rejected, 'schema-policy');
		assert.equal(vm.body.specCode, 'SPEC_CAPACITY');
		assert.equal(vm.body.unitId, 'timer-green');
		assert.deepEqual(vm.body.issues, m.issues);
		assert.equal(vm.body.omitted, m.omitted);
		assert.deepEqual(vm.body.draft, m.draft);
	}
});

test('FR-2 recipe_bytes boundary measures canonical recipe bytes and accepts exactly 8192', (t) => {
	const dir = makeTempDir(t, 'recipe-bytes');
	const f = makeAdaptiveSpec(dir);
	const pol = toolPolicyFor(f.workflow);

	function recipeAtCanonicalSize(target: number) {
		const p = cloneMut(f.proposal);
		const r = p.units[1]!.recipe;
		r.steps = Array.from({ length: 12 }, (_, i) => ({ op: 'define' as const, target: i % 2, detail: 'd' }));
		const base = Buffer.byteLength(canonical(r), 'utf8');
		let rem = target - base;
		assert.ok(rem >= 0, `base canonical size ${base} must be <= ${target}`);
		for (const st of r.steps) {
			const cur = Buffer.byteLength(st.detail, 'utf8');
			const add = Math.min(1024 - cur, rem);
			st.detail += 'x'.repeat(add);
			rem -= add;
		}
		assert.equal(rem, 0, 'padding fully distributed');
		assert.equal(Buffer.byteLength(canonical(r), 'utf8'), target);
		// Only recipe_bytes can overflow: schema shape, string limits, list limits and semantics all hold.
		assert.equal(Value.Check(recipeSchema, r), true);
		checkRecipeSemantics(r);
		for (const st of r.steps) assert.ok(Buffer.byteLength(st.detail, 'utf8') <= 1024);
		assert.ok(r.steps.length <= 32);
		return { p, r };
	}

	for (const target of [8191, 8192]) {
		const { p, r } = recipeAtCanonicalSize(target);
		decodeRecipe(r); // exact boundary is accepted by decodeRecipe
		assert.equal(measureAdaptive(f, p).kind, 'none', `canonical ${target} bytes must not emit recipe_bytes issue`);
		const vm = runVmTools(pol, p);
		assert.equal(vm.body.rejected, undefined, `vm-tools accepts canonical ${target}: ${vm.stdout}`);
	}

	const { p: over, r: overR } = recipeAtCanonicalSize(8193);
	const m = asCapacity(measureAdaptive(f, over));
	assert.equal(m.issues.length, 1, 'only recipe_bytes overflows at 8193 canonical bytes');
	const issue = m.issue;
	assert.equal(issue.kind, 'recipe_bytes');
	assert.equal(issue.limit, 8192);
	assert.equal(issue.measure, 'canonical_bytes');
	assert.equal(issue.actual, 8193);
	assert.equal(issue.actual, Buffer.byteLength(canonical(overR), 'utf8'));
	assert.equal(issue.code, 'SPEC_CAPACITY');
	assert.equal(issue.version, 1);
	assert.equal(issue.correctable, true);
	assert.equal(issue.unitId, 'timer-green');
	const vm = runVmTools(pol, over);
	assert.equal(vm.body.specCode, 'SPEC_CAPACITY');
	assert.deepEqual(vm.body.issues, m.issues);

	// ~900-byte detail strings across enough steps stay individually <=1024 and semantically valid while recipe >8192.
	const many = cloneMut(f.proposal);
	const mr = many.units[1]!.recipe;
	mr.steps = Array.from({ length: 12 }, (_, i) => ({ op: 'define' as const, target: i % 2, detail: 'd'.repeat(900 + i) }));
	assert.equal(Value.Check(recipeSchema, mr), true);
	checkRecipeSemantics(mr);
	const canonicalBytes = Buffer.byteLength(canonical(mr), 'utf8');
	assert.ok(canonicalBytes > 8192);
	assert.throws(() => decodeRecipe(mr), /SPEC_CAPACITY/);
	const mm = asCapacity(measureAdaptive(f, many));
	const rbIssues = mm.issues.filter(i => i.kind === 'recipe_bytes');
	assert.equal(rbIssues.length, 1);
	assert.equal(rbIssues[0]!.limit, 8192);
	assert.equal(rbIssues[0]!.measure, 'canonical_bytes');
	assert.equal(rbIssues[0]!.actual, canonicalBytes);
});

test('FR-2 list_count boundary on exclusions accepts 31/32 and rejects 33', (t) => {
	const dir = makeTempDir(t, 'list-count');
	const f = makeAdaptiveSpec(dir);
	const pol = toolPolicyFor(f.workflow);

	for (const count of [31, 32]) {
		const p = cloneMut(f.proposal);
		p.units[1]!.recipe.exclusions = Array.from({ length: count }, (_, i) => `exclusion-distinct-${i}`);
		assert.equal(new Set(p.units[1]!.recipe.exclusions).size, count);
		decodeRecipe(p.units[1]!.recipe); // schema (maxItems 32) and semantics accept 31 and 32
		assert.equal(measureAdaptive(f, p).kind, 'none', `${count} exclusions emit zero size issues`);

		// Keep exclusions in overflowFields via an overflowing item so probe substitutes exclusions from facts;
		// list_count on the 31/32-item original list must NOT be flagged while string_bytes on item 0 IS measured.
		const withOverflow = cloneMut(p);
		withOverflow.units[1]!.recipe.exclusions[0] = 'x'.repeat(1025);
		const m = asCapacity(measureAdaptive(f, withOverflow));
		assert.equal(m.issues.some(i => i.kind === 'list_count'), false, `no list_count issue for ${count} items`);
		assert.ok(m.issues.some(i => i.kind === 'string_bytes' && i.actual === 1025), 'string_bytes on exclusions[0] still measured');
	}

	const p33 = cloneMut(f.proposal);
	p33.units[1]!.recipe.exclusions = Array.from({ length: 33 }, (_, i) => `exclusion-distinct-${i}`);
	assert.equal(new Set(p33.units[1]!.recipe.exclusions).size, 33);
	const m = asCapacity(measureAdaptive(f, p33));
	const listIssues = m.issues.filter(i => i.kind === 'list_count');
	assert.equal(listIssues.length, 1);
	const li = listIssues[0]!;
	assert.equal(li.code, 'SPEC_CAPACITY');
	assert.equal(li.kind, 'list_count');
	assert.equal(li.actual, 33);
	assert.equal(li.limit, 32);
	assert.equal(li.measure, 'count');
	assert.equal(li.version, 1);
	assert.equal(li.correctable, true);
	assert.equal(li.unitId, 'timer-green');
	assert.ok(li.field.endsWith('exclusions'));

	const vm = runVmTools(pol, p33);
	assert.equal(vm.body.specCode, 'SPEC_CAPACITY');
	const vmLists = (vm.body.issues as SpecCapacityIssue[]).filter(i => i.kind === 'list_count');
	assert.deepEqual(vmLists, listIssues);
});

test('FR-2 Python vm_proposal native and JSON transports match vm-tools.mjs SPEC_CAPACITY diagnostics and draft', (t) => {
	const dir = makeTempDir(t, 'py-parity');
	const f = makeAdaptiveSpec(dir);
	const pol = toolPolicyFor(f.workflow);
	const overflow = makeOverflow(f);

	const vm = runVmTools(pol, overflow);
	assert.equal(vm.body.specCode, 'SPEC_CAPACITY');
	const [nativeRes, jsonRes] = runPythonDecode(pol, overflow);

	assert.equal(nativeRes.reason, 'schema-policy');
	assert.equal(jsonRes.reason, 'schema-policy');
	assert.equal(nativeRes.specCode, 'SPEC_CAPACITY');
	assert.equal(jsonRes.specCode, 'SPEC_CAPACITY');
	assert.deepEqual(nativeRes.issues, jsonRes.issues, 'native and JSON transports produce identical issues');
	assert.deepEqual(nativeRes.issues, vm.body.issues, 'Python issues identical to vm-tools.mjs issues');
	assert.equal(nativeRes.omitted, jsonRes.omitted);
	assert.equal(nativeRes.omitted, vm.body.omitted);
	assert.equal(nativeRes.hasDraft, true);
	assert.equal(jsonRes.hasDraft, true);
	assert.deepEqual(nativeRes.draft, jsonRes.draft);
	assert.deepEqual(nativeRes.draft, vm.body.draft);

	assert.ok(nativeRes.draft !== null);
	assert.ok(Object.hasOwn(nativeRes.draft.unaffectedCanonical, 'timer-red'), 'unaffectedCanonical has timer-red');
	assert.ok(!Object.hasOwn(nativeRes.draft.unaffectedCanonical, 'timer-green'), 'unaffectedCanonical excludes overflowing timer-green');
	assert.deepEqual(Object.keys(nativeRes.draft.unaffectedCanonical), ['timer-red']);
	const canonicalRed = nativeRes.draft.unaffectedCanonical['timer-red']!;
	assert.ok(typeof canonicalRed === 'string' && canonicalRed.includes('timer-red'));
	assert.ok(!canonicalRed.includes('ééé'), 'unaffected sibling canonical data never embeds overflow marker');
});

test('FR-2 validateSpecIssue and Python validate_spec_issue reject contradictory and unsafe issues identically', () => {
	const base = buildCapacityIssue('string_bytes', 'timer-green', 'units[1].recipe.steps[0].detail', 1200);
	assert.deepEqual(validateSpecIssue(base), base);
	const execIssue = executionBudgetIssue('timer-green', 'budget.calls', 5, 2);
	assert.ok(execIssue !== null);

	const badItems: Record<string, unknown>[] = [
		{ ...base, version: 2 },
		{ ...base, version: true },
		{ ...base, kind: 'mystery_kind' },
		{ ...base, code: 'SPEC_FAKE' },
		{ ...base, code: 'SPEC_AUTHORITY_CONFLICT' },
		{ ...base, limit: 999 },
		{ ...base, limit: -1 },
		{ ...base, actual: 1024 }, // actual <= limit contradiction
		{ ...base, actual: 500 },
		{ ...base, actual: -5 },
		{ ...base, measure: 'count' }, // contradictory unit for string_bytes
		{ ...base, correctable: 'true' },
		{ ...base, kind: 'execution_budget', measure: 'budget_units', limit: 10, actual: 20, correctable: true },
		{ ...base, kind: 'execution_budget', measure: 'utf8_bytes', limit: 10, actual: 20, correctable: false },
		{ ...base, field: 'recipe.__proto__[0]' },
		{ ...base, field: 'recipe; DROP TABLE' },
		{ ...base, field: 'recipe.steps[99].detail' },
		{ ...base, field: 'recipe.steps[32].detail' },
		{ ...base, field: 'recipe.evilSegment' },
		{ ...base, field: '' },
		{ ...base, field: `recipe.steps[0].${'x'.repeat(250)}` },
		{ ...base, unitId: 'bad unit' },
		{ ...base, unitId: 'unit sk-ant-secret' },
		{ ...base, unitId: 'x'.repeat(200) },
		{ ...base, extra: 1 },
		{ ...base, measure: undefined }, // key still present -> extra/undefined value mismatch caught below
	];
	// Build missing-key variants with genuinely absent keys:
	const withoutMeasure: Record<string, unknown> = { ...base };
	delete withoutMeasure.measure;
	const withoutActual: Record<string, unknown> = { ...base };
	delete withoutActual.actual;
	const missingKeys = [withoutMeasure, withoutActual];
	badItems.pop(); // drop the undefined-measure duplicate, replace with true missing-key checks

	const goodItems: unknown[] = [
		base,
		{ ...base, unitId: 'plan' }, // 'plan' IS a valid unitId
		{ ...base, correctable: false }, // display-only valid issue with correctable false
		{ ...base, field: 'recipe.steps[31].detail', unitId: 'plan' },
		execIssue,
	];
	const allItems = [...badItems, ...missingKeys, ...goodItems];
	const expectedGoodStart = badItems.length + missingKeys.length;

	const py = [
		'import sys, json',
		'sys.path.insert(0, sys.argv[1])',
		'from vm_proposal import validate_spec_issue',
		'items = json.loads(sys.stdin.read())',
		'print(json.dumps([validate_spec_issue(x) for x in items]))',
	].join('\n');
	const res = spawnSync('python3', ['-c', py, SCRIPTS_DIR], {
		input: JSON.stringify(allItems), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
	});
	assert.equal(res.status, 0, `python validate_spec_issue stderr: ${res.stderr}`);
	const pyResults = JSON.parse(res.stdout) as Array<Record<string, unknown> | null>;
	assert.equal(pyResults.length, allItems.length);

	for (let i = 0; i < expectedGoodStart; i++) {
		const ts = validateSpecIssue(allItems[i]);
		assert.equal(ts, null, `TS must reject invalid item ${i}: ${JSON.stringify(allItems[i])}`);
		assert.equal(pyResults[i], null, `Python must reject invalid item ${i}: ${JSON.stringify(allItems[i])}`);
	}
	for (let i = expectedGoodStart; i < allItems.length; i++) {
		const ts = validateSpecIssue(allItems[i]);
		assert.ok(ts !== null, `TS must accept valid item ${i}: ${JSON.stringify(allItems[i])}`);
		assert.deepEqual(ts, pyResults[i], 'TS and Python validators return identical cleaned issue objects');
	}
});

test('US-002 capacity diagnostics redact secrets, fall back unitId to plan and resist prototype pollution', (t) => {
	const dir = makeTempDir(t, 'redact');
	const f = makeAdaptiveSpec(dir);
	const pol = toolPolicyFor(f.workflow);
	const secret = 'sk-ant-oat01-SUPERSECRET-1234567890-'.repeat(40);

	const pSecret = makeOverflow(f, secret);
	const vm = runVmTools(pol, pSecret);
	assert.equal(vm.body.specCode, 'SPEC_CAPACITY');
	assert.ok(!vm.stdout.includes('SUPERSECRET'), 'vm-tools stdout never contains SUPERSECRET');
	assert.ok(!vm.stdout.includes('sk-ant-oat01'), 'vm-tools stdout never contains token prefix');
	assert.ok(!vm.stderr.includes('SUPERSECRET') && !vm.stderr.includes('sk-ant-oat01'), 'vm-tools stderr clean');

	const m = asCapacity(measureAdaptive(f, pSecret));
	assert.ok(!JSON.stringify(m.draft).includes('SUPERSECRET'));
	assert.ok(!JSON.stringify(m.draft).includes('sk-ant-oat01'));
	assert.ok(!JSON.stringify(m.issues).includes('sk-ant'));

	const [pyNative, pyJson] = runPythonDecode(pol, pSecret);
	for (const r of [pyNative, pyJson]) {
		assert.equal(r.specCode, 'SPEC_CAPACITY');
		assert.ok(!r.strError.includes('SUPERSECRET') && !r.strError.includes('sk-ant-oat01'));
		assert.ok(!r.reprError.includes('SUPERSECRET') && !r.reprError.includes('sk-ant-oat01'));
		assert.ok(!r.issuesJson.includes('SUPERSECRET') && !r.issuesJson.includes('sk-ant-oat01'));
		assert.ok(!JSON.stringify(r.draft).includes('SUPERSECRET'));
		assert.ok(!JSON.stringify(r.draft).includes('sk-ant-oat01'));
	}
	assert.deepEqual(pyNative.issues, m.issues, 'redacted Python issues match TS issues');

	// Invalid unitId carrying secret falls back to 'plan' and never leaks the secret.
	const pUnit = makeOverflow(f);
	pUnit.units[1]!.id = 'unit sk-ant-secret';
	const vmUnit = runVmTools(pol, pUnit);
	assert.ok(!vmUnit.stdout.includes('sk-ant-secret'), 'malicious unitId never echoed in vm-tools output');
	assert.ok(!vmUnit.stderr.includes('sk-ant-secret'));
	assert.ok(Array.isArray(vmUnit.body.issues) && vmUnit.body.issues.length > 0);
	for (const issue of vmUnit.body.issues as SpecCapacityIssue[]) {
		assert.equal(issue.unitId, 'plan');
	}

	// Prototype-polluting own keys in recipe must not pollute Object.prototype or appear in issue fields/unitIds.
	const pMal = makeOverflow(f);
	const recipeObj = pMal.units[1]!.recipe as unknown as Record<string, unknown>;
	for (const key of ['__proto__', 'constructor', 'polluted']) {
		Object.defineProperty(recipeObj, key, { value: { polluted: true }, enumerable: true, writable: true, configurable: true });
	}
	assert.equal(Object.prototype.hasOwnProperty.call(recipeObj, '__proto__'), true, 'own __proto__ key serializes to JSON');
	const vmMal = runVmTools(pol, pMal);
	const mMal = measureAdaptive(f, pMal);
	assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined, 'Object.prototype unpolluted');
	assert.ok(!vmMal.stdout.includes('"polluted"'), 'malicious key name not echoed in vm-tools output');
	assert.ok(!vmMal.stdout.includes('__proto__'), '__proto__ key name not echoed in vm-tools output');
	assert.equal(vmMal.body.unitId, undefined);
	assert.ok(Array.isArray(vmMal.body.issues) && (vmMal.body.issues as SpecCapacityIssue[]).length > 0);
	const malIssues = vmMal.body.issues as SpecCapacityIssue[];
	for (const issue of malIssues) {
		assert.ok(!/polluted|__proto__|constructor/.test(issue.field), `field ${issue.field} contains no malicious key`);
		assert.ok(!/polluted|__proto__|constructor/.test(issue.unitId));
	}
	assert.notEqual(mMal.kind, 'capacity', 'extra malicious keys cannot produce clean correctable capacity draft');
	const blockedMal = asBlocked(mMal);
	assert.equal(blockedMal.specCode, 'SPEC_FIELD_MISSING');
	assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined);
});

test('US-002 missing fields, unauthorized changes and probe-substitution rules block correction before claim', (t) => {
	const dir = makeTempDir(t, 'block-before');
	const f = makeAdaptiveSpec(dir);
	const pol = toolPolicyFor(f.workflow);

	// Missing done + oversized steps list: capacity-blocked (SPEC_FIELD_MISSING), never kind:'capacity',
	// issues correctable:false, yet measured list_count still reported in issues.
	const missing = makeOverflow(f);
	delete (missing.units[1]!.recipe as Record<string, unknown>).done;
	missing.units[1]!.recipe.steps = Array.from({ length: 40 }, (_, i) => ({ op: 'define' as const, target: i % 2, detail: `step-${i}` }));
	const mMissing = asBlocked(measureAdaptive(f, missing));
	assert.notEqual(mMissing.kind, 'capacity');
	assert.equal(mMissing.specCode, 'SPEC_FIELD_MISSING');
	assert.ok(mMissing.issues.length > 0);
	assert.ok(mMissing.issues.every(i => i.correctable === false), 'capacity-blocked issues are all correctable:false');
	const listIssue = mMissing.issues.find(i => i.kind === 'list_count');
	assert.ok(listIssue, 'measured list_count is still reported in capacity-blocked issues');
	assert.equal(listIssue.actual, 40);
	assert.equal(listIssue.limit, 32);
	const vmMissing = runVmTools(pol, missing);
	assert.equal(vmMissing.body.specCode, 'SPEC_FIELD_MISSING');
	assert.equal(vmMissing.body.rejected, 'schema-policy');
	assert.ok(!Object.hasOwn(vmMissing.body, 'draft'), 'non-SPEC_CAPACITY blocked rejection carries no draft');

	// Overflow PLUS simultaneous unauthorized changes must never return kind:'capacity'.
	const mutations: Array<[string, (p: ReturnType<typeof makeOverflow>) => void]> = [
		['unit paths outside authority', p => { p.units[1]!.paths = ['outside/unauthorized.py']; }],
		['changed checks array', p => { p.units[1]!.checks = ['other-check-id']; }],
		['non-overflowing done.proofRefs changed to evil-proof', p => { p.units[1]!.recipe.done.proofRefs = ['evil-proof']; }],
		['non-overflowing artifact path outside u.paths', p => {
			p.units[1]!.recipe.artifacts = [{ path: 'outside/unauthorized.py', action: 'create', symbol: 'main' }, p.units[1]!.recipe.artifacts[1]!];
		}],
		['non-overflowing kind change', p => { p.units[1]!.recipe.kind = 'refactor'; }],
	];
	for (const [label, mutate] of mutations) {
		const p = makeOverflow(f);
		mutate(p);
		const m = measureAdaptive(f, p);
		assert.notEqual(m.kind, 'capacity', `overflow + ${label} must not return kind capacity`);
	}

	// Overflowing exclusions with an unauthorized artifact outside u.paths also blocks before capacity.
	const artPlusExcl = makeOverflow(f);
	artPlusExcl.units[1]!.recipe.artifacts = [{ path: 'outside/unauthorized.py', action: 'create', symbol: 'main' }, artPlusExcl.units[1]!.recipe.artifacts[1]!];
	artPlusExcl.units[1]!.recipe.exclusions = Array.from({ length: 33 }, (_, i) => `unauth-excl-${i}`);
	assert.notEqual(measureAdaptive(f, artPlusExcl).kind, 'capacity');

	// Probe-substitution contract from capacity.ts: exclusions IS substituted in the probe, so an
	// overflowing exclusions list alone (33 items, unauthorized strings) still yields kind:'capacity'.
	const exclOnly = makeOverflow(f);
	exclOnly.units[1]!.recipe.exclusions = Array.from({ length: 33 }, (_, i) => `unauth-excl-${i}`);
	const mExcl = asCapacity(measureAdaptive(f, exclOnly));
	assert.ok(mExcl.issues.some(i => i.kind === 'list_count' && i.actual === 33));

	// 'unresolved' source ambiguity blocks capacity correction even with measured overflows.
	const unresolved = makeOverflow(f) as unknown as Record<string, unknown>;
	unresolved.unresolved = ['ambiguous source'];
	const mUnres = asBlocked(measureAdaptive(f, unresolved));
	assert.equal(mUnres.specCode, 'SPEC_SOURCE_AMBIGUOUS');
});

test('US-002 oversized diagnostic sets cap issues at 8, report exact omitted count and stay deterministic', (t) => {
	const dir = makeTempDir(t, 'many-issues');
	const f = makeAdaptiveSpec(dir);
	const pol = toolPolicyFor(f.workflow);

	// 12 overflowing string fields (6 in timer-red, 6 in timer-green), each 1026 UTF-8 bytes;
	// per-recipe canonical sizes stay <8192 so no recipe_bytes issue is mixed in.
	const p = cloneMut(f.proposal);
	const s = 'é'.repeat(513);
	const r0 = p.units[0]!.recipe;
	r0.steps[0]!.detail = s;
	r0.steps[1]!.detail = s;
	r0.cases[0]!.input = s;
	r0.cases[0]!.expect = s;
	r0.exclusions[0] = s;
	r0.decisions[0]!.choice = s;
	const r1 = p.units[1]!.recipe;
	r1.steps[0]!.detail = s;
	r1.steps[1]!.detail = s;
	r1.steps[2]!.detail = s;
	r1.decisions[0]!.choice = s;
	r1.cases[0]!.input = s;
	r1.cases[0]!.expect = s;

	const m1 = asCapacity(measureAdaptive(f, p));
	const m2 = asCapacity(measureAdaptive(f, p));
	assert.equal(m1.issues.length, 8);
	assert.ok(m1.omitted >= 0);
	assert.equal(m1.issues.length + m1.omitted, 12, 'issues.length + omitted equals total measured count');
	assert.equal(m1.omitted, 4);
	assert.ok(m1.issues.every(i => i.kind === 'string_bytes' && i.correctable === true));
	assert.deepEqual(m1.issues.map(i => i.unitId), [
		'timer-red', 'timer-red', 'timer-red', 'timer-red', 'timer-red', 'timer-red', 'timer-green', 'timer-green',
	]);
	assert.equal(JSON.stringify(m1.issues), JSON.stringify(m2.issues), 'issues ordering is byte-identical across runs');
	assert.equal(m1.omitted, m2.omitted, 'omitted is identical across runs');

	const vm = runVmTools(pol, p);
	assert.equal(vm.body.specCode, 'SPEC_CAPACITY');
	assert.deepEqual(vm.body.issues, m1.issues);
	assert.equal(vm.body.omitted, m1.omitted);

	// Oversized blocked set also caps at 8 and forces correctable:false so flags never hide blocking disposition.
	const blockedInput = structuredClone(p);
	blockedInput.units[1]!.paths = ['outside/unauthorized.py'];
	const b = asBlocked(measureAdaptive(f, blockedInput));
	assert.equal(b.issues.length, 8);
	assert.equal(b.omitted, 4);
	assert.equal(b.issues.length + b.omitted, 12);
	assert.ok(b.issues.every(i => i.correctable === false));
});

test('FR-3 claimRecoveryCorrection writes 0600 claim and binding sidecar once and exhausts on repeat', (t) => {
	const dir = makeTempDir(t, 'claim-happy');
	const f = makeAdaptiveSpec(dir);
	const m = asCapacity(measureAdaptive(f, makeOverflow(f)));

	const claimDir = realpathSync(mkdirSync(join(dir, 'claims'), { recursive: true, mode: 0o700 }) || join(dir, 'claims'));
	const runId = 'run-cap-claim-1';
	const operationId = 'op-plan-cap-1';
	const scope = f.scope;
	const key = { runId, operationId, scope, implementationSpecVersion: 1 as const };
	const extra: RecoveryClaimExtra = { draft: m.draft, policyDigest: scope, recoveryDigest: f.recoveryPolicy.digest };

	const res = claimRecoveryCorrection(claimDir, key, 'available', m.issues, { ...GOOD_BUDGET }, extra);
	assert.equal(res.action, 'correct');
	assert.equal(res.disposition, 'claimed');
	assert.match(res.claimId, /^[a-f0-9]{64}$/);
	const expectedId = runtimeDigest({ runId, operationId, scope, implementationSpecVersion: 1 });
	assert.equal(res.claimId, expectedId);

	const claimPath = join(claimDir, `spec-correction-${res.claimId}`);
	const bindingPath = join(claimDir, `spec-recovery-${res.claimId}.json`);
	assert.equal(existsSync(claimPath), true, 'claim file exists');
	assert.equal(existsSync(bindingPath), true, 'binding sidecar exists');
	assert.equal(statSync(claimPath).mode & 0o777, 0o600, 'claim file mode 0600');
	assert.equal(statSync(bindingPath).mode & 0o777, 0o600, 'binding file mode 0600');

	const bindingRaw = readFileSync(bindingPath, 'utf8');
	const record = JSON.parse(bindingRaw) as {
		version: number; claimId: string; policyDigest: string; recoveryDigest: string; proposalDigest: string;
		draft: { unaffectedCanonical: Record<string, string> };
	};
	assert.equal(record.policyDigest, scope);
	assert.equal(record.recoveryDigest, f.recoveryPolicy.digest);
	assert.notEqual(record.recoveryDigest, freezeSpecRecoveryPolicy(null).digest, 'recoveryDigest bound to model limits inputs');
	assert.equal(record.proposalDigest, runtimeDigest(m.draft));
	assert.equal(record.proposalDigest, res.proposalDigest);
	assert.ok(!bindingRaw.includes('é'.repeat(700)), 'binding JSON never contains raw overflowing string');
	assert.ok(!bindingRaw.includes('ééé'), 'binding JSON contains no fragment of overflowing string');
	assert.ok(Object.hasOwn(record.draft.unaffectedCanonical, 'timer-red'));
	assert.ok(!Object.hasOwn(record.draft.unaffectedCanonical, 'timer-green'));

	// Repeat claim on same {runId, operationId, scope} blocks exhausted via direct TS and bridge CLI.
	const repeatDirect = claimRecoveryCorrection(claimDir, key, 'available', m.issues, { ...GOOD_BUDGET }, extra);
	assert.equal(repeatDirect.action, 'block');
	assert.equal(repeatDirect.code, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(repeatDirect.disposition, 'exhausted');

	const repeatBridge = runBridge({
		op: 'capacity-claim', directory: claimDir, runId, operationId, scope, state: 'available',
		issues: m.issues, budget: GOOD_BUDGET, draft: m.draft, policyDigest: scope, recoveryDigest: f.recoveryPolicy.digest,
	});
	assert.equal(repeatBridge.action, 'block');
	assert.equal(repeatBridge.code, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(repeatBridge.disposition, 'exhausted');
});

test('FR-3 claimRecoveryCorrection blocks crash-window, budget, state and ineligible issues without files', (t) => {
	const dir = makeTempDir(t, 'claim-blocks');
	const f = makeAdaptiveSpec(dir);
	const m = asCapacity(measureAdaptive(f, makeOverflow(f)));
	const extra: RecoveryClaimExtra = { draft: m.draft, policyDigest: f.scope, recoveryDigest: f.recoveryPolicy.digest };
	const scope = f.scope;

	const freshSubdir = (name: string) => {
		const d = join(dir, name);
		mkdirSync(d, { recursive: true, mode: 0o700 });
		return realpathSync(d);
	};
	const assertNoClaimFiles = (d: string) => {
		const files = readdirSync(d).filter(n => n.startsWith('spec-correction-') || n.startsWith('spec-recovery-'));
		assert.deepEqual(files, [], `expected no claim/binding files in ${d}, found ${JSON.stringify(files)}`);
	};

	// Bare pre-existing claim file with NO binding sidecar (crash window) -> uncertain, never correct.
	const crashDir = freshSubdir('crash');
	const bareRun = 'run-bare-crash';
	const bareIdentity = runtimeDigest({ runId: bareRun, operationId: 'op-bare', scope, implementationSpecVersion: 1 });
	const bareClaimPath = join(crashDir, `spec-correction-${bareIdentity}`);
	writeFileSync(bareClaimPath, '', { mode: 0o600 });
	assert.equal(statSync(bareClaimPath).mode & 0o777, 0o600);
	const bareRes = claimRecoveryCorrection(crashDir, { runId: bareRun, operationId: 'op-bare', scope, implementationSpecVersion: 1 }, 'available', m.issues, { ...GOOD_BUDGET }, extra);
	assert.equal(bareRes.action, 'block');
	assert.notEqual(bareRes.action, 'correct');
	assert.equal(bareRes.disposition, 'uncertain');
	assert.equal(statSync(bareClaimPath).size, 0, 'bare pre-existing claim file left untouched, never unlinked or refilled');
	assert.deepEqual(readdirSync(crashDir).filter(n => n.startsWith('spec-recovery-')), []);

	// Insufficient budget -> SPEC_CAPACITY no-budget and no files.
	const badBudgets = [
		{ ...GOOD_BUDGET, calls: 0 },
		{ ...GOOD_BUDGET, tokens: 500, requiredTokens: 1000 },
		{ ...GOOD_BUDGET, remainingMs: 1000, requiredMs: 25000 },
	];
	badBudgets.forEach((budget, i) => {
		const d = freshSubdir(`budget-${i}`);
		const r = claimRecoveryCorrection(d, { runId: `run-budget-${i}`, operationId: 'op-b', scope, implementationSpecVersion: 1 }, 'available', m.issues, budget, extra);
		assert.equal(r.action, 'block');
		assert.equal(r.code, 'SPEC_CAPACITY');
		assert.equal(r.disposition, 'no-budget');
		assertNoClaimFiles(d);
	});

	// format-used -> exhausted; cancelled / uncertain -> uncertain; all without claim files.
	const formatUsed = freshSubdir('format-used');
	const rf = claimRecoveryCorrection(formatUsed, { runId: 'run-fu', operationId: 'op-fu', scope, implementationSpecVersion: 1 }, 'format-used', m.issues, { ...GOOD_BUDGET }, extra);
	assert.equal(rf.action, 'block');
	assert.equal(rf.disposition, 'exhausted');
	assertNoClaimFiles(formatUsed);

	for (const state of ['cancelled', 'uncertain'] as const) {
		const d = freshSubdir(`state-${state}`);
		const r = claimRecoveryCorrection(d, { runId: `run-${state}`, operationId: `op-${state}`, scope, implementationSpecVersion: 1 }, state, m.issues, { ...GOOD_BUDGET }, extra);
		assert.equal(r.action, 'block');
		assert.equal(r.code, 'SPEC_CORRECTION_UNCERTAIN');
		assert.equal(r.disposition, 'uncertain');
		assertNoClaimFiles(d);
	}

	// Model-supplied correctable:true on non-capacity issue or execution_budget issue -> not-eligible, no file.
	const fakeAuthority = {
		version: 1, code: 'SPEC_AUTHORITY_CONFLICT', kind: 'string_bytes', unitId: 'timer-green',
		field: 'units[1].recipe.steps[0].detail', limit: 1024, actual: 2000, measure: 'utf8_bytes', correctable: true,
	};
	const execBase = executionBudgetIssue('timer-green', 'budget.calls', 5, 2);
	assert.ok(execBase !== null);
	const ineligibleSets: Array<{ label: string; issues: readonly unknown[] }> = [
		{ label: 'SPEC_AUTHORITY_CONFLICT with correctable:true', issues: [fakeAuthority] },
		{ label: 'execution_budget issue', issues: [execBase] },
		{ label: 'forged execution_budget correctable:true', issues: [{ ...execBase, correctable: true }] },
		{ label: 'empty issues', issues: [] },
	];
	ineligibleSets.forEach(({ label, issues }, i) => {
		const d = freshSubdir(`ineligible-${i}`);
		const r = claimRecoveryCorrection(d, { runId: `run-ine-${i}`, operationId: `op-ine-${i}`, scope, implementationSpecVersion: 1 }, 'available', issues, { ...GOOD_BUDGET }, extra);
		assert.equal(r.action, 'block', label);
		assert.equal(r.disposition, 'not-eligible', label);
		assertNoClaimFiles(d);
	});
});

test('FR-3 spec-correction-claim bridge verify enforces claimId, binding record and unaffected siblings', (t) => {
	const dir = makeTempDir(t, 'bridge-verify');
	const f = makeAdaptiveSpec(dir);
	const m = asCapacity(measureAdaptive(f, makeOverflow(f)));
	const runId = 'run-bridge-verify';
	const operationId = 'op-bridge-verify';
	const scope = f.scope;
	const bdir = join(dir, 'claims');

	// Broker convention: policyDigest is the scope digest (vm_broker.py capacity-claim / verify).
	const claimed = runBridge({
		op: 'capacity-claim', directory: bdir, runId, operationId, scope, state: 'available',
		issues: m.issues, budget: GOOD_BUDGET, draft: m.draft, policyDigest: scope, recoveryDigest: f.recoveryPolicy.digest,
	});
	assert.equal(claimed.action, 'correct');
	assert.equal(claimed.disposition, 'claimed');
	const claimId = String(claimed.claimId);

	const compact = cloneMut(makeOverflow(f));
	compact.units[1]!.recipe.steps[0]!.detail = 'Define timer CLI entry.';
	const verifyInput = {
		op: 'verify', directory: bdir, runId, operationId, scope, claimId,
		proposal: compact, ledger: f.ledger, policy: f.policy, policyDigest: scope,
		recoveryDigest: f.recoveryPolicy.digest, source: f.sourceText,
	};

	const okVerify = runBridge(verifyInput);
	assert.equal(okVerify.ok, true, `verify ok: ${JSON.stringify(okVerify)}`);
	assert.equal(okVerify.partitionChildCount, 0);

	for (const badClaimId of ['0'.repeat(64), 'not-a-valid-claim-id']) {
		const v = runBridge({ ...verifyInput, claimId: badClaimId });
		assert.equal(v.ok, false);
		assert.equal(v.code, 'SPEC_BINDING_STALE');
	}

	// Tampered binding sidecar record file -> SPEC_BINDING_STALE (restored after each attempt).
	const resolvedDir = realpathSync(bdir);
	const recordPath = join(resolvedDir, `spec-recovery-${claimId}.json`);
	const originalRecord = readFileSync(recordPath, 'utf8');
	const tamperChecks: Array<(rec: Record<string, unknown>) => void> = [
		rec => { (rec.draft as Record<string, unknown>).affectedUnitIds = ['timer-red']; }, // breaks proposalDigest binding
		rec => { rec.policyDigest = runtimeDigest('different-policy-digest'); }, // breaks bound policyDigest
	];
	for (const tamper of tamperChecks) {
		try {
			const rec = JSON.parse(originalRecord) as Record<string, unknown>;
			tamper(rec);
			writeFileSync(recordPath, JSON.stringify(rec), { mode: 0o600 });
			const v = runBridge(verifyInput);
			assert.equal(v.ok, false, 'tampered record must fail verify');
			assert.equal(v.code, 'SPEC_BINDING_STALE');
		} finally {
			writeFileSync(recordPath, originalRecord, { mode: 0o600 });
		}
	}
	// Sanity: restored record verifies again.
	assert.equal(runBridge(verifyInput).ok, true);

	// Proposal that changes an unaffected sibling fails verification.
	const badSibGoal = cloneMut(compact);
	badSibGoal.units[0]!.goal = 'Changed unaffected sibling goal';
	const vGoal = runBridge({ ...verifyInput, proposal: badSibGoal });
	assert.equal(vGoal.ok, false);
	assert.equal(vGoal.code, 'SPEC_AUTHORITY_CONFLICT');

	const badSibDetail = cloneMut(compact);
	badSibDetail.units[0]!.recipe.steps[0]!.detail = 'Tampered unaffected red detail';
	const vDetail = runBridge({ ...verifyInput, proposal: badSibDetail });
	assert.equal(vDetail.ok, false);
	assert.equal(vDetail.code, 'SPEC_AUTHORITY_CONFLICT');
});

test('FR-3 eight concurrent bridge capacity-claim processes yield exactly one claim and seven blocks', { timeout: 120000 }, async (t) => {
	const dir = makeTempDir(t, 'race-8');
	const f = makeAdaptiveSpec(dir);
	const m = asCapacity(measureAdaptive(f, makeOverflow(f)));
	const raceDir = join(dir, 'race');
	const scope = f.scope;
	const payload = JSON.stringify({
		op: 'capacity-claim', directory: raceDir, runId: 'run-concurrent-race', operationId: 'op-concurrent-race',
		scope, state: 'available', issues: m.issues, budget: GOOD_BUDGET, draft: m.draft,
		policyDigest: scope, recoveryDigest: f.recoveryPolicy.digest,
	});

	const runOne = (): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CLAIM_BRIDGE_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
		child.stdout.on('data', chunk => { stdout += chunk; });
		child.stderr.on('data', chunk => { stderr += chunk; });
		child.on('error', err => { clearTimeout(timer); reject(err); });
		child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
		child.stdin.end(payload);
	});

	const settled = await Promise.all(Array.from({ length: 8 }, () => runOne()));
	for (const s of settled) assert.equal(s.code, 0, `bridge process exit ${s.code}: ${s.stderr}`);
	const results = settled.map(s => JSON.parse(s.stdout) as Record<string, unknown>);

	const correct = results.filter(r => r.action === 'correct');
	const blocked = results.filter(r => r.action === 'block');
	assert.equal(correct.length, 1, `exactly one process claims correction: ${JSON.stringify(results)}`);
	assert.equal(blocked.length, 7, `other seven processes block: ${JSON.stringify(results)}`);
	for (const b of blocked) {
		assert.ok(b.code === 'SPEC_CORRECTION_EXHAUSTED' || b.code === 'SPEC_CORRECTION_UNCERTAIN',
			`block code must be exhausted or uncertain, got ${JSON.stringify(b)}`);
	}

	const files = readdirSync(raceDir);
	const claimFiles = files.filter(n => n.startsWith('spec-correction-'));
	const bindingFiles = files.filter(n => n.startsWith('spec-recovery-'));
	assert.equal(claimFiles.length, 1, 'exactly one spec-correction-* file exists');
	assert.equal(bindingFiles.length, 1, 'exactly one spec-recovery-* binding file exists');
});
