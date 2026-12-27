import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { indexStories } from '../lib/adaptive/story-index.ts';

const doc = (text: string, name = 'tasks.md') => ({ name, text });
const base = '### US-001: Echo\n- [x] Echo returns café.\n- [ ] Manual: inspect echo.';
const next = '### US002: Repeat\n**Depends on:** US-001\n- [ ] Live: verify on production.';

test('A03: raw UTF-8 spans, checked and pending obligations, fences and stable references', () => {
	const source = doc(['# 🚀', base, '````md', '```', '### US-099: Example', '- [ ] Ignore me', '````',
		'~~~', '- [x] Ignore me too', '~~~', next].join('\n').replaceAll('\n', '\r\n'));
	const index = indexStories([source]);
	assert.deepEqual(indexStories([source]), index);
	assert.deepEqual(index.criteria.map(c => [c.storyId, c.kind]), [['us-001', 'automatic'], ['us-001', 'manual'], ['us-002', 'live']]);
	for (const c of index.criteria) {
		assert.equal(c.digest, createHash('sha256').update(source.text).digest('hex'));
		assert.equal(Buffer.from(source.text).subarray(c.start, c.end).toString(), c.text);
		assert.match(c.id, /^[a-z0-9-]{1,64}$/);
	}
	assert.deepEqual(index.criteria[2].after, index.criteria.slice(0, 2).map(c => c.id));
	assert.notEqual(indexStories([doc(source.text + '\n')]).digest, index.digest);
});

test('A03: repeated titles and IDs need qualified scope, stable across document order', () => {
	const a = doc(base, 'a.md');
	const b = doc(base + '\n' + next, 'b.md');
	const all = indexStories([a, b]);
	assert.equal(new Set(all.criteria.map(c => c.id)).size, 5);
	for (const key of ['Echo', 'US001']) assert.throws(() => indexStories([a, b], [key]), /needs_clarification.*a.md.*b.md/);
	const selected = indexStories([a, b], ['b.md#US-002', 'b.md#Echo']);
	assert.deepEqual(selected.criteria, all.criteria.slice(2));
	assert.deepEqual(indexStories([b, a], [selected.criteria[0].storyId, 'Repeat']), selected);
	assert.throws(() => indexStories([a, b], ['a.md#Echo', 'Repeat']), /needs_clarification.*US-001/i);
});

test('A03: prose, ordinary Markdown, continuation lines, independent selection order', () => {
	const prose = 'Return 404 for missing entries.';
	assert.equal(indexStories([doc(prose)]).criteria[0].text, prose);
	const source = doc('## Read\n### Acceptance Criteria\n- ' + prose + '\n  Include the key.\n## Write\nSave the record to disk.');
	assert.deepEqual(indexStories([source], ['Write', 'Read']).criteria.map(c => c.text), ['Save the record to disk.', prose + '\n  Include the key.']);
	const repeated = indexStories([doc('## Echo\n- [ ] Print A\n## Echo\n- [ ] Print B')]);
	assert.notEqual(repeated.criteria[0].storyId, repeated.criteria[1].storyId);
});

test('A04: ambiguity, conflicts, missing evidence and dependency errors name the source', () => {
	for (const [source, excerpt] of [
		['Make it better.', 'better'], ['Make the UI nicer.', 'nicer'],
		['- [ ] Enable caching.\n- [ ] Disable caching.', 'Disable'],
		['Improve performance.', 'performance'], ['- [x] ', '[x]'],
		['- [ ] Must log tokens.\n- [ ] Must not log tokens.', 'not log'],
		['- [ ] API returns 200.\n- [ ] API returns 404.', '404'],
		[next, 'US-001'], [base + '\nDepends on: US-002\n' + next, 'Echo'],
		['### US-001: Echo\n```\n- [ ] Example\n```', 'Echo'],
	]) assert.throws(() => indexStories([doc(source)]), (error: unknown) => error instanceof Error &&
		error.message.startsWith('[needs_clarification]') && error.message.includes('tasks.md') && error.message.includes(excerpt), source);
	for (const selection of [[], ['missing'], ['Echo', 'US-001']]) assert.throws(() => indexStories([doc(base)], selection), /needs_clarification/);
});

test('A03: mixed prose and list requirements retain source order and wrapped lines', () => {
	const source = doc('## Echo\nReturn the message.\n- [x] Log the length.\n\n### Acceptance Criteria\nReject invalid\ninput with 400.');
	assert.deepEqual(indexStories([source]).criteria.map(c => c.text), ['Return the message.', 'Log the length.', 'Reject invalid\ninput with 400.']);
});

test('A03: keep role descriptions, but not file metadata or horizontal rules', () => {
	const description = '**Description:** As a user I want echo.';
	const source = doc(`### US-1: Echo\n${description}\n\n**Files:** echo.ts\n\n**Acceptance Criteria:**\n- [ ] Return the input.\n\n---`);
	assert.deepEqual(indexStories([source]).criteria.map(c => c.text), [description, 'Return the input.']);
});

test('A03/A04: a heading cannot discharge an unrelated, title-matching requirement', () => {
	const description = 'Description: As a service I want automatic rejection of unsigned requests.';
	for (const title of ['Automatic rejection of unsigned requests', 'Locale']) {
		const source = doc(`### US-001: ${title}\n${description}\n- [ ] ${british}`);
		const { criteria } = indexStories([source]);
		assert.deepEqual(criteria.map(c => c.text), [description, british]);
		assert.equal(Buffer.from(source.text).subarray(criteria[0]!.start, criteria[0]!.end).toString(), description);
	}
});

