import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexReply, chargePage, chargeNavigation } from '../lib/collection-usage.ts';

test('only a successfully parsed empty page counts toward repetition across reads', t => {
	const receipt = mkdtempSync(join(tmpdir(), 'empty-'));
	t.after(() => rmSync(receipt, { recursive: true, force: true }));
	const empty = () => indexReply(receipt, 'one', { status: 'complete', records: [], gaps: [], nextPage: null });
	indexReply(receipt, 'one', { status: 'blocked', records: [], gaps: ['denied'], nextPage: null });
	assert.deepEqual(empty().gaps, []);
	assert.deepEqual(empty().gaps, ['repeated_page']);
});

test('the same private approval receipt cannot reset counts or send intervals on replacement', t => {
	const receipt = mkdtempSync(join(tmpdir(), 'usage-'));
	t.after(() => rmSync(receipt, { recursive: true, force: true }));
	assert.ok(chargePage(receipt, 'one', 1));
	assert.ok(!chargePage(receipt, 'one', 1));
	assert.ok(chargeNavigation(receipt, 'https://news.example', 1000, 100));
	assert.ok(!chargeNavigation(receipt, 'https://news.example', 1000, 1099));
	assert.ok(chargeNavigation(receipt, 'https://news.example', 1000, 1100));
	for (let n = 1; n < 20; n++) assert.ok(chargePage(receipt, String(n), 1));
	assert.ok(!chargePage(receipt, 'extra', 1));
});
