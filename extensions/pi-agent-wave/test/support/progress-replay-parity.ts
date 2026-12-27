import assert from 'node:assert/strict';

interface Arm {
	authority: object;
	samples: number;
	invocations: number;
	receipts: number[];
}

export function compare(off: Arm, on: Arm) {
	assert.ok(off.samples > 0 && on.samples > 0);
	assert.equal(off.invocations, 0);
	assert.equal(on.invocations, on.samples);
	assert.deepEqual(off.receipts, []);
	assert.equal(on.receipts.length, 1);
	assert.ok(Number.isFinite(on.receipts[0]) && on.receipts[0] >= 0);
	assert.deepEqual(off.authority, on.authority);
}