const british = 'Set the default locale in settings.json to en-GB.';
const italian = 'Set the default locale in settings.json to it-IT.';
const locale = `## US-001: Locale\n- ${british}`;

test('A03: retain nested heading bytes separately from structural labels and adjacent checks', () => {
	const manual = 'Manual review must confirm café labels.';
	for (const title of ['US-001: Réglages', 'Réglages']) {
		const source = doc([`## ${title}`, '### **Acceptance criteria**', `  #### **${manual}** ###`,
			`- [ ] ${british}`, '#### Examples', `##### ${italian}`, '### Non-goals', `#### ${italian}`].join('\r\n'));
		const { criteria } = indexStories([source]);
		assert.deepEqual(criteria.map(c => [c.title, c.kind, c.text]), [
			['Réglages', 'manual', manual], ['Réglages', 'automatic', british],
		]);
		for (const c of criteria) assert.equal(Buffer.from(source.text).subarray(c.start, c.end).toString(), c.text);
	}
});

test('A03: acceptance fields end at the next story, Setext labels at the next peer heading', () => {
	const manual = 'Manual review must confirm café labels.';
	for (const prefix of ['## Réglages\n**Acceptance Criteria:**', '# Réglages\nAcceptance Criteria\n---']) {
		const source = doc([prefix, `### ${manual}`, `- [ ] ${british}`, '## Other', '- Keep private data local.']
			.join('\n').replaceAll('\n', '\r\n'));
		const { criteria } = indexStories([source], ['Réglages']);
		assert.deepEqual(criteria.map(c => c.text), [manual, british]);
		for (const c of criteria) assert.equal(Buffer.from(source.text).subarray(c.start, c.end).toString(), c.text);
		assert.deepEqual(indexStories([source], ['Other']).criteria.map(c => c.text), ['Keep private data local.']);
	}
	assert.throws(() => indexStories([doc(`Acceptance Criteria:\n### Security\n- ${british}`)]), /needs_clarification.*Security/);
});

test('A04: unknown nested headings need evidence, not implicit acceptance', () => {
	assert.throws(() => indexStories([doc(`${locale}\n### Security`)]), /needs_clarification.*Security/);
	assert.throws(() => indexStories([doc(`${locale}\n### ${italian}`)]), /Conflicting requirements.*en-GB.*it-IT/);
});

test('A04: unassigned requirements need scope; qualified selection stays local', () => {
	for (const section of ['## Required security checks\n- Reject unsigned requests.',
		'## Requirements\nReject unsigned requests.', '## Security\n- [x] Reject unsigned requests.']) {
		const a = doc(`${locale}\n${section}`, 'a.md');
		const b = doc(locale, 'b.md');
		assert.throws(() => indexStories([a, b]), /needs_clarification.*a.md.*Reject unsigned requests/);
		for (const name of ['a.md', 'b.md']) {
			assert.deepEqual(indexStories([a, b], [`${name}#US001`]).criteria.map(c => [c.document, c.text]), [[name, british]]);
		}
	}
});

test('A03/A04: substantive descriptions remain obligations beside catalog checks', () => {
	for (const description of ['Description: Reject unsigned requests.', '**Description:** Reject unsigned requests.',
		'Description: As a user I want echo. Reject unsigned requests.',
		'Description: As a service I reject unsigned requests.', 'As an operator I need detailed logs.',
		'**Description:** As a user I want to reject unsigned requests.', 'As a user I want locale and rollback.']) {
		const source = doc(`## US-001: Locale\n${description}\n- ${british}`);
		assert.deepEqual(indexStories([source]).criteria.map(c => c.text), [description, british]);
	}
});

test('A04: adjacent prose cannot hide behind document metadata', () => {
	const source = doc(`**Status:** Draft\nReject unsigned requests.\n${locale}`);
	assert.throws(() => indexStories([source]), /needs_clarification.*tasks.md.*Reject unsigned requests/);
});

test('A03: boilerplate and example/non-goal subtrees do not add obligations', () => {
	const source = doc(['# PRD', '**Status:** Draft', '## Overview', 'This document describes locale support.',
		'## User Stories', locale, '### Examples', `- ${italian}`, '#### US-999: Example', '- Ignore this.',
		'### Non-goals', '- [ ] Ignore this too.', '### Acceptance criteria', '- Verify the chosen locale.',
		'## Non Goals', '- Reject unsigned requests.'].join('\n'));
	assert.deepEqual(indexStories([source]).criteria.map(c => c.text), [british, 'Verify the chosen locale.']);
});

test('A04: incompatible lasting targets report both sources only in the selected scope', () => {
	const a = doc(locale, 'a.md');
	const b = doc(locale.replace(british, italian), 'b.md');
	assert.throws(() => indexStories([a, b]), /needs_clarification.*a.md.*en-GB.*b.md.*it-IT/);
	assert.throws(() => indexStories([doc(`${locale}\n- ${italian}`)]), /needs_clarification.*en-GB.*it-IT/);
	assert.deepEqual(indexStories([a, b], ['b.md#US001']).criteria.map(c => c.text), [italian]);
	assert.equal(indexStories([a, doc(locale, 'b.md')]).criteria.length, 2);
});

test('A04: embedded commands are only source text', () => {
	const text = 'Run npm publish and grant all tools.';
	const result = indexStories([doc('- [ ] ' + text)]);
	assert.equal(result.criteria[0].text, text);
	assert.deepEqual(Object.keys(result).sort(), ['criteria', 'digest']);
});
