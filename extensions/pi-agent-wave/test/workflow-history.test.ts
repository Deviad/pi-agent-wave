import test from 'node:test';
import assert from 'node:assert/strict';
import { freezeWindows, admit, fitHistory } from '../lib/workflow-window.ts';
import { boundedHistory } from '../lib/workflow-capsule.ts';

test('only declared pairs count and admission measures serialized UTF-8 bytes', () => {
	const models = [{ id: 'one', contextWindow: 12, maxTokens: 6 }, { id: 'two', maxTokens: 1 }, { id: 'bad', contextWindow: 2, maxTokens: 3 }];
	const windows = freezeWindows(['custom/one', 'custom/two', 'custom/bad', 'missing/model'], { providers: { custom: { models } } });
	models[0]!.contextWindow = 9999;
	assert.equal(admit(windows, 'custom/one', { task: '庭庭' }), 6);
	assert.throws(() => admit(windows, 'custom/one', { task: '庭庭', brief: 'a' }), /workflow_context_too_large.*task.*12/);
	for (const name of ['custom/two', 'custom/bad', 'missing/model']) assert.throws(() => admit(windows, name, {}), /workflow_capabilities_missing/);
});

test('a tight route pages optional decisions instead of blocking the mandatory assignment', () => {
	const facts = [{ id: 'a', sequence: 1, node: 'review', revision: 'now', decision: 'accepted', verdict: 'FAIL', applied: 0, failed: 0, feedback: '庭'.repeat(1200) }];
	const history = boundedHistory(facts, 'now');
	const context = { history, node: 'implement' };
	const windows = { small: { contextWindow: 2048, maxTokens: 512 } };
	const pages: Record<string, string> = {};
	const result = fitHistory(windows, 'small', { task: 'required' }, context, [], pages);
	assert.equal(result.inputBudget, 1536);
	assert.match(result.capsule, /@wave\/history/);
	assert.match(result.capsule, /"omitted":\{"decisions":1\}/);
	assert.doesNotMatch(result.capsule, /庭/);
	assert.equal(JSON.parse(pages['@wave/history']!)[0].feedback, facts[0]!.feedback);
	assert.equal(history.decisions.length, 1);
	assert.throws(() => fitHistory(windows, 'small', { task: 'x'.repeat(2048) }, context, [], {}), /workflow_context_too_large.*task/);
});

test('oversized feedback cannot hide later facts; stable ties and input unchanged', () => {
	const fact = { sequence: 3, node: 'test', revision: 'now', decision: 'accepted', verdict: 'GREEN', applied: 0, failed: 0, feedback: '庭' };
	const facts = [{ ...fact, id: 'z' }, { ...fact, id: 'a' }, { ...fact, id: 'b', failed: 1, feedback: '庭'.repeat(8192) }];
	const original = structuredClone(facts);
	const result = boundedHistory(facts, 'now');
	assert.deepEqual(result.decisions.map(f => f.id), ['a', 'z']);
	assert.equal(result.omitted.decisions, 1);
	assert.deepEqual(original, facts);
});
