import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { propose } from '../scripts/vm-provider.mjs';
import { normalize, toolsFor } from '../scripts/vm-tools.mjs';

const policy = { readOnly: true, reads: 0, check: false, readInput: true };
const args = { version: 2, id: 'Req_1-a', key: 'example.txt', cursor: null, maxBytes: 8192 };
const call = { name: 'read_input', arguments: args };

test('read_input requires literal opt-in independently of repository reads and checks', () => {
	for (const readInput of [undefined, false, 1, 'true', null]) {
		const tools = toolsFor({ ...policy, readInput });
		assert.deepEqual(tools.map(tool => tool.name), ['submit_answer']);
		assert.throws(() => normalize(tools, call), { reason: 'tool-unavailable' });
	}
	assert.deepEqual(normalize(toolsFor(policy), call), { readInput: args });
});

test('read_input requires exactly the v2 fields and bounded ID and page size', () => {
	const tools = toolsFor(policy);
	const page = { ...args, id: 'a'.repeat(64), cursor: 'opaque', maxBytes: 1 };
	assert.deepEqual(normalize(tools, { ...call, arguments: page }), { readInput: page });
	for (const change of [
		{ version: 1 }, { version: '2' }, { id: '' }, { id: 'a'.repeat(65) }, { id: 'a\n' }, { id: 'é' },
		{ id: 'a.b' }, { id: 1 }, { key: null }, { cursor: 0 }, { maxBytes: 0 }, { maxBytes: 8193 },
		{ maxBytes: 1.5 }, { maxBytes: true }, { maxBytes: '1' }, { path: 'example.txt' },
	]) assert.throws(() => normalize(tools, { ...call, arguments: { ...args, ...change } }), { reason: 'schema-policy' });
	for (const key of Object.keys(args)) {
		const partial = Object.fromEntries(Object.entries(args).filter(([name]) => name !== key));
		assert.throws(() => normalize(tools, { ...call, arguments: partial }), { reason: 'missing-field' });
	}
});

test('native provider transcript and JSON catalog use the same validator CLI and Python envelope', async () => {
	const tools = toolsFor(policy);
	const model = { provider: 'fixture', id: 'model' };
	const message = await propose({ model }, '', '', 'synthetic', 'off', (_, context) => {
		assert.deepEqual(getCurrentTools(context.messages), tools);
		return {
			result: async () => ({ role: 'assistant', provider: model.provider, model: model.id, stopReason: 'toolUse',
				content: [{ type: 'toolCall', id: 'one', ...call }] }),
			async *[Symbol.asyncIterator]() {
				yield { type: 'toolcall_delta', contentIndex: 0, delta: JSON.stringify(args) };
			},
		};
	}, tools);
	const input = JSON.stringify({ policy, message, call, tools });
	execFileSync('python3', ['-B', '-c', `
import json, sys, time
from vm_proposal import decode, schema, Rejection
request = json.load(sys.stdin)
policy, call = request['policy'], request['call']
deadline = time.monotonic() + 30
assert schema({}, deadline, policy=policy) == request['tools']
for native in (True, False):
    message = request['message'] if native else dict(stopReason='stop', content=[dict(type='text', text=json.dumps(call))])
    assert decode({}, deadline, policy, message, native) == {'readInput': call['arguments']}
    try:
        decode({}, deadline, {}, message, native)
    except Rejection as error:
        assert error.detail == 'tool-unavailable'
    else:
        raise AssertionError('legacy policy accepted read_input')
`], { cwd: new URL('../scripts/', import.meta.url), input });
});
