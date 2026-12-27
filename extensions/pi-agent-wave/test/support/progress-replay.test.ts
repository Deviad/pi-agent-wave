import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare } from './progress-replay-parity.ts';

test('requires measured on/off calls, actual acceptance and matching authority', () => {
	const authority = {candidate: 'abc', decisions: ['accepted'], checks: [0], settlement: 'exited'};
	const off = {authority, samples: 2, invocations: 0, receipts: []};
	const on = {...off, invocations: 2, receipts: [4]};
	assert.doesNotThrow(() => compare(off, on));
	assert.throws(() => compare({...off, invocations: 1}, on));
	assert.throws(() => compare(off, {...on, invocations: 0}));
	assert.throws(() => compare(off, {...on, receipts: []}));
	for (const key of Object.keys(authority)) {
		assert.throws(() => compare(off, {...on, authority: {...authority, [key]: null}}));
	}
});
