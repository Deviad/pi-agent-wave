import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepare, preview, requireValid, reviewWithUI, type PreparationRequest } from '../lib/adaptive/preparation.ts';
import { runtimeDigest } from '../lib/runtime-results.ts';
import { renderNovel } from '../lib/adaptive/novel-check.ts';

function home(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), 'approval-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
const now = 100000;
function request(...lines: string[]): PreparationRequest {
	return { root: '/synthetic', revision: 'a'.repeat(40), recovery: true, windows: {}, policyDigest: 'b'.repeat(64),
		environmentDigest: 'c'.repeat(64), inputsDigest: 'd'.repeat(64),
		documents: [{ name: 'tasks.md', text: `### US-001: Configuration\n\n${lines.map(line => `- [ ] ${line}`).join('\n')}` }] };
}
const unknown = 'Set the default format in format.json to pdf.';
const proposal = { path: 'format.json', property: 'format', equals: 'pdf' };
function operator(choices: string[], input = JSON.stringify(proposal)) {
	const pages: string[] = [];
	return { pages, ui: { mode: 'tui' as const, hasUI: true, ui: { editor: async () => input, confirm: async () => true,
		select: async (title: string, options: string[]) => {
			pages.push(title);
			return options.includes('Next') ? 'Next' : choices.shift();
		} } } };
}

test('preview never seals; catalog proofs are ordered and sealed authority is checked', t => {
	const dir = home(t);
	const req = request('Preserve command status and report private elapsed time in timer.py with a failing test in tests/test_timer.py.');
	const before = preview(req, dir, now);
	assert.equal(before.status, 'ready');
	assert.deepEqual(readdirSync(dir), []);
	assert.throws(() => requireValid(before.id, before.receipts, dir, now));
	const ready = prepare(req, dir, now);
	assert.deepEqual(ready, before);
	const [red, green] = before.authority.units;
	assert.deepEqual(green.after, [red.id]);
	assert.equal(before.fixtures.length, 2);
	requireValid(before.id, before.receipts, dir, now);
	assert.throws(() => requireValid(before.id, [], dir, now));
});

test('renderer enforces bounds even outside review and keeps scalar types distinct', () => {
	for (const bad of [{ path: 'code.py' }, { equals: 1.5 }, { fixture: 'print(1)' }, { property: 'a.b' }]) {
		assert.throws(() => renderNovel({ ...proposal, ...bad }), /Invalid novel/);
	}
	const scalars = ['pdf', 'true', true, false, 1, 0, null, '', '"\\'.repeat(128)];
	const proofs = scalars.map(equals => renderNovel({ ...proposal, equals }));
	assert.equal(new Set(proofs.map(p => p.fixture)).size, scalars.length);
	for (const [i, proof] of proofs.entries()) {
		assert.equal(proof.assertions[0].equals, JSON.stringify(scalars[i]));
		assert.equal(proof.controls.good[proposal.path], JSON.stringify({ format: scalars[i] }));
		assert.notDeepEqual(proof.controls.good, proof.controls.bad);
	}
});

test('read-only preview directs operators to init before approval', t => {
	const dir = home(t), req = request(unknown);
	const result = preview(req, dir, now);
	assert.equal(result.status, 'needs_approval');
	assert.match(result.reason, /read-only.*init.*approval/i);
	assert.deepEqual(readdirSync(dir), []);
	const pending = prepare(req, dir, now);
	assert.equal(pending.status, 'needs_approval');
	assert.ok(pending.reason.includes(`/graph approval ${result.id}`));
});

test('A04/A13: resolve lasting targets across approvals and templates before sealing', async t => {
	const trusted = 'Set the default locale in settings.json to en-GB.';
	for (const [first, property, equals, conflict] of [
		[trusted, 'locale', 'it-IT', true], [trusted, 'locale', 'en-GB', false], [trusted, 'label', 'it-IT', false],
		['Enable reporting in settings.json.', 'locale', 'true', true],
	] as const) {
		const dir = home(t), req = request(first, 'Record the regional preference in settings.json.');
		const {id} = prepare(req, dir, now);
		for (const expected of first === trusted ? [equals] : [true, equals]) {
			const op = operator(['Approve'], JSON.stringify({path:'settings.json', property, equals: expected}));
			await reviewWithUI(id, op.ui, dir, () => now);
		}
		const result = prepare(req, dir, now);
		if (conflict) {
			assert.equal(result.status, 'needs_clarification');
			assert.match(result.reason, /Conflicting requirements.*tasks.md.*regional/);
		} else assert.equal(result.status, 'ready');
	}
});

