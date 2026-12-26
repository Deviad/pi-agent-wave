import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { propose } from '../scripts/vm-provider.mjs';
import { normalize, toolsFor } from '../scripts/vm-tools.mjs';

const policy = { workspace: true, inspectionV2: true, readOnly: false, check: true };
const file = { version: 2, id: 'Req_1-a', path: 'src/file' };
const cases = [
	{ name: 'workspace_read', key: 'workspaceRead', args: { ...file, offset: 0 },
		invalid: [{ path: '' }, { offset: -1 }, { offset: 0.5 }] },
	{ name: 'workspace_edit', key: 'workspaceEdit',
		args: { ...file, expectedDigest: 'a'.repeat(64), replacements: [{ old: 'a', new: '' }, { old: 'b', new: 'c' }] },
		invalid: [{ expectedDigest: 'bad' }, { replacements: [] }, { replacements: [{ old: 'a' }] },
			{ replacements: [{ old: 'a', new: 1 }] }, { replacements: [{ old: 'a', new: '', extra: true }] }] },
	{ name: 'workspace_run', key: 'workspaceRun',
		args: { version: 2, id: 'Run', argv: ['python3', '-V'], cwd: '.', timeoutMs: 20000 },
		invalid: [{ argv: [] }, { argv: [1] }, { cwd: '' }, { timeoutMs: 0 }, { timeoutMs: 20001 }, { timeoutMs: 1.5 }] },
];

test('workspace proposals require literal writable v2 opt-in and run additionally requires check', () => {
	for (const field of Object.keys(policy)) {
		for (const value of [undefined, null, field === 'readOnly', 0, 1, 'true', 'false']) {
			const tools = toolsFor({ ...policy, [field]: value });
			for (const { name, args } of cases) {
				const offered = field === 'check' && name !== 'workspace_run';
				assert.equal(tools.some(tool => tool.name === name), offered, `${field}=${value}: ${name}`);
				if (!offered) assert.throws(() => normalize(tools, { name, arguments: args }), { reason: 'tool-unavailable' });
			}
		}
	}
});

test('workspace proposals enforce exact v2 fields, nested replacements and command bounds', () => {
	const tools = toolsFor(policy);
	const create = { ...file, expectedDigest: 'absent', replacements: [{ old: '', new: 'text' }] };
	assert.deepEqual(normalize(tools, { name: 'workspace_edit', arguments: create }), { workspaceEdit: create });
	for (const { name, key, args, invalid } of cases) {
		assert.deepEqual(normalize(tools, { name, arguments: args }), { [key]: args });
		for (const field of Object.keys(args)) {
			const partial = Object.fromEntries(Object.entries(args).filter(([k]) => k !== field));
			assert.throws(() => normalize(tools, { name, arguments: partial }), { reason: 'missing-field' });
		}
		for (const change of [{ version: 1 }, { id: 'a.b' }, { id: 'a'.repeat(65) }, { extra: true }, ...invalid]) {
			assert.throws(() => normalize(tools, { name, arguments: { ...args, ...change } }));
		}
	}
});

test('Pi native conversion and JSON proposals decode through the same workspace catalog', async () => {
	const tools = toolsFor(policy);
	const model = { provider: 'fixture', id: 'model' };
	const samples = [];
	for (const { name, key, args } of cases) {
		const call = { name, arguments: args };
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
		samples.push({ call, key, message });
	}
	execFileSync('python3', ['-B', '-c', `
import json, sys, time
from vm_proposal import decode, normalized, schema, Rejection
policy, tools, samples = json.load(sys.stdin)
deadline = time.monotonic() + 30
assert schema({}, deadline, policy=policy) == tools
for sample in samples:
    call, key = sample['call'], sample['key']
    expected = {key: call['arguments']}
    assert not normalized(call, call['arguments'])
    for native in (True, False):
        message = sample['message'] if native else dict(stopReason='stop', content=[dict(type='text', text=json.dumps(call))])
        assert decode({}, deadline, policy, message, native) == expected
        try:
            decode({}, deadline, dict(policy, workspace=False), message, native)
        except Rejection as error:
            assert error.detail == 'tool-unavailable'
        else:
            raise AssertionError(call['name'])
`], { cwd: new URL('../scripts/', import.meta.url), input: JSON.stringify([policy, tools, samples]) });
});
