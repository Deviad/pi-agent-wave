import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { preparePlan, previewPlan, validatePlan, type PlanInput } from '../lib/action-plan.ts';

function fixture(): PlanInput {
	return {
		intentId: 'apply', runId: 'r', operationId: 'o', attemptId: 'a', policyRevision: 'p1',
		sessionId: 'session', pageId: 'page', deadline: 500000,
		form: {
			kind: 'public', adapter: 'fixture', version: '1', origin: 'https://forms.example.org',
			route: '/apply', method: 'POST', effect: 'Send application',
			schema: [
				{ name: 'tags', kind: 'public', maxBytes: 64, maxValues: 2 },
				{ name: 'note', kind: 'public', maxBytes: 32, optional: true },
				{ name: 'email', kind: 'private', maxBytes: 64 },
				{ name: 'token', kind: 'hidden', maxBytes: 32 },
				{ name: 'cv', kind: 'file', maxBytes: 128 },
			],
		},
		publicFields: [{ name: 'tags', values: ['z', 'a\n\x1b[31m'] }],
		privateFields: [{ name: 'email', ref: 'contact', values: ['private@example.org'] },
			{ name: 'token', ref: 'csrf', values: ['hidden-secret'] }],
		attachments: [{ name: 'cv', ref: 'document', filename: 'resume.pdf', bytes: Buffer.from([255, 0]) }],
	};
}

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

test('preview is local, escaped and redacted unless explicitly revealed; body is exact multipart', () => {
	const input = fixture();
	const plan = preparePlan(input, 1000);
	const preview = previewPlan(plan, 1001);
	for (const part of ['POST https://forms.example.org/apply', 'Send application', 'resume.pdf', 'document',
		hash(input.attachments[0].bytes), 'note: omitted', 'email: redacted', 'token: redacted',
		'"z"', 'a\\n\\u001b[31m', plan.digest, '1970-01-01T00:05:01.000Z', 'Submit once']) assert.ok(preview.includes(part), part);
	assert.doesNotMatch(preview, /private@example|hidden-secret|\x1b/);
	assert.match(previewPlan(plan, 1001, { reveal: true }), /private@example.org.*hidden-secret/s);
	const boundary = plan.encoding.split('boundary=')[1];
	const parts = ['cv"; filename="resume.pdf"\r\nContent-Type: application/octet-stream\r\n\r\nÿ\0',
		'email"\r\n\r\nprivate@example.org', 'tags"\r\n\r\nz', 'tags"\r\n\r\na\n\x1b[31m', 'token"\r\n\r\nhidden-secret'];
	const body = parts.map(part => `--${boundary}\r\nContent-Disposition: form-data; name="${part}\r\n`).join('') + `--${boundary}--\r\n`;
	assert.deepEqual(plan.sealedBytes, Buffer.from(body, 'latin1'));
	assert.equal(plan.hiddenDigests.token, hash(JSON.stringify(['hidden-secret'])));
	const { digest, sealedBytes, ...binding } = plan;
	assert.equal(digest, createHash('sha256').update(JSON.stringify(binding)).update('\0').update(sealedBytes).digest('hex'));
});

test('host seal rejects substitutions, protects snapshots and expires at the earlier deadline', () => {
	const input = fixture();
	const plan = preparePlan({ ...input, deadline: 2000 }, 1000);
	assert.equal(plan.expires, 2000);
	assert.equal(preparePlan(input, 1000).expires, 301000);
	assert.notEqual(plan.nonce, preparePlan({ ...input, deadline: 2000 }, 1000).nonce);
	const body = plan.sealedBytes;
	plan.sealedBytes.fill(0);
	input.attachments[0].bytes.fill(0);
	assert.deepEqual(plan.sealedBytes, body);
	assert.ok(Object.isFrozen(plan.fields[0].values));
	validatePlan(plan, 1999);
	for (const now of [NaN, 999, 2000]) assert.throws(() => previewPlan(plan, now));
	for (const key of ['fields', 'attachments', 'sealedBytes', 'origin', 'route', 'method', 'policyRevision', 'pageId',
		'sessionId', 'attemptId', 'intentId', 'expires', 'digest']) assert.throws(() => validatePlan({ ...plan, [key]: 'changed' }, 1001));
});

test('only registered, bounded, unambiguous public forms and private selections', () => {
	const input = fixture();
	const form = input.form;
	for (const patch of [{ publicFields: [{ ...input.publicFields[0], route: '/other' }] },
		{ publicFields: [{ name: 'tags', values: ['\ud800'] }] }, { deadline: 1000 }, { sessionId: '' }, { privateFields: [] }, { attachments: [] },
		{ publicFields: [...input.publicFields, ...input.publicFields] }, { publicFields: [{ name: 'email', values: ['x'] }] },
		{ publicFields: [{ name: 'tags', values: ['a', 'b', 'c'] }] }, { publicFields: [{ name: 'tags', values: ['x'.repeat(65)] }] },
		{ attachments: [{ ...input.attachments[0], filename: 'x"\r\n' }] }]) {
		assert.throws(() => preparePlan({ ...input, ...patch }, 1000), /unsupported_action/);
	}
	for (const patch of [{ login: true }, { payment: true }, { javascript: true }, { origin: 'http://forms.example.org' }, { origin: 'https://localhost' }, { route: '/a/../b' },
		{ route: '//other.example.org' }, { schema: [...form.schema, ...form.schema] }]) {
		assert.throws(() => preparePlan({ ...input, form: { ...form, ...patch } }, 1000), /unsupported_action/);
	}
});
