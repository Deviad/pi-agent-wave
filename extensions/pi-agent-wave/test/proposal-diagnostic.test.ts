import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { presentFailure, parseProposalDiagnostic, projectProposal, readProposalEvidence } from '../lib/proposal-diagnostic.ts';

const support = join(import.meta.dirname, 'support/vm');
const fixture = JSON.parse(readFileSync(join(support, 'proposal-facts.json'), 'utf8'));
const good = fixture.valid;
const id = { runId: 'run', operationId: 'op', attemptKey: 'attempt' };

test('real decoder, scripted broker and private settlement producer', () => {
	execFileSync('python3', ['-IB', join(support, 'test_proposal_facts.py')], { stdio: 'inherit' });
});

test('strict shared v1 contract', () => {
	assert.deepEqual(parseProposalDiagnostic(good, good.binding), good);
	for (const variant of fixture.variants) {
		const facts = { ...good, ...variant };
		assert.deepEqual(parseProposalDiagnostic(facts, good.binding), facts);
	}
	const reviewDetail = { calls: 3, validatedReplies: 3, events: [{ call: 1, reason: 'schema-policy', detail: 'review-report' }, { call: 3, reason: 'syntax' }], correction: { afterCall: 1, hint: 'schema-policy', nextCall: 2, result: 'accepted' } };
	assert.deepEqual(parseProposalDiagnostic({ ...good, ...reviewDetail }, good.binding), { ...good, ...reviewDetail });
	assert.equal(parseProposalDiagnostic({ ...good, ...reviewDetail, events: [{ ...reviewDetail.events[0], reason: 'syntax' }, reviewDetail.events[1]] }, good.binding), undefined);
	assert.equal(parseProposalDiagnostic({ ...good, ...reviewDetail, events: [{ ...reviewDetail.events[0], detail: 'review-report-x' }, reviewDetail.events[1]] }, good.binding), undefined);
	for (const change of fixture.invalid) assert.equal(parseProposalDiagnostic({ ...good, ...change }, good.binding), undefined);
	for (const event of fixture.badEvent) assert.equal(parseProposalDiagnostic({ ...good, events: [event, good.events[1]] }, good.binding), undefined);
	assert.equal(parseProposalDiagnostic({ ...good, binding: 'x'.repeat(5000) }, good.binding), undefined);
});

test('compact history ties an accepted correction to its call before a later rejection', () => {
	for (const [cause, reason, rejectedReplies, label] of [
		['proposal.invalid', 'stop', 2, 'Invalid proposal'],
		['verification.guest-rejected', 'snapshot.unknown-key', 1, 'Earlier history'],
	]) {
		const diagnostic = parseProposalDiagnostic({
			...good, calls: 3, validatedReplies: 3, rejectedReplies,
			events: [{ ...good.events[0], call: 1 }, { call: 3, reason }],
			correction: { afterCall: 1, hint: 'blocks', nextCall: 2, result: 'accepted' },
		}, good.binding);
		assert.ok(diagnostic);
		const view = projectProposal({ coverage: 'complete', cause, diagnostic });
		assert.equal(view.compact, `${label}: ${reason}; correction accepted on call 2`);
		assert.match(view.expanded, /accepted on call 2\nCall 3:/);
	}
});

test('bound sidecar, conflict, malformed optional data and old bundles', t => {
	const root = mkdtempSync(join(tmpdir(), 'facts-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, 'evidence/run');
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const load = (identity = id) => readProposalEvidence(join(root, 'db'), identity);
	const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value), { mode: 0o600 });
	const retained = `adaptive-${good.binding}`;
	mkdirSync(join(dir, retained), { mode: 0o700 });
	const sample = { step: 'finish', verified: 1, verifiedAt: null, callsLeft: 2, timeLeft: 100, event: 'recovery_blocked', queued: null };
	const notice = () => presentFailure(join(root, 'db'), id, 'failed');
	const original = notice();
	write(`${retained}/vm-progress.json`, { attempt: good.binding, adaptive: sample });
	assert.match(notice().display, /finish · verified 1.*inspect retained evidence/);
	assert.equal(notice().model, original.model);
	write(`${retained}/vm-progress.json`, { attempt: 'other', adaptive: sample });
	assert.deepEqual(notice(), original);
	write(`${retained}/vm-progress.json`, { attempt: good.binding, adaptive: {...sample, step: '/secret'} });
	assert.deepEqual(notice(), original);
	const failure = (fields: object) => write('failure-op.json', { ...id, vmFailure: 'proposal.invalid', ...fields });
	failure({ untrustedDebugEvidence: { binding: good.binding, proposalRejections: fixture.legacy } });
	assert.match(projectProposal(load()).expanded, /at least four/);
	assert.equal(load().diagnostic, undefined);
	assert.equal(load({ ...id, attemptKey: 'retry' }).cause, undefined);
	failure({ proposalDiagnostic: good, runId: 'foreign' });
	assert.equal(load().cause, undefined);
	failure({ proposalDiagnostic: { ...good, secret: 'token' } });
	assert.equal(load().cause, 'proposal.invalid');
	assert.equal(load().coverage, 'invalid');
	assert.doesNotMatch(JSON.stringify(load()), /secret|token/);
	failure({ proposalDiagnostic: good });
	const side = `proposal-${good.binding}.json`;
	const envelope = { version: 1, runId: 'run', operationId: 'op', binding: good.binding, diagnostic: good, coverage: 'complete' };
	for (const change of [{ runId: 'other' }, { operationId: 'other' }, { binding: 'x' }, { version: true }, { unsafe: 'token' }]) {
		write(side, { ...envelope, ...change });
		assert.equal(load().coverage, 'invalid');
		assert.equal(load().cause, 'proposal.invalid');
	}
	writeFileSync(join(dir, side), JSON.stringify(envelope).replace('"calls":4', '"calls":4.0'));
	assert.equal(load().coverage, 'invalid');
	write(side, envelope);
	assert.equal(load().coverage, 'complete');
	assert.match(projectProposal(load()).expanded, /256\+.*omitted/);
	write(side, { ...envelope, diagnostic: { ...good, events: [good.events[0], good.events[0]] } });
	assert.equal(load().coverage, 'invalid');
	write(side, { ...envelope, diagnostic: { ...good, events: [good.events[0], { ...good.events[1], count: 4 }] } });
	assert.equal(load().coverage, 'conflict');
	assert.equal(load().diagnostic, undefined);
	write(side, 'x'.repeat(10000));
	assert.equal(load().coverage, 'invalid');
	failure({ vmFailure: 'verification.guest-rejected', proposalDiagnostic: good });
	assert.match(projectProposal(load()).expanded, /Earlier history/);
	assert.equal(load().cause, 'verification.guest-rejected');
	const previous = notice();
	failure({ vmFailure: 'verification.guest-rejected', proposalDiagnostic: good, sourceHistory: 'preflight.syntax' });
	assert.match(notice().compact ?? '', /earlier Python syntax rejection/);
	assert.match(notice().display, /earlier Python syntax rejection/);
	assert.equal(notice().model, previous.model);
	rmSync(join(dir, side));
	failure({ untrustedDebugEvidence: { binding: 'stale', proposalRejections: fixture.legacy } });
	assert.equal(projectProposal(load()).compact, 'Invalid provider proposal; detail unavailable');
	rmSync(join(dir, 'failure-op.json'));
	write(side, envelope);
	assert.equal(load().cause, undefined);
	assert.equal(load().coverage, 'complete');
	assert.equal(load({ ...id, attemptKey: 'retry' }).coverage, 'missing');
});
