import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { GraphStore } from '../store.ts';
import { boundedHistory, renderCapsule, sourceObservation } from '../lib/workflow-capsule.ts';

test('missing or malformed observations are unknown, not claims of complete coverage or agreement', () => {
	for (const payload of [undefined, null, 'complete', {}, { coverage: 'DONE', conflicts: ['one', false] }]) {
		assert.deepEqual(sourceObservation('a', payload), { sliceId: 'a', coverage: null, conflicts: null });
	}
	assert.deepEqual(sourceObservation('b', { coverage: 'blocked', conflicts: [] }),
		{ sliceId: 'b', coverage: 'blocked', conflicts: [] });
});

test('capsule is scoped to the operation, stable across reopen and never invents revision evidence', t => {
	const root = mkdtempSync(join(tmpdir(), 'capsule-'));
	const dbPath = join(root, 'graph.db');
	let db = new GraphStore({ dbPath });
	t.after(() => { db.close(); rmSync(root, { force: true, recursive: true }); });
	const id = db.initRun('one', 'research', 'Find the source').runId;
	const op = db.operations(id)[0]!;
	const other = db.initRun('two', 'research', 'foreign').runId;
	const render = () => db.workflowCapsule(id, op.id, 'worker');
	const observer = new DatabaseSync(dbPath, { readOnly: true });
	const version = () => observer.prepare('PRAGMA data_version').get()!.data_version;
	const before = version();
	const first = render();
	assert.equal(version(), before);
	observer.close();
	assert.equal(first.revision, null);
	const known = renderCapsule(op, 'Find the source', 'supervisor', 'revision-a', []);
	assert.deepEqual(known.unverified, []);
	assert.match(known.nextAction, /Check current thinker_split state/);
	for (const owned_paths_json of ['{}', '["ok",false]']) {
		assert.throws(() => renderCapsule({ ...op, owned_paths_json }, 'Find', 'worker', null, []), /invalid ownership/);
	}
	assert.equal(first.node, 'thinker_split');
	assert.equal(first.readOnly, true);
	assert.doesNotMatch(JSON.stringify(first), /foreign|op=decide/);
	assert.throws(() => db.workflowCapsule(other, op.id, 'worker'), /workflow_stale_context/);
	assert.throws(() => db.workflowCapsule(id, op.id, 'supervisor', 'other-attempt'), /workflow_stale_context/);
	db.close(); db = new GraphStore({ dbPath });
	assert.equal(JSON.stringify(render()), JSON.stringify(first));
});

test('history drops whole records, counts omissions and treats earlier PASS as historical', () => {
	const facts = Array.from({ length: 200 }, (_, id) => ({ id: String(id), node: 'review', revision: 'old',
		decision: 'accepted', verdict: 'PASS', applied: 0, feedback: '庭'.repeat(100), failed: 0 }));
	const result = boundedHistory(facts, 'new');
	assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
	assert.ok(result.omitted.decisions > 0);
	assert.equal(result.decisions.length + result.omitted.decisions, facts.length);
	assert.ok(result.decisions.every(d => d.historical && d.feedback === facts[0]!.feedback));
});
