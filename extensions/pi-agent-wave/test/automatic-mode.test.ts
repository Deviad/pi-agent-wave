import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveMode, automaticSchema } from '../lib/adaptive/automatic-mode.ts';
import { Value } from 'typebox/value';

const eligible = {
	graph: 'build', repository: true, projection: true, offline: true, supported: true,
	review: false, services: false, readable: false, enabled: true, recovery: true,
};

test('A01 defaults only on compatible new requests and intersects trusted recovery', () => {
	assert.equal(resolveMode(undefined, eligible).effectiveMode, 'auto');
	assert.equal(resolveMode(undefined, eligible).recovery, true);
	assert.equal(resolveMode({version: 2, mode: 'off'}, eligible).reason, 'opt-out');
	assert.equal(resolveMode({version: 2, mode: 'required', recovery: 'reverify'}, {...eligible, recovery: false}).recovery, false);
	assert.equal(resolveMode({version: 2, mode: 'auto', recovery: 'off'}, eligible).recovery, false);
	assert.equal(resolveMode({version: 1, enabled: true}, eligible).effectiveMode, 'v1');
	assert.equal(resolveMode({version: 1, enabled: false}, eligible).effectiveMode, 'ordinary');
});

test('A02 unsupported contexts never gain authority, required refuses', () => {
	for (const override of [{graph:'operations'}, {graph:'research'}, {repository:false}, {projection:false},
		{offline:false}, {supported:false}, {review:true}, {services:true}, {readable:true}, {enabled:false}]) {
		const context = {...eligible, ...override};
		assert.equal(resolveMode(undefined, context).effectiveMode, 'ordinary');
		assert.equal(resolveMode(undefined, context).recovery, false);
		assert.throws(() => resolveMode({version:2, mode:'required'}, context), /adaptive_build/);
	}
});

test('A01 same strict schema rejects ambiguous and unrecognized authority', () => {
	for (const input of [{version:2}, {version:2,mode:'yes'}, {version:3,mode:'auto'}, {version:2,mode:'off',recovery:'reverify'},
		{version:2,mode:'auto',enabled:true}, {version:2,mode:'auto',approved:true}, {version:2,mode:'auto',recovery:true}, null]) {
		assert.equal(Value.Check(automaticSchema,input), false);
		assert.throws(() => resolveMode(input, eligible), /adaptive_build/);
	}
});
