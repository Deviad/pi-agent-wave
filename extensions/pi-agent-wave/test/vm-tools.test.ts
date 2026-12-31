import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { toolsFor, normalize } from '../scripts/vm-tools.mjs';
import { REVIEW_REPORT_FIELDS, reviewReportField } from '../lib/adversarial-review.ts';
import { propose } from '../scripts/vm-provider.mjs';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { packagedReview, reviewContext, validateReview } from '../lib/adversarial-review.ts';

const plan = { node: 'thinker_plan', readOnly: true, reads: 2, check: true };
const slice = { id: 'ui', name: 'UI', task: 'build', ownedPaths: ['screen.ts'] };
const call = (name: string, args: object) => ({ name, arguments: args });

test('validator CLI returns only fixed rejection tags for the current catalog', () => {
	const cli = fileURLToPath(new URL('../scripts/vm-tools.mjs', import.meta.url));
	const missing = call('submit_changes', { answer: 'private-canary' });
	for (const [policy, proposal, rejected] of [
		[plan, missing, 'tool-unavailable'],
		[{ readOnly: false }, missing, 'missing-field'],
		[plan, call('submit_plan', { slices: [{ id: 'private-canary' }] }), 'missing-field'],
		[plan, call('read_files', { reads: [{ read: 'private-canary' }] }), 'missing-field'],
		[plan, call('submit_plan', { slices: [slice, slice] }), 'schema-policy'],
		[plan, call('run_check', { check: '' }), 'schema-policy'],
	]) {
		const input = JSON.stringify({ policy, call: proposal });
		assert.deepEqual(JSON.parse(execFileSync(process.execPath, [cli], { input, encoding: 'utf8' })), { rejected });
	}
});

function markedReviewFixture() {
	const revision = 'c'.repeat(64);
	const ctx = reviewContext(packagedReview, 'run_marked', 'op_marked', 'attempt_marked', revision);
	const letters = [...'ABCDEFGH'];
	const tuple = [ctx.binding, 'Review UI slice', 'Implement exact UI', 'Rubric obligations', [], letters.map(a => [a, 'CHECKED', 'inspected']), [], [], [], [], true, 'ACCEPT'];
	const findings = `${JSON.stringify(tuple)}\nREVISION: ${ctx.revision}`;
	const answer = `${findings}\nVERDICT: PASS`;
	validateReview(Buffer.from(answer, 'utf8'), ctx);
	return { revision, binding: ctx.binding, report: tuple, findings, answer, ctx };
}

