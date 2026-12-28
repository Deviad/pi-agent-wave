import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { runtimeDigest } from '../lib/runtime-results.ts';
import { catalogDigest, matchTemplate, materialize } from '../lib/adaptive/check-catalog.ts';
import type { Criterion } from '../lib/adaptive/automatic-contract.ts';

const timer = 'Preserve command status and report private elapsed time in timer.py with a failing test in tests/test_timer.py.';
const hook = 'Add stdlib test_hook_command_timer(tmp_path) in tests/architecture/test_hook_command_timer.py for success and exit 37, then implement scripts/time-hook-command.py --output PATH --lane base -- COMMAND preserving literal argv, cwd, environment, stdio and status with exclusive 0600 JSON (lane, elapsed_ns, exit_code); refuse existing and in-repository outputs before execution.';
const locale = 'Set the default locale in settings.json to en-GB.';
function criterion(text: string): Criterion {
	return { text, id: 'a', title: 'example', storyId: 'us-001', document: 'spec.md', digest: runtimeDigest(text),
		start: 0, end: text.length, after: [], kind: 'automatic' };
}

test('hook timer is a separate exact contract with narrow ownership', () => {
	const pair = matchTemplate(criterion(hook));
	assert.deepEqual(pair.map(p => [p.paths, p.kind, p.expectedExit]), [
		[['tests/architecture/test_hook_command_timer.py'], 'transitional', 1],
		[['scripts/time-hook-command.py'], 'lasting', 0],
	]);
	assert.deepEqual(matchTemplate(criterion(hook.replace('37', '0'))), []);
	assert.throws(() => materialize('hook-red', { path: 'other' }));
});

test('catalog pins every variant, control and proof across fresh preparations', () => {
	const contracts = [timer, hook, locale, locale.replace('en-GB', 'it-IT')].map(text => ({ text, proofs: matchTemplate(criterion(text)) }));
	const variants = contracts.flatMap(contract => contract.proofs);
	assert.deepEqual(variants.map(v => v.templateId), ['timer-red', 'timer-green', 'hook-red', 'hook-green', 'default-locale', 'default-locale']);
	assert.equal(runtimeDigest(contracts), catalogDigest);
	for (const proof of variants) {
		const fresh = () => materialize(proof.templateId, proof.parameters);
		assert.deepEqual(fresh(), proof);
		assert.notDeepEqual(proof.controls.good, proof.controls.bad);
		assert.ok(proof.assertions.length && proof.fixture.length);
		const pin = runtimeDigest(proof);
		for (const change of [{ fixture: proof.fixture + ' ' }, { version: '2' }, { assertions: [] }, { controls: {} }]) {
			assert.notEqual(runtimeDigest({ ...proof, ...change }), pin);
		}
		proof.controls.good.injected = 'mutated';
		proof.assertions.pop();
		assert.equal(runtimeDigest(fresh()), pin);
	}
});

test('only an exact automatic contract grants a template; no caller code, paths or overrides', () => {
	for (const text of ['timer.py', timer + ' Extra work', locale + '; echo hi', locale.replace('en-GB', '../x')]) {
		assert.deepEqual(matchTemplate(criterion(text)), []);
	}
	assert.deepEqual(matchTemplate({ ...criterion(timer), kind: 'manual' }), []);
	assert.deepEqual(matchTemplate({ ...criterion(locale), kind: 'live' }), []);
	assert.throws(() => matchTemplate(criterion(`${timer} ${locale}`)), /needs_clarification/);
	for (const id of ['../timer.py', 'constructor', 'timer-red@2', 'local']) assert.throws(() => materialize(id, {}));
	for (const value of ['../x', 'en-GB\n', '$(echo hi)', 'a'.repeat(5000)]) {
		assert.throws(() => materialize('default-locale', { locale: value }));
	}
	for (const key of ['version', 'path', 'command', '__proto__', 'fixture']) {
		assert.throws(() => materialize('timer-green', { [key]: 'x' }));
		assert.throws(() => materialize('default-locale', { locale: 'it-IT', [key]: 'x' }));
	}
	assert.throws(() => materialize('default-locale', {}));
	assert.throws(() => Reflect.apply(materialize, undefined, ['timer-green', []]));
	assert.throws(() => materialize('default-locale', Object.create({ locale: 'it-IT' })));
});

test('isolated proof parser rejects malformed results and unexpected inventory without boot', () => {
	execFileSync('python3', ['-I', '-B', 'support/vm/test_automatic_controls.py', 'AutomaticResults', '-v'],
		{ cwd: import.meta.dirname, timeout: 30_000 });
});

test('timer assigns the submitted test to RED and lasting verification to GREEN', () => {
	const [red, green] = matchTemplate(criterion(timer));
	assert.deepEqual([red.paths, red.kind, red.expectedExit], [['tests/test_timer.py'], 'transitional', 1]);
	assert.deepEqual(red.assertions, [{ key: 'missing-target', equals: 'timer.py' }]);
	assert.deepEqual([green.paths, green.kind, green.expectedExit], [['timer.py'], 'lasting', 0]);
	assert.equal(red.controls.good['tests/test_timer.py'], green.controls.good['tests/test_timer.py']);
	assert.ok(!('timer.py' in red.controls.good));
});
