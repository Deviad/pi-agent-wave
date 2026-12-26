import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { normalize, toolsFor } from '../scripts/vm-tools.mjs';

const legacy = { readOnly: true, reads: 1, check: true };
const policy = { ...legacy, inspectionV2: true, readOutput: true };
const request = { version: 2, id: 'Req_1-a' };
const reads = [{ read: 'file', offset: 0 }];
const check = 'print(1)';
const output = { ...request, handle: 'opaque', stream: 'stdout', cursor: null };
const cases = [
	{ name: 'read_output', args: output, key: 'readOutput' },
	{ name: 'read_files', args: { ...request, reads }, key: 'readFiles' },
	{ name: 'run_check', args: { ...request, check }, key: 'runCheck' },
];

test('inspection flags are independent literal opt-ins and do not grant reads or checks', () => {
	for (const flag of [undefined, false, 1, 'true', null]) {
		const tools = toolsFor({ ...legacy, inspectionV2: flag, readOutput: flag });
		assert.deepEqual(tools, toolsFor(legacy));
		assert.deepEqual(normalize(tools, { name: 'read_files', arguments: { reads } }), reads);
		assert.deepEqual(normalize(tools, { name: 'run_check', arguments: { check } }), { check });
		for (const { name, args } of cases) assert.throws(() => normalize(tools, { name, arguments: args }));
	}
	const onlyOutput = toolsFor({ readOnly: true, readOutput: true, inspectionV2: true });
	assert.deepEqual(onlyOutput.map(tool => tool.name), ['read_output', 'submit_answer']);
	assert.deepEqual(normalize(toolsFor({ ...legacy, readOutput: true }), { name: 'run_check', arguments: { check } }), { check });
	assert.throws(() => normalize(toolsFor({ ...legacy, inspectionV2: true }), { name: 'read_output', arguments: output }), { reason: 'tool-unavailable' });
});

test('v2 requires exact fields, bounded request IDs and the existing read and check constraints', () => {
	const tools = toolsFor(policy);
	for (const { name, args, key } of cases) {
		const valid = { ...args, id: 'a'.repeat(64) };
		assert.deepEqual(normalize(tools, { name, arguments: valid }), { [key]: valid });
		for (const field of Object.keys(args)) {
			const partial = Object.fromEntries(Object.entries(args).filter(([k]) => k !== field));
			assert.throws(() => normalize(tools, { name, arguments: partial }), { reason: 'missing-field' });
		}
		for (const change of [{ id: '' }, { id: 'x.y' }, { id: 'a'.repeat(65) }, { version: '2' }, { extra: true }]) {
			assert.throws(() => normalize(tools, { name, arguments: { ...args, ...change } }), { reason: 'schema-policy' });
		}
	}
	const next = { ...output, stream: 'stderr', cursor: 'next' };
	assert.deepEqual(normalize(tools, { name: 'read_output', arguments: next }), { readOutput: next });
	for (const change of [{ stream: 'both' }, { handle: null }, { cursor: 1 }]) {
		assert.throws(() => normalize(tools, { name: 'read_output', arguments: { ...output, ...change } }));
	}
	for (const items of [[], [...reads, ...reads], [{ read: 'file', offset: -1 }]]) {
		assert.throws(() => normalize(tools, { name: 'read_files', arguments: { ...request, reads: items } }));
	}
	for (const source of ['', 'a'.repeat(32769)]) {
		assert.throws(() => normalize(tools, { name: 'run_check', arguments: { ...request, check: source } }));
	}
});

test('Python decodes native and JSON inspection calls identically without legacy downgrade', () => {
	execFileSync('python3', ['-B', '-c', `
import json, sys, time
from vm_proposal import decode, normalized, Rejection
policy, legacy, cases = json.load(sys.stdin)
deadline = time.monotonic() + 30
for case in cases:
    name, args = case['name'], case['args']
    expected = {case['key']: args}
    old = {k: v for k, v in args.items() if k not in ('version', 'id')}
    old_result = old.get('reads', old)
    assert not normalized(dict(name=name, arguments=args), old_result)
    for native in (True, False):
        for fields, active, result in [(args, policy, expected), (args, legacy, None), (old, policy, None),
                                       (old, legacy, None if name == 'read_output' else old_result)]:
            call = dict(name=name, arguments=fields)
            block = (dict(type='toolCall', rawArguments=json.dumps(fields), **call) if native
                     else dict(type='text', text=json.dumps(call)))
            try:
                value = decode({}, deadline, active, dict(stopReason='stop', content=[block]), native)
            except Rejection as error:
                assert result is None and error.reason == 'schema-policy', (name, error.reason)
            else:
                assert result is not None and value == result, (name, value)
`], { cwd: new URL('../scripts/', import.meta.url), input: JSON.stringify([policy, legacy, cases]) });
});
