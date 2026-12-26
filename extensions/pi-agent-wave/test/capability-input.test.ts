import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { initializePreparedRun, materializeRuntimeEvidence } from '../index.ts';
import * as inputs from '../lib/run-inputs.ts';
import { DEFAULT_AUTO_POLICY, GraphStore } from '../store.ts';

const text = 'frozen π';
const identity = { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
function scratch() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'capability-input-')));
	const path = join(root, 'fixture');
	writeFileSync(path, text);
	return { root, path };
}

test('only explicit booleans and approved UTF-8 text can opt in', t => {
	const { root, path } = scratch();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const record = { name: 'fixture', sourcePath: path, ...identity };
	for (const modelReadable of [1, 'true', null]) {
		assert.throws(() => inputs.parseRunInputs([{ ...record, modelReadable }]), /modelReadable/);
		assert.throws(() => inputs.captureRunInputs(JSON.parse(JSON.stringify([{ name: 'fixture', path, modelReadable }]))), /modelReadable/);
	}
	for (const binary of [Buffer.from([255]), Buffer.from([0])]) {
		writeFileSync(path, binary);
		assert.throws(() => inputs.captureRunInputs([{ name: 'fixture', path, modelReadable: true }]), /UTF-8/);
		assert.deepEqual(inputs.captureRunInputs([{ name: 'fixture', path }])[0]?.content, binary);
	}
});

test('init freezes approval with identity, retains legacy shape and delivers only approved identity to broker', t => {
	const { root, path } = scratch();
	const store = new GraphStore({ dbPath: join(root, 'graph.db') });
	t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
	const declared = [{ name: 'fixture', path, modelReadable: true }, { name: 'hidden', path: join(root, 'hidden'), modelReadable: false }, { name: 'inputs', path: join(root, 'old') }];
	for (const input of declared.slice(1)) writeFileSync(input.path, 'private');
	const request = { story: 'inspect', task: 'Read fixtures', graph: 'research' as const, inputs: declared };
	const { runId } = initializePreparedRun(store, request, DEFAULT_AUTO_POLICY, root);
	writeFileSync(path, 'changed');
	const records = store.runInputs(runId);
	assert.deepEqual(records.map(i => i.modelReadable), [true, false, undefined]);
	const copies = materializeRuntimeEvidence(store, runId, join(root, 'attempt')).inputs;
	const manifest = inputs.vmInputManifest(records, copies);
	const encoded = { fixture: Buffer.from(text).toString('base64'), hidden: 'cHJpdmF0ZQ==', inputs: 'cHJpdmF0ZQ==' };
	assert.deepEqual(manifest, { inputs: encoded, readableInputs: { fixture: identity } });
	assert.deepEqual(inputs.vmInputManifest(records.slice(1), copies.slice(1)), { hidden: encoded.hidden, inputs: encoded.inputs });
	writeFileSync(join(root, 'vm-inputs.json'), JSON.stringify(manifest));
	execFileSync('python3', ['-B', '-c', brokerCheck, root], { cwd: join(import.meta.dirname, '../scripts'), env: { PATH: process.env.PATH, HOME: root } });
});

test('unsupported runs reject readable declarations before retention', t => {
	const { root, path } = scratch();
	const store = new GraphStore({ dbPath: join(root, 'graph.db') });
	t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
	const request = { story: 'blocked', task: 'Read fixture', graph: 'build' as const, inputs: [{ name: 'fixture', path, modelReadable: true }] };
	for (const options of [{ reviewPaths: ['fixture'] }, { adaptiveBuild: { version: 1, enabled: true } }, { graph: 'operations' as const }, { sourceGrant: 'a'.repeat(64) }, { hostServices: ['snapshot'] }]) {
		assert.throws(() => initializePreparedRun(store, { ...request, ...options }, DEFAULT_AUTO_POLICY, root), /modelReadable/);
	}
	const network = process.env.PI_WAVE_VM_NETWORK;
	try {
		process.env.PI_WAVE_VM_NETWORK = 'nat';
		assert.throws(() => initializePreparedRun(store, { ...request, graph: 'research' }, DEFAULT_AUTO_POLICY, root), /modelReadable/);
	} finally {
		if (network === undefined) delete process.env.PI_WAVE_VM_NETWORK;
		else process.env.PI_WAVE_VM_NETWORK = network;
	}
});

const brokerCheck = `
import json, sys
from pathlib import Path
from unittest.mock import patch
import vm_dispatch as vm
root = Path(sys.argv[1])
inputs, readable = vm.load_inputs(root / 'vm-inputs.json')
resource = dict(attempt_dir=str(root), base_dir=str(root), owned_paths=[], read_only=True,
                base_revision='vm-create-only', run_id='run', operation_id='op', acpx_attempt_key='test', worker_config=str(root/'config'), worker_launcher=str(root/'launcher'))
config = dict(noTerminal=False, selectedModel='test', node='search', agent='pi', acpxExecutable='stub',
              workflow=dict(version=1, graph='research', inputBudget=50000))
(root/'cancel-config.json').write_text('{}')
with patch.object(vm, 'checked'), patch.object(vm.shutil, 'which', return_value='pi'):
    def run(data=inputs, approved=readable, **extra):
        vm.configure(dict(resource, **extra), config.copy(), str(root), None, 'node', inputs=data, readable_inputs=approved)
    run()
    spec = json.loads((root/'vm.json').read_bytes())
    assert spec['readableInputs'] == readable and spec['inputs'] == inputs
    for kwargs in [dict(vm_nat=True), dict(vm_command={}), dict(host_services=[{}]),
                   dict(data=dict(inputs, fixture='YWJj')), dict(approved={'unknown': readable['fixture']})]:
        try:
            run(**kwargs)
        except ValueError as error:
            assert 'readable' in str(error)
        else:
            raise AssertionError(kwargs)
    (root/'vm-inputs.json').write_text(json.dumps(inputs))
    assert vm.load_inputs(root/'vm-inputs.json') == (inputs, None)
    (root/'broker').rmdir()
    run(approved=None)
    assert 'readableInputs' not in json.loads((root/'vm.json').read_bytes())
`;