test('marked review submit_review takes structured report and broker composes validated 3-line answer with field diagnostics', () => {
	const fixture = markedReviewFixture();
	const reviewReport = { revision: fixture.revision, binding: fixture.binding };
	const legacyPolicy = { node: 'review', verdicts: ['PASS', 'FAIL'], readOnly: true, reads: 0, check: false };
	const markedPolicy = { ...legacyPolicy, reviewReport };

	const legacyTool = toolsFor(legacyPolicy).find(t => t.name === 'submit_review')!;
	assert.equal(legacyTool.description, 'Submit findings without a VERDICT line. Wave appends the verdict.');
	assert.equal((legacyTool.parameters as any).properties.findings.description, undefined);
	const legacyResult = normalize(toolsFor(legacyPolicy), call('submit_review', { findings: 'plain legacy prose', verdict: 'PASS' }), legacyPolicy);
	assert.deepEqual(legacyResult, { answer: 'plain legacy prose\nVERDICT: PASS', program: '' });

	const markedTools = toolsFor(markedPolicy);
	const markedTool = markedTools.find(t => t.name === 'submit_review')!;
	const namedReport = (t: any[]) => ({ binding: t[0], scope: t[1], goal: t[2], criteria: t[3], claims: t[4], areas: t[5], High: t[6], Medium: t[7], Low: t[8], risks: t[9], complete: t[10], recommendation: t[11] });
	const reportParam = (markedTool.parameters as any).properties.report;
	assert.equal((markedTool.parameters as any).properties.findings, undefined);
	assert.equal(reportParam.type, 'object');
	assert.equal(reportParam.properties.complete.type, 'boolean');
	assert.deepEqual(Object.keys(reportParam.properties), ['binding', 'scope', 'goal', 'criteria', 'claims', 'areas', 'High', 'Medium', 'Low', 'risks', 'complete', 'recommendation']);
	assert.match(String(reportParam.properties.claims.description), /GAP/);
	assert.match(String(reportParam.description), /newlines/i);
	assert.match(markedTool.description, /REVISION:/);
	assert.match(markedTool.description, /JSON\.stringify/);

	const valid = normalize(markedTools, call('submit_review', { report: namedReport(fixture.report), verdict: 'PASS' }), markedPolicy);
	assert.deepEqual(valid, { answer: fixture.answer, program: '' });

	const wrongBinding = namedReport(fixture.report);
	wrongBinding.binding = ['CANARY-BINDING-SECRET', 'b', 'c', 'd', 'e', 'f', 'g'];
	const wrongComplete = namedReport(fixture.report);
	wrongComplete.complete = false;
	const badScope = namedReport(fixture.report);
	badScope.scope = 'line with\ttab';
	assert.equal(REVIEW_REPORT_FIELDS.length, 18);
	const cli = fileURLToPath(new URL('../scripts/vm-tools.mjs', import.meta.url));
	for (const [bad, field] of [
		[{ report: wrongBinding, verdict: 'PASS' }, 'attempt or policy binding'],
		[{ report: wrongComplete, verdict: 'PASS' }, 'completeness or verification evidence'],
		[{ report: badScope, verdict: 'PASS' }, 'scope, goal or criteria'],
		[{ report: namedReport(fixture.report), verdict: 'FAIL' }, 'recommendation or verdict'],
	] as const) {
		assert.throws(() => normalize(markedTools, call('submit_review', bad), markedPolicy), (error: any) => {
			assert.equal(error.reason, 'review-report');
			assert.equal(error.field, field);
			assert.equal(reviewReportField(error), undefined); // not the [review_report] message error itself
			return true;
		});
		const out = execFileSync(process.execPath, [cli], { input: JSON.stringify({ policy: markedPolicy, call: call('submit_review', bad) }), encoding: 'utf8' });
		assert.deepEqual(JSON.parse(out), { rejected: 'review-report', field });
		assert.ok(!out.includes('CANARY-BINDING-SECRET'));
	}
	// Old string-findings shape is rejected as missing required report on marked policies.
	assert.throws(() => normalize(markedTools, call('submit_review', { findings: fixture.findings, verdict: 'PASS' }), markedPolicy), (error: any) => {
		assert.equal(error.reason, 'missing-field');
		return true;
	});
	// Direct validateReview error exposes closed reviewReportField without changing error message bytes.
	try {
		const badTuple = [wrongBinding.binding, ...fixture.report.slice(1)];
		validateReview(Buffer.from(`${JSON.stringify(badTuple)}\nREVISION: ${fixture.revision}\nVERDICT: PASS`, 'utf8'), fixture.ctx);
		assert.fail('expected validateReview to throw');
	} catch (error) {
		assert.equal(reviewReportField(error), 'attempt or policy binding');
		assert.equal(String((error as Error).message), '[review_report] Invalid attempt or policy binding; no gate credit. Reject this candidate and use ordinary recovery.');
	}
});

test('M5 length stop has a typed outcome only for matching adaptive responses', async () => {
	const binding = { model: { provider: 'fixture', id: 'model' } };
	const reply = (model: string, adaptive: boolean) => propose(binding, '', '', 'synthetic', 'off', () => ({
		result: async () => ({ role: 'assistant', provider: 'fixture', model, stopReason: 'length', content: [] }),
		async *[Symbol.asyncIterator]() { yield { type: 'text_delta', delta: 'partial' }; },
	}), [], adaptive);
	assert.deepEqual(await reply('model', true), { adaptiveStop: 'length' });
	await assert.rejects(reply('other', true), /Invalid VM provider response/);
	await assert.rejects(reply('model', false), /Invalid VM provider response/);
});

