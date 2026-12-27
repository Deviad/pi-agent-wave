import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EpisodeLedger } from '../../lib/progress-episodes.ts';
import { defaultAnomalyPolicy, type AnomalyState } from '../../lib/progress-anomaly.ts';
import { projectWorkerProgress } from '../../lib/worker-progress-projection.ts';

// Both arms run the same sampling timer. Only the on arm enters the production reader/classifier.
export async function worker(directory: string, attemptKey: string, fixture: object, enabled: boolean, out: string) {
	const name = 'implementation';
	const folder = join(directory, 'acpx', name);
	mkdirSync(folder, {recursive: true});
	const launchedAt = Date.now();
	const trace: object[] = [];
	const receipts: number[] = [];
	let previous: AnomalyState | undefined;
	let qualifiedAt: number | undefined;
	let thresholdAt: number | undefined;
	let samples = 0, invocations = 0, observerMs = 0;
	const ledger = new EpisodeLedger({folder, owner: 'isolated', now: Date.now,
		sink: {deliver(notice) {
			const received = performance.now();
			const at = Date.now();
			trace.push({notice, received, at, result: 'accepted', thresholdAt});
			if (notice.kind === 'opened' && notice.anomaly === 'provider_quiet' && qualifiedAt !== undefined) {
				receipts.push(received - qualifiedAt);
			}
			return 'accepted';
		}}});
	function observe() {
		const start = performance.now();
		const now = Date.now();
		const {progress, diagnostic, summary} = projectWorkerProgress({directory, name, attemptKey,
			launchedAt, running: true, headless: true, independentReview: false, previous}, now);
		invocations++;
		previous = diagnostic.state;
		if (diagnostic.kind === 'provider_quiet' && qualifiedAt === undefined) {
			assert.equal(typeof progress?.lastEventAt, 'number');
			thresholdAt = now - diagnostic.silentMs + defaultAnomalyPolicy.providerQuietMs;
			qualifiedAt = start - (now - thresholdAt);
		}
		ledger.advance(attemptKey, diagnostic);
		const costMs = performance.now() - start;
		observerMs += costMs;
		trace.push({sample: samples, start, now, costMs, progress, summary, kind: diagnostic.kind,
			notify: diagnostic.notify, qualifiedAt});
	}
	const child = spawn('python3', ['-I', '-B', 'test/support/vm/progress_replay.py', folder],
		{stdio: ['pipe', 'pipe', 'inherit'], timeout: 600000});
	let raw = '';
	child.stdout.setEncoding('utf8').on('data', chunk => { raw += chunk; });
	child.stdin.end(JSON.stringify(fixture));
	let failure: unknown;
	const timer = setInterval(() => {
		samples++;
		if (!enabled || failure) return;
		try { observe(); } catch (error) { failure = error; }
	}, 250);
	try {
		const [code, signal] = await once(child, 'close');
		assert.equal(code, 0, `offline worker exit ${code} signal ${signal}`);
	} finally {
		clearInterval(timer);
		writeFileSync(join(out, 'samples.json'), JSON.stringify({samples, invocations, observerMs, receipts, trace}));
	}
	if (failure) throw failure;
	writeFileSync(join(out, 'worker.json'), raw);
	for (const file of ['vm-progress.json', 'vm-work.json', 'vm-activity.json']) {
		writeFileSync(join(out, file), readFileSync(join(folder, file)));
	}
	const work = JSON.parse(readFileSync(join(out, 'vm-work.json'), 'utf8'));
	const {milliseconds, ...remaining} = work.remaining;
	assert.equal(remaining.checks, 0);
	assert.ok(milliseconds > 0);
	return {report: JSON.parse(raw), remaining, samples, invocations, observerMs, receipts, thresholdAt};
}
