import test from 'node:test';
import assert from 'node:assert/strict';
import { workerLifecycle } from '../lib/worker-lifecycle.ts';

const base = { runStatus: 'blocked', operationStatus: 'running', blocker: 'rejected op1 slice=s1',
	attempt: { outcome: null, candidateId: null, supersededAt: null, decision: null },
	collection: { failedAt: null }, advice: null };
const saved = { ...base.attempt, outcome: { kind: 'exited' }, candidateId: 'C' };
const failed = { failedAt: 'then' };

test('strongest evidence controls the clock, refresh, visibility and viewer independently', () => {
	const cases: [Partial<Parameters<typeof workerLifecycle>[0]>, string, string, boolean][] = [
		[{ attempt: { ...saved, supersededAt: 'then' } }, 'Superseded', 'close', false],
		[{ attempt: { ...saved, decision: { decision: 'accepted' } } }, 'Accepted', 'close', false],
		[{ attempt: { ...saved, decision: { decision: 'rejected' } } }, 'Rejected', 'close', false],
		[{ operationStatus: 'cancelled', attempt: saved }, 'Cancelled', 'dismiss', false],
		[{ attempt: saved, collection: failed }, 'Saved — awaiting decision', 'close', true],
		[{ attempt: { ...saved, candidateId: null } }, 'Failed', 'dismiss', true],
		[{ attempt: { ...base.attempt, outcome: { kind: 'interrupted' } } }, 'Interrupted', 'dismiss', true],
		[{ collection: failed, liveness: { state: 'awaiting-collect' } }, 'Capture failed', 'dismiss', true],
		[{ liveness: { state: 'awaiting-collect' } }, 'Finished — awaiting capture', 'refresh', true],
		[{ liveness: { state: 'orphaned', reason: 'worker-process-gone' } }, 'Worker missing — checking outcome', 'refresh', true],
		[{}, 'Unknown', 'refresh', true],
		[{ liveness: { state: 'unknown', reason: 'process-table-unreadable' } }, 'Unknown', 'refresh', true],
		[{ liveness: { state: 'alive' } }, 'Running', 'refresh', true],
	];
	for (const [input, label, viewer, visible] of cases) {
		const state = workerLifecycle({ ...base, ...input });
		assert.deepEqual(state, { label, viewer, visible, timer: label === 'Running', refresh: viewer === 'refresh', detail: state.detail });
		assert.match(state.detail, /blocked.*rejected op1 slice=s1.*summary=/);
	}
});

test('only a current parked result can have pending advice', () => {
	const pending = { ...base, attempt: saved, advice: { state: 'pending' } };
	for (const state of [{ ...pending, runStatus: 'active' }, { ...pending, runStatus: 'cancelled' },
		{ ...pending, attempt: { ...saved, decision: { decision: 'accepted' } } },
		{ ...pending, advice: null, collection: { failedAt: null, notifiedAt: 'then' } }]) {
		assert.match(workerLifecycle(state).detail, /summary=none/);
	}
});

test('manual capture replaces recovery; only an answered summary is answered', () => {
	assert.match(workerLifecycle({ ...base, collection: failed }).detail, /op=collect/);
	for (const state of ['pending', 'claimed', 'started', 'answered', 'unavailable']) {
		const { detail } = workerLifecycle({ ...base, attempt: saved, collection: failed, advice: { state } });
		assert.doesNotMatch(detail, /op=collect/);
		assert.ok(detail.includes(`summary=${['claimed','started'].includes(state) ? 'pending' : state}`));
	}
});
