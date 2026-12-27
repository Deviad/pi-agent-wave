import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeDigest } from '../../lib/runtime-results.ts';
import { admit } from '../../lib/workflow-window.ts';
import { adaptiveAfterStartupMs, freezeAdaptiveBuild } from '../../lib/adaptive/build-policy-resolver.ts';
import { resolveMode } from '../../lib/adaptive/automatic-mode.ts';
import { matchTemplate } from '../../lib/adaptive/check-catalog.ts';
import { prepare, preview, requireValid } from '../../lib/adaptive/preparation.ts';
import { compilePlan } from '../../lib/adaptive/plan-compiler.ts';
import { runGraphJourney } from './automatic-graph-journey.ts';
import { implementationEnvelope, validatePlan } from '../../lib/adaptive/step-plan-validator.ts';

function journey(name: string, agent: string) {
	assert.ok(name === 'timer' || name === 'locale');
	const criterion = name === 'timer'
		? 'Preserve command status and report private elapsed time in timer.py with a failing test in tests/test_timer.py.'
		: 'Set the default locale in settings.json to en-GB.';
	const text = `### US-001: ${name}\n\n- [ ] ${criterion}\n`;
	const source = { 'tasks.md': text };
	const context = { graph: 'build', repository: true, projection: true, review: false, supported: true,
		offline: true, services: false, readable: false, enabled: process.env.PI_WAVE_AUTOMATIC_BUILD === '1',
		recovery: process.env.PI_WAVE_ADAPTIVE_RECOVERY === '1' };
	const modes = { auto: resolveMode(undefined, context), off: resolveMode({ version: 2, mode: 'off' }, context) };
	assert.equal(modes.auto.effectiveMode, 'auto');
	assert.equal(modes.off.effectiveMode, 'ordinary');
	const model = 'fixture/test';
	const windows = { [model]: { contextWindow: 65536, maxTokens: 4096 } };
	const policy = freezeAdaptiveBuild({ version: 1, enabled: true, defaults: { profile: 'cohesive' } }, true, [model], windows);
	assert.ok(policy);
	const request = { root: process.cwd(), revision: runtimeDigest(source), documents: [{ name: 'tasks.md', text }],
		policyDigest: policy.digest, environmentDigest: runtimeDigest({ model, windows, offline: true }),
		inputsDigest: runtimeDigest([]), windows, recovery: modes.auto.recovery };
	const now = Date.now();
	const before = preview(request, agent, now);
	const ready = prepare(request, agent, now);
	assert.deepEqual(ready, before);
	if (ready.status !== 'ready') throw new Error(ready.reason);
	requireValid(ready.id, ready.receipts, agent, now);
	const { authority, fixtures, pending } = ready;
	assert.deepEqual(pending, []);
	const proposal = { sourceDigest: authority.sourceDigest, units: authority.units.map(({ id, paths, after, checkId }) =>
		({ id, goal: `${criterion} Edit ${paths.join(', ')}.`, paths, after, checks: [checkId] })) };
	const plan = compilePlan(authority, proposal, policy);
	const [slice] = plan.slices;
	assert.ok(slice && plan.slices.length === 1);
	const manifest = plan.manifests[slice.id];
	assert.ok(manifest);
	const inputs = fixtures.map(({ name, content }) => ({ name, sha256: createHash('sha256').update(content).digest('hex') }));
	const accepted = validatePlan(slice, manifest, policy, inputs);
	const controls = ready.criteria.flatMap(matchTemplate).at(-1)?.controls;
	assert.ok(controls);
	const target = name === 'timer' ? 'timer.py' : 'settings.json';
	// Both versions pass the catalog proof. Review requests a formatting repair.
	const initial = { ...controls.good, [target]: `${controls.good[target]}  \n` };
	const envelope = (value: typeof accepted, base: string) => {
		const compiled = implementationEnvelope(value, policy, model, value.slice.task);
		const binding = runtimeDigest({ compiled, base, plan: plan.digest, inputs, receipts: ready.receipts });
		return { ...compiled, automatic: { version: 2, slice: value.slice.id, binding, recovery: authority.recovery } };
	};
	const findings = `Remove trailing whitespace in ${target}`;
	return { name, source, modes, model, inputBudget: admit(windows, model, {}), revision: request.revision,
		fixtures, pending, solution: controls.good, task: slice.task, duration: adaptiveAfterStartupMs,
		envelope: envelope(accepted, request.revision), findings, initial, target };
}

const agent = mkdtempSync(join(tmpdir(), 'journey-'));
try {
	const fixture = journey(process.argv[2] ?? '', agent);
	const mode = process.argv[3];
	if (mode === undefined) process.stdout.write(JSON.stringify(fixture));
	else {
		assert.ok(mode === 'off' || mode === 'auto');
		await runGraphJourney(fixture, mode, process.argv[4] === '--simulate-guest');
	}
} finally {
	rmSync(agent, { recursive: true, force: true });
}
