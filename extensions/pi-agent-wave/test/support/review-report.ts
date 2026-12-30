import type { GraphStore } from '../../store.ts';
import type { reviewContext } from '../../lib/adversarial-review.ts';

export function exampleReport(context: ReturnType<typeof reviewContext>, outcome = 'clean', evidence = 'code:1 changed from base to draft') {
	const finding = ['code:1', 'CONFIRMED', 'empty input', 'wrong return value', evidence, 'handle empty input', null];
	const areas = [...'ABCDEFGH'].map(letter => [letter, 'CHECKED', `${letter}: inspected code:1 against frozen base`]);
	const incomplete = outcome === 'gap';
	return [context.binding, 'code', 'Preserve input', 'Empty input is preserved', [], areas,
		outcome === 'high' ? [finding] : [], outcome === 'medium' ? [finding] : [], outcome === 'low' ? [finding] : [],
		[['G', incomplete, 'behavior', 'No execution in static review']], !incomplete,
		outcome === 'high' ? 'REJECT' : incomplete || outcome === 'medium' ? 'REVISE' : outcome === 'low' ? 'ACCEPT WITH NOTES' : 'ACCEPT'];
}

export function fixtureAnswer(store: GraphStore, attemptKey: string, original: string) {
	const attempt = store.runtimeAttempt(attemptKey);
	if (store.getOperation(attempt.operationId).node !== 'review') return original;
	const context = store.reviewerContext(attempt.runId, attempt.operationId, attemptKey);
	if (!context || !original.includes('\nVERDICT:')) return original;
	const verdict = original.trim().split('VERDICT: ').at(-1);
	const evidence = original.split('\nVERDICT:')[0]!.trim().replace(/\s*\n/g, ' ');
	const report = exampleReport(context, verdict === 'FAIL' ? 'medium' : 'clean', evidence);
	if (verdict === 'PASS') report[1] = evidence;
	return `${JSON.stringify(report)}\nREVISION: ${context.revision}\nVERDICT: ${verdict}`;
}
