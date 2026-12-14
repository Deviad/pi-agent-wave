import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureViewer, viewerLabel, viewerState, terminalText } from '../lib/worker-view.ts';

const view = { workspace: 'w1', db: '/private/db', key: 'attempt', role: 'reviewer' };

test('viewer starts unfocused once across resume, never passes task or identity into shell', async () => {
	const tabs: {label: string}[] = [];
	const commands: string[][] = [];
	const run = async (...argv: string[]) => {
		commands.push(argv);
		if (argv[1] === 'list') return JSON.stringify({result: {tabs}});
		if (argv[1] === 'create') {
			assert.ok(argv.includes('--no-focus'));
			tabs.push({label: argv[argv.indexOf('--label') + 1]});
			return JSON.stringify({result: {tab: {tab_id: 't'}, root_pane: {pane_id: 'p'}}});
		}
		return '';
	};
	const input = {...view, key: 'attempt; echo injected'};
	assert.ok(await ensureViewer(input, run));
	assert.ok(await ensureViewer(input, run));
	assert.deepEqual(commands.map(x => x[1]), ['list','create','run','list']);
	assert.doesNotMatch(commands[2].join(' '), /injected/);
	assert.notEqual(viewerLabel(view), viewerLabel({...view, db: '/other'}));
});

test('failed pane launch cleans only its newly created tab, falls back inline', async () => {
	const calls: string[][] = [];
	assert.equal(await ensureViewer(view, async (...argv) => {
		calls.push(argv);
		if (argv[1] === 'list') return '{"result":{"tabs":[]}}';
		if (argv[1] === 'create') return '{"result":{"tab":{"tab_id":"new"},"root_pane":{"pane_id":"p"}}}';
		throw new Error('unavailable');
	}), false);
	assert.deepEqual(calls.at(-1), ['tab','close','new']);
});

test('only successful capture exits, not failure, cancellation or empty exit', () => {
	assert.equal(viewerState(null, null, null), 'running');
	assert.equal(viewerState(null, null, 'failed'), 'failed');
	assert.equal(viewerState('exited', 'candidate', null), 'captured');
	for (const kind of ['failed','cancelled','interrupted','exited']) assert.equal(viewerState(kind, null, null), 'failed');
	assert.equal(terminalText('\x1b]52;bad\x07\r\u009b'), ']52;bad');
});
