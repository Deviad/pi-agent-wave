import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import { test } from 'node:test';
import { renderAgentDetail } from '../agent-list.ts';
import { viewerPlan } from '../lib/worker-view.ts';
import { GraphStore } from '../store.ts';
import { automaticView, type AutomaticFacts } from '../lib/adaptive/automatic-view.ts';
import type { VmProgress } from '../lib/vm-progress.ts';

const facts: AutomaticFacts = { mode: 'auto', reason: 'compatible', storyId: 'us-013', steps: ['red', 'green'], pending: 2, recovery: 'reverify' };
const progress: VmProgress = {
	sequence: 1, at: 1, calls: 1, phase: 'provider', snapshot: 'inline', reads: 0, repeats: 0, correction: false, reason: null,
	adaptive: { step: 'green', event: 'step_started', verified: 1, verifiedAt: 1, queued: null, callsLeft: 1, timeLeft: 1 },
};

test('only matching plan steps supply counts; observation does not change frozen facts', () => {
	const original = structuredClone({ facts, progress });
	assert.equal(automaticView(undefined, progress), undefined);
	assert.equal(automaticView(facts, progress), 'mode auto (compatible) · story us-013 · step green · verified 1 · remaining 1 · pending approval 2 · recovery reverify');
	assert.equal(automaticView(facts, progress), automaticView(facts, progress));
	assert.deepEqual({ facts, progress }, original);
	for (const steps of [['red'], []]) {
		assert.equal(automaticView({ ...facts, steps }, progress), automaticView({ ...facts, steps }));
	}
	assert.match(automaticView({ ...facts, mode: 'ordinary', steps: [], recovery: 'off' })!, /mode ordinary .*recovery off/);
});

test('missing telemetry is unknown, not a passed check or a grant to recover', () => {
	assert.match(automaticView(facts)!, /step - · verified \? · remaining \?/);
	assert.match(automaticView({ ...facts, mode: 'v1', reason: 'manual', recovery: 'off' }, progress)!, /mode v1 \(manual\).*recovery off/);
	for (const verified of [-1, 0.3, 3]) {
		assert.equal(automaticView(facts, { ...progress, adaptive: { ...progress.adaptive!, verified } }), automaticView(facts));
	}
	const hidden = automaticView({ ...facts, reason: 'sensitive', storyId: 'sensitive', pending: -1 })!;
	assert.doesNotMatch(hidden, /sensitive|-1/);
});

test('never print arbitrary strings, overrides, control bytes or out-of-range counts', () => {
	for (const secret of ['cat /private/key', 'x\n\x1b[2J', 'Bearer abc', 'a'.repeat(500), 'x\u202e', 'token=secret']) {
		const line = automaticView({ ...facts, reason: secret, storyId: secret, steps: [secret] }, {
			...progress, adaptive: { ...progress.adaptive!, step: secret, verified: 3 },
		})!;
		assert.doesNotMatch(line, /cat|private|Bearer|aaa|token|secret|[\p{Cc}\p{Cf}]|verified 3|remaining -/u);
		assert.ok(line.length < 300);
	}
});

test('reopening a read-only worker tab preserves an opted-out decision without advancing work', (t) => {
	const home = mkdtempSync(join(tmpdir(), 'automatic-view-'));
	const dbPath = join(home, 'graph.db');
	const previous = process.env;
	process.env = { PATH: previous.PATH, HOME: home, PI_CODING_AGENT_DIR: home, DELEGATE_GRAPH_DB: dbPath };
	t.after(() => { process.env = previous; rmSync(home, { recursive: true, force: true }); });
	const store = new GraphStore({ dbPath });
	try {
		const model = 'openai-codex/gpt-5.6-sol';
		const { runId } = store.initRun('demo', 'build', 'Plan', {
			input: { kind: 'model', model, reason: 'test' },
			routes: [{ role: 'thinker', tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null }],
		}, undefined, { adaptiveBuild: { version: 2, mode: 'off' } });
		const before = store.operations(runId, true);
		const expected = store.automaticView(runId, before[0].id);
		assert.equal(expected?.reason, 'opt-out');
		process.env.PI_WAVE_AUTOMATIC_BUILD = '1';
		for (let open = 0; open < 2; open++) {
			const tab = GraphStore.openForViewing(dbPath);
			try { assert.deepEqual(tab.automaticView(runId, before[0].id), expected); }
			finally { tab.close(); }
		}
		assert.deepEqual(store.operations(runId, true), before);
	} finally { store.close(); }
});

for (const width of [38, 160]) test(`private Pi terminal: list and worker tab agree at ${width} columns`, (t) => {
	const home = mkdtempSync(join(tmpdir(), 'automatic-terminal-'));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const helper = join(import.meta.dirname, 'support/automatic-terminal');
	const child = spawnSync('python3', [`${helper}.py`, String(width), process.execPath, '--experimental-strip-types', `${helper}.ts`], {
		cwd: home, encoding: 'utf8', timeout: 8000,
		env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: home, DELEGATE_GRAPH_DB: join(home, 'test.db'), TERM: 'xterm-256color' },
	});
	assert.equal(child.status, 0, child.error?.message ?? child.stderr);
	const screen = stripVTControlCharacters(child.stdout).replaceAll('\r', '');
	const start = `Pi ${width} columns`;
	assert.ok(screen.includes(start) && screen.includes('End sample'));
	const frame = screen.slice(screen.indexOf(start), screen.indexOf('End sample')).split('\n').map(line => line.trimEnd());
	assert.ok(frame.every(line => visibleWidth(line) <= width && !/[\p{Cc}\p{Cf}]/u.test(line)));
	const parts = frame.join(' ').split('Worker tab');
	assert.equal(parts.length, 2);
	for (const part of parts) assert.ok(part.includes(automaticView(facts, progress)!));
	const detail = renderAgentDetail({
		number: 1, agentName: 'demo', runId: 'run', runStatus: 'active', operationId: 'op', node: 'implement', role: 'coder',
		transport: 'headless', model: 'offline', processState: 'Running', lifecycleDetail: 'active', acceptance: 'pending',
		task: 'cat /private/key', automatic: automaticView(facts, progress), liveOutput: [], liveOutputNote: null, answer: null, answerNote: null,
	}, null, false, width);
	assert.doesNotMatch(detail.join(' '), /private/);
	assert.ok(detail.join(' ').includes(automaticView(facts, progress)!));
	assert.equal(viewerPlan(undefined, progress, width), undefined);
});