test('constant-success Python cannot enter review or receive a receipt', async t => {
	const dir = home(t), req = request(unknown), { id } = prepare(req, dir, now);
	const legacy = { paths: ['format.json'], fixture: 'print(\'{"setup":"ok","format":"pdf"}\')',
		assertions: [{ key: 'format', equals: 'pdf' }], expectedExit: 0 };
	const op = operator(['Approve'], JSON.stringify(legacy));
	await assert.rejects(reviewWithUI(id, op.ui, dir, () => now), /Invalid novel/);
	assert.deepEqual(op.pages, []);
	assert.equal(prepare(req, dir, now).status, 'needs_approval');
});

test('explicit approval shows complete binding, survives resume, expires and revokes', async t => {
	const dir = home(t), req = request(unknown);
	const pending = prepare(req, dir, now);
	assert.equal(pending.status, 'needs_approval');
	const { id } = pending;
	await assert.rejects(reviewWithUI(id, { ...operator(['Approve']).ui, mode: 'rpc' }, dir, () => now), /interactive/);
	await assert.rejects(reviewWithUI(id, { ...operator(['Approve']).ui, hasUI: false }, dir, () => now), /interactive/);
	await reviewWithUI(id, operator([]).ui, dir, () => now);
	assert.equal(preview(req, dir, now).status, 'needs_approval');
	const op = operator(['Approve']);
	await reviewWithUI(id, op.ui, dir, () => now);
	const display = op.pages.join('');
	for (const part of [unknown, JSON.stringify(proposal), 'controls', 'assertions', 'expectedExit', 'sideEffects', 'limits', 'digest', req.environmentDigest]) assert.ok(display.includes(part), part);
	const sealed = prepare(req, dir, now);
	assert.equal(sealed.status, 'ready');
	assert.deepEqual(prepare(req, dir, now), sealed);
	assert.ok(display.includes(JSON.stringify(sealed.fixtures[0].content)));
	assert.ok(display.includes(sealed.authority.units[0].check.digest));
	assert.deepEqual(sealed.authority.units[0].paths, [proposal.path]);
	await assert.rejects(reviewWithUI(id, op.ui, dir, () => now), /sealed/);
	assert.throws(() => requireValid(id, [...sealed.receipts].reverse(), dir, now), /receipts/);
	assert.notEqual(preview(request(unknown + ' Changed.'), dir, now).id, id);
	requireValid(id, sealed.receipts, dir, now);
	for (const key of ['revision', 'policyDigest', 'inputsDigest', 'environmentDigest', 'root']) {
		const changed = preview({ ...req, [key]: 'changed' }, dir, now);
		assert.notEqual(changed.id, id);
		assert.notEqual(changed.status, 'ready');
	}
	assert.throws(() => requireValid(id, sealed.receipts, dir, now + 86400000), /expired/);
	await reviewWithUI(`${id} revoke`, op.ui, dir, () => now);
	assert.throws(() => requireValid(id, sealed.receipts, dir, now), /revoked/);
	assert.equal(prepare(req, dir, now).status, 'blocked');
});

test('manual and live obligations stay pending and model decision fields are rejected', t => {
	const dir = home(t);
	const req = request('Set the default locale in settings.json to en-GB.', 'Manually inspect the font in font.json.', 'Check the live deployment.');
	const ready = preview(req, dir, now);
	assert.equal(ready.status, 'ready');
	assert.deepEqual(ready.pending.map(c => c.kind), ['manual', 'live']);
	assert.equal(ready.authority.units.length, 1);
	const injected = { ...req, approved: true };
	assert.equal(prepare(injected, dir, now).status, 'blocked');
	assert.deepEqual(readdirSync(dir), []);
});

test('A03/A04: nested acceptance headings cannot disappear during preparation', t => {
	const dir = home(t);
	const locale = 'Set the default locale in settings.json to en-GB.';
	const manual = 'Manual review must confirm the locale change.';
	const live = 'Live validation must confirm the default.';
	const check = (heading: string) => preview({ ...request(locale), documents: [{ name: 'tasks.md',
		text: `## US-001: Locale\n### Acceptance Criteria\n#### ${heading}\n- [ ] ${locale}` }] }, dir, now);
	const ready = check(`${manual}\n#### ${live}`);
	assert.equal(ready.status, 'ready');
	assert.deepEqual(ready.pending.map(c => [c.kind, c.text]), [['manual', manual], ['live', live]]);
	assert.equal(ready.authority.units.length, 1);
	const conflict = check(locale.replace('en-GB', 'it-IT'));
	assert.equal(conflict.status, 'needs_clarification');
	assert.match(conflict.reason, /Conflicting requirements.*it-IT.*en-GB/);
	assert.deepEqual(readdirSync(dir), []);
});