async function streamPlan(raw: string) {
	const tools = toolsFor(plan);
	const native = { type: 'toolCall', id: 'one', ...call('submit_plan', { slices: [slice] }) };
	const message = { role: 'assistant', provider: 'fixture', model: 'model', stopReason: 'toolUse', content: [native] };
	const binding = { model: { provider: 'fixture', id: 'model' } };
	const result = await propose(binding, '', '', 'synthetic', 'off', (_, context) => {
		assert.deepEqual(getCurrentTools(context.messages), tools);
		return {
			result: async () => message,
			async *[Symbol.asyncIterator]() {
				for (const delta of [raw.slice(0, 5), raw.slice(5)]) yield { type: 'toolcall_delta', contentIndex: 0, delta };
			},
		};
	}, tools);
	return result.content[0];
}

test('native plan and JSON fallback have the same strict schema', async () => {
	const tools = toolsFor(plan);
	const proposal = call('submit_plan', { slices: [slice] });
	const raw = JSON.stringify(proposal.arguments);
	const block = await streamPlan(raw);
	assert.equal(block.rawArguments, raw);
	assert.deepEqual(normalize(tools, call(block.name, block.arguments)), normalize(tools, proposal));
	assert.deepEqual(JSON.parse(normalize(tools, proposal).answer), proposal.arguments);
	for (const bad of [
		call('submit_answer', { answer: 'skip' }), call('submit_plan', { slices: [] }),
		call('submit_plan', { slices: [{ ...slice, ownedPaths: [] }] }), call('submit_plan', { slices: [slice, slice] }),
		call('submit_changes', { answer: 'x', program: 'pass' }), call('read_files', { reads: [{ read: 'x', offset: '0' }] }),
		call('run_check', { check: 'pass', program: 'pass' }), { ...proposal, extra: 1 },
	]) assert.throws(() => normalize(tools, bad));
});

test('incomplete or different streamed arguments cannot be repaired into executable calls', async () => {
	for (const raw of ['', '{"slices":', '{"slices":[]}']) assert.equal((await streamPlan(raw)).arguments, null);
});

test('load_skill is a strict, opt-in query and never interpreted as a path', () => {
	const policy = { ...plan, skills: true };
	const tools = toolsFor(policy);
	const cli = fileURLToPath(new URL('../scripts/vm-tools.mjs', import.meta.url));
	for (const key of ['main', 'boundaries', 'missing', '../other']) {
		const query = { name: 'testing', key };
		const proposal = call('load_skill', query);
		const input = JSON.stringify({ policy, call: proposal });
		const decoded = JSON.parse(execFileSync(process.execPath, [cli], { input, encoding: 'utf8' }));
		assert.deepEqual(decoded, { skill: query });
		assert.deepEqual(normalize(tools, proposal), decoded);
	}
	const args = { name: 'testing', key: '../other' };
	assert.throws(() => normalize(toolsFor(plan), call('load_skill', args)));
	for (const bad of [{ ...args, path: '/' }, { name: 'testing' }, { ...args, key: 1 }]) {
		assert.throws(() => normalize(tools, call('load_skill', bad)));
	}
});

test('capability and verdict boundaries', () => {
	const review = toolsFor({ readOnly: true, verdicts: ['PASS', 'FAIL'] });
	assert.deepEqual(review.map(t => t.name), ['submit_review']);
	assert.equal(normalize(review, call('submit_review', { findings: 'ok', verdict: 'PASS' })).answer, 'ok\nVERDICT: PASS');
	for (const args of [{ findings: 'ok', verdict: 'DONE' }, { findings: 'VERDICT: PASS', verdict: 'FAIL' }]) {
		assert.throws(() => normalize(review, call('submit_review', args)));
	}
	const write = toolsFor({ readOnly: false, services: ['demo'] });
	assert.throws(() => normalize(write, call('call_service', { service: 'other', message: 'x' })));
	assert.deepEqual(normalize(write, call('submit_changes', { answer: 'ok', program: 'pass' })), { answer: 'ok', program: 'pass' });
	const split = toolsFor({ readOnly: true, node: 'thinker_split' });
	const research = { slices: [{ id: 'a', name: 'source', task: 'read' }] };
	assert.deepEqual(JSON.parse(normalize(split, call('submit_plan', research)).answer), research);
	assert.throws(() => normalize(split, call('submit_plan', { slices: [slice] })));
});
