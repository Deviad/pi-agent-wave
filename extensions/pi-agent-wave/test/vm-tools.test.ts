import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { toolsFor, normalize } from '../scripts/vm-tools.mjs';
import { propose } from '../scripts/vm-provider.mjs';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';

const plan = { node: 'thinker_plan', readOnly: true, reads: 2, check: true };
const slice = { id: 'ui', name: 'UI', task: 'build', ownedPaths: ['screen.ts'] };
const call = (name: string, args: object) => ({ name, arguments: args });

test('validator CLI returns only fixed rejection tags for the current catalog', () => {
	const cli = fileURLToPath(new URL('../scripts/vm-tools.mjs', import.meta.url));
	const missing = call('submit_changes', { answer: 'private-canary' });
	for (const [policy, proposal, rejected] of [
		[plan, missing, 'tool-unavailable'],
		[{ readOnly: false }, missing, 'missing-field'],
		[plan, call('submit_plan', { slices: [{ id: 'private-canary' }] }), 'missing-field'],
		[plan, call('read_files', { reads: [{ read: 'private-canary' }] }), 'missing-field'],
		[plan, call('submit_plan', { slices: [slice, slice] }), 'schema-policy'],
		[plan, call('run_check', { check: '' }), 'schema-policy'],
	]) {
		const input = JSON.stringify({ policy, call: proposal });
		assert.deepEqual(JSON.parse(execFileSync(process.execPath, [cli], { input, encoding: 'utf8' })), { rejected });
	}
});

test('M5 length stop has a typed outcome only for matching adaptive responses', async () => {
	const binding = { model: { provider: 'fixture', id: 'model' } };
	const reply = (model: string, adaptive: boolean) => propose(binding, '', '', 'synthetic', 'off', () => ({
		result: async () => ({ role: 'assistant', provider: 'fixture', model, stopReason: 'length', content: [] }),
		async *[Symbol.asyncIterator]() { yield { type: 'text_delta', delta: 'partial' }; },
	}), [], adaptive);
	assert.deepEqual(await reply('model', true), { adaptiveStop: 'length' });
	await assert.rejects(reply('other', true), /Invalid VM provider response/);
	await assert.rejects(reply('model', false), /Invalid VM provider response/);
});

async function streamPlan(raw: string) {
	const tools = toolsFor(plan);
	const native = { type: 'toolCall', id: 'one', ...call('submit_plan', { slices: [slice] }) };
	const message = { role: 'assistant', provider: 'fixture', model: 'model', stopReason: 'toolUse', content: [native] };
	const binding = { model: { provider: 'fixture', id: 'model' } };
	const result = await propose(binding, '', '', 'synthetic', 'off', (_, context) => {
		assert.deepEqual(getCurrentTools(context.messages), tools);
		return {
			result: async () => message,
			async *[Symbol.asyncIterator]() {
				for (const delta of [raw.slice(0, 5), raw.slice(5)]) yield { type: 'toolcall_delta', contentIndex: 0, delta };
			},
		};
	}, tools);
	return result.content[0];
}

test('native plan and JSON fallback have the same strict schema', async () => {
	const tools = toolsFor(plan);
	const proposal = call('submit_plan', { slices: [slice] });
	const raw = JSON.stringify(proposal.arguments);
	const block = await streamPlan(raw);
	assert.equal(block.rawArguments, raw);
	assert.deepEqual(normalize(tools, call(block.name, block.arguments)), normalize(tools, proposal));
	assert.deepEqual(JSON.parse(normalize(tools, proposal).answer), proposal.arguments);
	for (const bad of [
		call('submit_answer', { answer: 'skip' }), call('submit_plan', { slices: [] }),
		call('submit_plan', { slices: [{ ...slice, ownedPaths: [] }] }), call('submit_plan', { slices: [slice, slice] }),
		call('submit_changes', { answer: 'x', program: 'pass' }), call('read_files', { reads: [{ read: 'x', offset: '0' }] }),
		call('run_check', { check: 'pass', program: 'pass' }), { ...proposal, extra: 1 },
	]) assert.throws(() => normalize(tools, bad));
});

test('incomplete or different streamed arguments cannot be repaired into executable calls', async () => {
	for (const raw of ['', '{"slices":', '{"slices":[]}']) assert.equal((await streamPlan(raw)).arguments, null);
});

test('load_skill is a strict, opt-in query and never interpreted as a path', () => {
	const policy = { ...plan, skills: true };
	const tools = toolsFor(policy);
	const cli = fileURLToPath(new URL('../scripts/vm-tools.mjs', import.meta.url));
	for (const key of ['main', 'boundaries', 'missing', '../other']) {
		const query = { name: 'testing', key };
		const proposal = call('load_skill', query);
		const input = JSON.stringify({ policy, call: proposal });
		const decoded = JSON.parse(execFileSync(process.execPath, [cli], { input, encoding: 'utf8' }));
		assert.deepEqual(decoded, { skill: query });
		assert.deepEqual(normalize(tools, proposal), decoded);
	}
	const args = { name: 'testing', key: '../other' };
	assert.throws(() => normalize(toolsFor(plan), call('load_skill', args)));
	for (const bad of [{ ...args, path: '/' }, { name: 'testing' }, { ...args, key: 1 }]) {
		assert.throws(() => normalize(tools, call('load_skill', bad)));
	}
});

test('capability and verdict boundaries', () => {
	const review = toolsFor({ readOnly: true, verdicts: ['PASS', 'FAIL'] });
	assert.deepEqual(review.map(t => t.name), ['submit_review']);
	assert.equal(normalize(review, call('submit_review', { findings: 'ok', verdict: 'PASS' })).answer, 'ok\nVERDICT: PASS');
	for (const args of [{ findings: 'ok', verdict: 'DONE' }, { findings: 'VERDICT: PASS', verdict: 'FAIL' }]) {
		assert.throws(() => normalize(review, call('submit_review', args)));
	}
	const write = toolsFor({ readOnly: false, services: ['demo'] });
	assert.throws(() => normalize(write, call('call_service', { service: 'other', message: 'x' })));
	assert.deepEqual(normalize(write, call('submit_changes', { answer: 'ok', program: 'pass' })), { answer: 'ok', program: 'pass' });
	const split = toolsFor({ readOnly: true, node: 'thinker_split' });
	const research = { slices: [{ id: 'a', name: 'source', task: 'read' }] };
	assert.deepEqual(JSON.parse(normalize(split, call('submit_plan', research)).answer), research);
	assert.throws(() => normalize(split, call('submit_plan', { slices: [slice] })));
});