test('A03/A04: underlined and field acceptance labels preserve pending checks and conflicts', t => {
	const dir = home(t);
	const locale = 'Set the default locale in settings.json to en-GB.';
	const manual = 'Manual review must confirm the locale change.';
	const live = 'Live validation must confirm the default.';
	for (const label of ['Acceptance Criteria\n-------------------', 'Acceptance Criteria\n===',
		'Acceptance Criteria:', '**Acceptance Criteria:**', '__Acceptance Criteria__:', '*Requirements*']) {
		const check = (heading: string) => preview({ ...request(locale), documents: [{ name: 'tasks.md',
			text: `# Locale\n\n${label}\n\n### ${heading}\n- [ ] ${locale}` }] }, dir, now);
		const ready = check(`${manual}\n### ${live}`);
		assert.equal(ready.status, 'ready', label);
		assert.deepEqual(ready.pending.map(c => [c.kind, c.text]), [['manual', manual], ['live', live]], label);
		assert.equal(ready.authority.units.length, 1);
		const conflict = check(locale.replace('en-GB', 'it-IT'));
		assert.equal(conflict.status, 'needs_clarification', label);
		assert.match(conflict.reason, /Conflicting requirements.*it-IT.*en-GB/);
	}
	assert.deepEqual(readdirSync(dir), []);
});

test('mixed denial blocks batch and cannot be overwritten', async t => {
	const dir = home(t), req = request(unknown, 'Set the default font in font.json to serif.');
	const { id } = prepare(req, dir, now);
	await reviewWithUI(id, operator(['Approve', 'Deny']).ui, dir, () => now);
	const result = prepare(req, dir, now);
	assert.equal(result.status, 'blocked');
	assert.match(result.reason, /denied/);
	assert.throws(() => requireValid(id, [], dir, now));
});

test('loss of a frozen check cannot reopen intake or reuse a receipt', async t => {
	const dir = home(t), req = request(unknown), { id } = prepare(req, dir, now);
	const { ui } = operator(['Approve']);
	await reviewWithUI(id, ui, dir, () => now);
	const sealed = prepare(req, dir, now);
	assert.equal(sealed.status, 'ready');
	rmSync(join(dir, 'automatic-approvals', id, 'decision-0'));
	assert.throws(() => requireValid(id, sealed.receipts, dir, now), /fresh preparation/);
	await assert.rejects(reviewWithUI(id, ui, dir, () => now), /sealed/);
	assert.equal(prepare(req, dir, now).status, 'blocked');
});

test('invalid proposals and altered private decisions cannot authorize', async t => {
	const dir = home(t), req = request(unknown), { id } = prepare(req, dir, now);
	for (const bad of [{ approved: true }, { path: '../escape.json' }, { path: 'code.py' }, { property: '' },
		{ property: 'a'.repeat(65) }, { equals: {} }, { equals: [] }, { equals: 1.5 }, { equals: 1e20 },
		{ equals: 'x'.repeat(257) }, { fixture: 'print(1)' }, { fixture: 'x'.repeat(65537) }, { assertions: [] }]) {
		await assert.rejects(reviewWithUI(id, operator(['Approve'], JSON.stringify({ ...proposal, ...bad })).ui, dir, () => now));
		assert.equal(preview(req, dir, now).status, 'needs_approval');
	}
	await reviewWithUI(id, operator(['Approve']).ui, dir, () => now);
	const folder = join(dir, 'automatic-approvals', id);
	assert.equal(statSync(folder).mode & 0o777, 0o700);
	const file = join(folder, 'decision-0');
	assert.equal(statSync(file).mode & 0o777, 0o600);
	const original = readFileSync(file, 'utf8');
	const { value } = JSON.parse(original.replace('"pdf"', '"txt"'));
	writeFileSync(file, JSON.stringify({ value, digest: runtimeDigest({ id, key: 'decision-0', value }) }));
	const changed = prepare(req, dir, now);
	assert.equal(changed.status, 'blocked');
	assert.match(changed.reason, /binding changed/);
	writeFileSync(file, '{}');
	assert.equal(prepare(req, dir, now).status, 'blocked');
});
