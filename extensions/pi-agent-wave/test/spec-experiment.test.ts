import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { variants, summarize, report } from './support/spec-experiment.ts';

const recipe = JSON.parse(readFileSync(new URL('./support/timer-recipe.json', import.meta.url), 'utf8'));
test('US-010 isolated assignment and effort contrasts, no requests sent', () => {
	const [a, b, c, d] = variants(recipe);
	assert.equal(a.request.task.replace(', then implement scripts/time-hook-command.py', ''), b.request.task);
	assert.equal(a.effort, b.effort);
	assert.equal(b.effort, c.effort);
	assert.deepEqual({ ...b.request, recipe }, c.request);
	assert.equal(c.digest, d.digest);
	assert.equal(c.bytes, d.bytes);
	assert.notEqual(c.effort, d.effort);
	assert.throws(() => variants({ ...recipe, kind: 'implementation' }));
});
test('US-010 report includes denominators, uncertainty and separate durations, never raw replies', () => {
	const trial = {arm:'C',schema:true,owned:true,proof:true,submissionMs:2000,proofMs:200,reasoning:'private'};
	const output = report([trial,{arm:'C',failure:'timeout',submissionMs:180001}]);
	assert.equal(output.C.rate,0.5);
	assert.equal(output.C.interval95![0] < output.C.rate! && output.C.interval95![1] > output.C.rate!,true);
	assert.equal(output.A.interval95,null);
	assert.deepEqual(output.C.timing.proofMs,{observed:1,missing:1,total:200});
	assert.deepEqual(output.C.timing.submissionMs,{observed:2,missing:0,total:182001});
	assert.doesNotMatch(JSON.stringify(output),/private|reasoning/);
});
test('US-010 all started trials count, proof and schema separate, missing data explicit', () => {
	const good = { arm: 'A', schema: true, owned: true, proof: true, submissionMs: 1200, proofMs: 30, secret: 'canary' };
	const result = summarize([good, { ...good, submissionMs: 180001 }, { ...good, owned: false }, { ...good, proof: false },
		{ arm: 'A', failure: 'provider' }, { arm: 'A', failure: 'timeout' }, { arm: 'A' }]);
	assert.deepEqual(result.A, { started: 7, verified: 1, schemaValid: 4, missing: 1, providerErrors: 1, timeouts: 2, rate: 1 / 7 });
	assert.equal(result.B.rate, null);
	assert.doesNotMatch(JSON.stringify(result), /canary/);
	assert.throws(() => summarize([{ arm: 'canary' }]), /invalid arm/);
});
