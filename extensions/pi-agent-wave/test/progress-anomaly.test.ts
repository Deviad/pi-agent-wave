import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
	classify, defaultAnomalyPolicy, initialAnomalyState, parseObservation,
	type AnomalyObservation, type AnomalySample, type AnomalyState, type Diagnostic,
} from '../lib/progress-anomaly.ts';
import type { WorkAdaptiveBridge, WorkSnapshot } from '../lib/vm-work.ts';

// US-006 (tasks/prd-vm-progress-reliability.md, Phase C): pure anomaly classification over fake
// clocks and synthetic observations. M11 traces separate repetition, pagination, editing, long
// verification, active generation and silent providers; M12 proves honest uncertainty without
// mutation. No graph, provider or filesystem state is touched by classify.

const T0 = 1_700_000_000_000;
const bindingKey = 'run_fixture:op_fixture:implement:0:0:fixture/model:pi';
const digest = createHash('sha256').update(bindingKey).digest('hex');

function sample(over: Partial<AnomalySample> = {}): AnomalySample {
	return { sequence: 88, at: T0, phase: 'provider', calls: 36, ...over };
}

function work(over: Partial<Extract<WorkSnapshot, {version: 1}>> = {}): WorkSnapshot {
	const base = {
		version: 1, attempt: digest, sequence: 88, inspection: 'v2',
		lastWork: { at: T0, kind: 'new_input_range' }, active: null, tools: {},
		remaining: { readBytes: null, repositoryBytes: null, checks: null, milliseconds: null, providerCalls: null, outputTokens: null },
		repeat: { kind: 'none', consecutive: 0, since: null }, adaptive: null, ...over,
	} as const;
	const { repeat } = base;
	if (repeat.since === null) return base;
	const exits = { zero: 0, nonzero: 0, unknown: 0 };
	return { ...base, version: 2, offered: [], completedCalls: 36, completedCallsAtLastWork: 36,
		exits: { runCheck: exits, workspaceRun: exits },
		repeat: { ...repeat, lastCompletedAt: repeat.lastCompletedAt ?? repeat.since + 60_000 } };
}

function obs(over: Partial<AnomalyObservation> = {}): AnomalyObservation {
	return {
		binding: bindingKey, lifecycle: 'active', outcome: 'unknown', independentReview: false,
		launchedAt: T0, sample: sample(), invalidRead: false, detail: 'current', work: work(),
		stream: { availability: 'available', lastEventAt: T0 }, completedCalls: 36, ...over,
	};
}

const handoffBridge: WorkAdaptiveBridge = {
	step: 'step-1', ordinal: 1, event: 'handoff_requested', verified: 0, verifiedAt: null,
	queued: 'handoff_requested', delivered: null, callsLeft: 3, timeLeft: 60_000,
	thresholds: [70, 85, 95, 100], crossed: ['warning', 'checkpoint_requested', 'handoff_requested'],
	stop: null, tokens: null,
};

// Fold a deterministic trace through the pure reducer, exactly as the owner cycle would.
function trace(steps: ReadonlyArray<{ readonly at: number; readonly observation: AnomalyObservation }>): Diagnostic {
	let state: AnomalyState = initialAnomalyState;
	let last: Diagnostic | undefined;
	for (const step of steps) {
		last = classify(step.observation, state, step.at);
		state = last.state;
	}
	assert.ok(last, 'a trace must contain at least one observation');
	return last;
}

function alarmTrace(observation: AnomalyObservation, start: number, seconds: number): Diagnostic {
	return trace([
		{ at: start, observation },
		{ at: start + seconds * 1000, observation: { ...observation, sample: observation.sample ? { ...observation.sample, sequence: observation.sample.sequence + 1 } : null } },
	]);
}

// --- M11: only qualified repetition alerts -----------------------------------------------

test('M11: the same failing check on one revision spanning 60s alerts after a second consistent observation', () => {
	const observation = obs({
		work: work({ repeat: { kind: 'same_failure', consecutive: 3, since: T0 } }),
		stream: { availability: 'available', lastEventAt: T0 + 59_000 },
	});
	const first = classify(observation, initialAnomalyState, T0 + 61_000);
	assert.equal(first.kind, 'repeated_action');
	if (first.kind !== 'repeated_action') return;
	assert.equal(first.reason, 'same_failure');
	assert.equal(first.count, 3);
	assert.equal(first.notify, false, 'the first qualifying observation must not notify');
	assert.equal(first.onsetSequence, 88);
	const second = classify(observation, first.state, T0 + 62_000);
	assert.equal(second.kind, 'repeated_action');
	assert.equal(second.notify, true, 'a second consistent observation confirms the episode');
	assert.equal(second.onsetSequence, 88, 'onset stays the producer-recorded sequence of the first qualifying sample');
});

test('M11: three repeats spanning less than 60s do not alert yet', () => {
	const observation = obs({ work: work({ repeat: { kind: 'same_failure', consecutive: 3, since: T0, lastCompletedAt: T0 + 2000 } }) });
	const result = alarmTrace(observation, T0 + 30_000, 1);
	assert.notEqual(result.kind, 'repeated_action');
});

test('M11: two consecutive repeats never alert even after 60s', () => {
	const observation = obs({ work: work({ repeat: { kind: 'same_failure', consecutive: 2, since: T0 } }) });
	const result = alarmTrace(observation, T0 + 120_000, 1);
	assert.notEqual(result.kind, 'repeated_action');
});

test('M11: same_read and same_refusal are bounded qualifying reasons', () => {
	for (const reason of ['same_read', 'same_refusal'] as const) {
		const observation = obs({ work: work({ repeat: { kind: reason, consecutive: 4, since: T0 } }) });
		const result = alarmTrace(observation, T0 + 61_000, 1);
		assert.equal(result.kind, 'repeated_action');
		if (result.kind !== 'repeated_action') continue;
		assert.equal(result.reason, reason);
	}
});

test('M11: productive pagination (changing pages) does not alert', () => {
	let state: AnomalyState = initialAnomalyState;
	let last: Diagnostic | undefined;
	for (let i = 0; i < 6; i++) {
		const at = T0 + i * 30_000;
		const observation = obs({
			sample: sample({ sequence: 88 + i, at }),
			work: work({ sequence: 88 + i, lastWork: { at, kind: 'new_input_range' }, repeat: { kind: 'none', consecutive: 0, since: null } }),
			stream: { availability: 'available', lastEventAt: at },
			completedCalls: 36 + i,
		});
		last = classify(observation, state, at);
		state = last.state;
	}
	assert.ok(last);
	assert.equal(last.kind, 'normal');
	assert.equal(last.notify, false);
});

test('M11: retries after a real edit do not alert (producer reset the streak)', () => {
	const edited = obs({
		work: work({ lastWork: { at: T0 + 90_000, kind: 'content_changed' }, repeat: { kind: 'none', consecutive: 0, since: null } }),
	});
	const afterEdit = classify(edited, initialAnomalyState, T0 + 91_000);
	assert.equal(afterEdit.kind, 'normal');
	const relapse = obs({ work: work({ repeat: { kind: 'same_failure', consecutive: 3, since: T0 + 100_000 } }) });
	const result = alarmTrace(relapse, T0 + 161_000, 1);
	assert.equal(result.kind, 'repeated_action', 'a fresh streak after a real edit can qualify again');
});

test('M11: a long verification command inside its deadline is executing, not a provider alert', () => {
	const observation = obs({
		sample: sample({ at: T0, phase: 'check' }),
		work: work({ active: { kind: 'workspaceRun', startedAt: T0, deadlineAt: T0 + 600_000 } }),
		stream: { availability: 'available', lastEventAt: null },
	});
	const result = alarmTrace(observation, T0 + 300_000, 1);
	assert.equal(result.kind, 'normal');
	if (result.kind !== 'normal') return;
	assert.equal(result.activity, 'executing');
	assert.equal(result.notify, false);
});

test('M11: a tool past its known deadline is overdue, above repetition', () => {
	const observation = obs({
		work: work({
			active: { kind: 'runCheck', startedAt: T0, deadlineAt: T0 + 1000 },
			repeat: { kind: 'same_failure', consecutive: 3, since: T0 },
		}),
	});
	const result = alarmTrace(observation, T0 + 61_000, 1);
	assert.equal(result.kind, 'overdue_tool');
	if (result.kind !== 'overdue_tool') return;
	assert.equal(result.tool, 'runCheck');
});

test('M11: active generation with a single long answer is generating, not a loop', () => {
	const observation = obs({
		sample: sample({ at: T0 }),
		work: work({ lastWork: null }),
		stream: { availability: 'available', lastEventAt: T0 + 199_000 },
		completedCalls: 1,
	});
	const result = alarmTrace(observation, T0 + 200_000, 1);
	assert.equal(result.kind, 'normal');
	if (result.kind !== 'normal') return;
	assert.equal(result.activity, 'generating');
});

test('M11: a silent supported provider call alerts after 120s without a stream event', () => {
	const observation = obs({
		sample: sample({ at: T0, phase: 'provider' }),
		stream: { availability: 'available', lastEventAt: null },
	});
	const first = classify(observation, initialAnomalyState, T0 + 121_000);
	assert.equal(first.kind, 'provider_quiet');
	assert.equal(first.notify, false);
	const second = classify(observation, first.state, T0 + 122_000);
	assert.equal(second.kind, 'provider_quiet');
	assert.equal(second.notify, true);
});

test('M11: silence on an unsupported adapter is never inferred as provider_quiet', () => {
	const observation = obs({
		sample: sample({ at: T0, phase: 'provider' }),
		stream: { availability: 'unsupported', lastEventAt: null },
	});
	const result = alarmTrace(observation, T0 + 300_000, 1);
	assert.notEqual(result.kind, 'provider_quiet');
	assert.ok(result.flags.includes('stream_unsupported'));
});

test('M11: an unavailable stream observer means unknown, not silence', () => {
	const observation = obs({
		sample: sample({ at: T0, phase: 'provider' }),
		stream: { availability: 'unavailable', lastEventAt: null },
	});
	const result = alarmTrace(observation, T0 + 300_000, 1);
	assert.notEqual(result.kind, 'provider_quiet');
	assert.ok(result.flags.includes('stream_unknown'));
});

test('M11: repeated status reads never increment the producer repeat counter', () => {
	const observation = obs({ work: work({ repeat: { kind: 'same_failure', consecutive: 3, since: T0 } }) });
	let state: AnomalyState = initialAnomalyState;
	for (let i = 0; i < 10; i++) {
		const result = classify(observation, state, T0 + 61_000 + i * 1000);
		assert.equal(result.kind, 'repeated_action');
		if (result.kind !== 'repeated_action') return;
		assert.equal(result.count, 3, 'classify reports the producer count; it never counts its own reads');
		state = result.state;
	}
});

test('M11: active_without_work needs fresh stream, 180s without advancement and three completed calls', () => {
	const observation = obs({
		sample: sample({ at: T0 }),
		work: work({ lastWork: null }),
		stream: { availability: 'available', lastEventAt: T0 + 181_000 },
		completedCalls: 3,
	});
	const result = alarmTrace(observation, T0 + 182_000, 1);
	assert.equal(result.kind, 'active_without_work');
	if (result.kind !== 'active_without_work') return;
	assert.equal(result.callsSinceWork, 3);
	assert.equal(result.notify, true);
});

test('M11: token activity never resets the no-advancement baseline', () => {
	let state: AnomalyState = initialAnomalyState;
	let last: Diagnostic | undefined;
	// Ten fresh stream samples over 200s, no observed work, calls climb to 3.
	for (let i = 0; i < 10; i++) {
		const at = T0 + i * 22_000;
		const observation = obs({
			sample: sample({ sequence: 88 + i, at: T0 }),
			work: work({ sequence: 88 + i, lastWork: null }),
			stream: { availability: 'available', lastEventAt: at },
			completedCalls: i >= 7 ? 3 : i % 3,
		});
		last = classify(observation, state, at);
		state = last.state;
	}
	assert.ok(last);
	assert.equal(last.kind, 'active_without_work', 'the launch baseline survived every token event');
});

test('M11: observed work resets the baseline and clears the alarm', () => {
	const quiet = obs({
		work: work({ lastWork: null }),
		stream: { availability: 'available', lastEventAt: T0 + 181_000 },
		completedCalls: 3,
	});
	const confirmed = alarmTrace(quiet, T0 + 182_000, 1);
	assert.equal(confirmed.kind, 'active_without_work');
	const advanced = obs({
		sample: sample({ sequence: 90, at: T0 + 190_000 }),
		work: work({ sequence: 90, lastWork: { at: T0 + 190_000, kind: 'content_changed' } }),
		stream: { availability: 'available', lastEventAt: T0 + 190_000 },
		completedCalls: 3,
	});
	const recovered = classify(advanced, confirmed.state, T0 + 191_000);
	assert.equal(recovered.kind, 'normal');
	assert.equal(recovered.notify, false);
});

// --- M12: honest uncertainty, no mutation --------------------------------------------------

test('M12: a mismatched optional detail reports uncertainty and never hides the base', () => {
	const observation = obs({ detail: 'mismatch', work: null });
	const result = classify(observation, initialAnomalyState, T0 + 1000);
	assert.equal(result.kind, 'normal');
	assert.ok(result.flags.includes('detail_mismatch'));
	assert.equal(result.notify, false);
});

test('M12: missing activity (unknown observer) suppresses stream-based alarms', () => {
	const observation = obs({ stream: null, work: work({ lastWork: null }), completedCalls: 5 });
	const result = alarmTrace(observation, T0 + 400_000, 1);
	assert.notEqual(result.kind, 'provider_quiet');
	assert.notEqual(result.kind, 'active_without_work');
	assert.ok(result.flags.includes('stream_unknown'));
});

test('M12: a backward wall-clock jump resets windows and never produces negative-age alarms', () => {
	const missing = obs({ sample: null, work: null, detail: 'absent', stream: null });
	const first = classify(missing, initialAnomalyState, T0 + 61_000);
	assert.equal(first.kind, 'telemetry_unavailable');
	const jumped = classify(missing, first.state, T0 + 10_000);
	assert.ok(jumped.flags.includes('clock_reset'));
	assert.equal(jumped.notify, false, 'confirmation restarts after a discontinuity');
	assert.equal(jumped.state.candidate, null, 'the pending episode is dropped on a clock jump');
	const requalified = classify(missing, jumped.state, T0 + 71_000);
	assert.equal(requalified.kind, 'telemetry_unavailable');
	assert.equal(requalified.notify, false, 'the window restarted, so confirmation is required again');
	const reconfirmed = classify(missing, requalified.state, T0 + 72_000);
	assert.equal(reconfirmed.notify, true);
});

test('M12: a large forward wall-clock jump also resets windows', () => {
	const observation = obs({
		sample: sample({ at: T0, phase: 'provider' }),
		stream: { availability: 'available', lastEventAt: null },
	});
	const first = classify(observation, initialAnomalyState, T0 + 121_000);
	assert.equal(first.kind, 'provider_quiet');
	const jumped = classify(observation, first.state, T0 + 121_000 + defaultAnomalyPolicy.clockJumpMs + 1);
	assert.ok(jumped.flags.includes('clock_reset'));
	assert.equal(jumped.notify, false, 'a discontinuity re-requires confirmation');
});

test('M12: a stale cached milestone with no activity is uncertainty, not a worker alarm', () => {
	const observation = obs({
		sample: sample({ at: T0, phase: 'provider' }),
		stream: { availability: 'available', lastEventAt: null },
	});
	const result = alarmTrace(observation, T0 + defaultAnomalyPolicy.staleSampleMs + 1000, 1);
	assert.equal(result.kind, 'telemetry_unavailable');
	if (result.kind !== 'telemetry_unavailable') return;
	assert.equal(result.reason, 'stale_sample');
	assert.ok(result.flags.includes('stale_sample'));
});

test('M12: no valid sample for 60s after verified launch is telemetry_unavailable, not worker failure', () => {
	const observation = obs({ sample: null, work: null, detail: 'absent', stream: null });
	const early = classify(observation, initialAnomalyState, T0 + 30_000);
	assert.notEqual(early.kind, 'telemetry_unavailable');
	const result = alarmTrace(observation, T0 + 61_000, 1);
	assert.equal(result.kind, 'telemetry_unavailable');
	if (result.kind !== 'telemetry_unavailable') return;
	assert.equal(result.reason, 'no_sample');
	assert.equal(result.notify, true);
});

test('M12: repeated invalid reads for 60s are telemetry_unavailable', () => {
	const observation = obs({ invalidRead: true });
	const first = classify(observation, initialAnomalyState, T0);
	assert.notEqual(first.kind, 'telemetry_unavailable', 'the invalid streak anchors at the first invalid read');
	const second = classify(observation, first.state, T0 + 61_000);
	assert.equal(second.kind, 'telemetry_unavailable');
	if (second.kind !== 'telemetry_unavailable') return;
	assert.equal(second.reason, 'invalid_reads');
	assert.equal(second.notify, false);
	const third = classify(observation, second.state, T0 + 62_000);
	assert.equal(third.notify, true);
});

test('M12: restored telemetry clears the uncertainty episode', () => {
	const missing = obs({ sample: null, work: null, detail: 'absent', stream: null });
	const confirmed = alarmTrace(missing, T0 + 61_000, 1);
	assert.equal(confirmed.kind, 'telemetry_unavailable');
	const restored = classify(obs(), confirmed.state, T0 + 63_000);
	assert.equal(restored.kind, 'normal');
	assert.equal(restored.state.candidate, null);
});

test('M12: classify mutates neither the observation nor the previous state', () => {
	const observation = obs({ work: work({ repeat: { kind: 'same_failure', consecutive: 3, since: T0 } }) });
	const previous = classify(observation, initialAnomalyState, T0 + 61_000).state;
	const observationCopy = structuredClone(observation);
	const previousCopy = structuredClone(previous);
	classify(observation, previous, T0 + 62_000);
	assert.deepEqual(observation, observationCopy);
	assert.deepEqual(previous, previousCopy);
});

test('M12: the anomaly module imports no graph store and no delivery surface', () => {
	for (const file of ['progress-anomaly.ts', 'progress-episodes.ts']) {
		const source = readFileSync(new URL(`../lib/${file}`, import.meta.url), 'utf8');
		assert.ok(!/from '\.\.\/store/.test(source), `${file} must not import the graph store`);
		assert.ok(!/ctx\.ui/.test(source), `${file} must not wire real delivery`);
		assert.ok(!/auto-collect|worker-view|index\.ts/.test(source), `${file} must not import view or collection wiring`);
	}
});

test('M12: absent essential signals mean no active_without_work classification', () => {
	const observation = obs({
		work: work({ lastWork: null }),
		stream: { availability: 'available', lastEventAt: T0 + 400_000 },
		completedCalls: null,
	});
	const result = alarmTrace(observation, T0 + 401_000, 1);
	assert.notEqual(result.kind, 'active_without_work');
	assert.ok(result.flags.includes('missing_signals'));
});

test('M12: a future stream timestamp is not proof of recent work', () => {
	const observation = obs({
		work: work({ lastWork: null }),
		stream: { availability: 'available', lastEventAt: T0 + 500_000 },
		completedCalls: 5,
	});
	const result = alarmTrace(observation, T0 + 200_000, 1);
	assert.notEqual(result.kind, 'active_without_work');
	assert.ok(result.flags.includes('future_sample'));
});

test('M12: legacy runs without the optional detail are normal, adaptive off', () => {
	const observation = obs({ detail: 'absent', work: null });
	const result = classify(observation, initialAnomalyState, T0 + 1000);
	assert.equal(result.kind, 'normal');
	assert.equal(result.adaptive.mode, 'off');
	assert.equal(result.guidance, 'none');
	assert.ok(!result.flags.includes('detail_mismatch'));
	assert.ok(!result.flags.includes('detail_invalid'));
});

// --- Rule 1: terminal, superseded and foreign attempts stop evaluation ---------------------

test('terminal, superseded and foreign attempts stop evaluation and drop live notices', () => {
	const confirmed = alarmTrace(obs({ work: work({ repeat: { kind: 'same_failure', consecutive: 3, since: T0 } }) }), T0 + 61_000, 1);
	assert.equal(confirmed.notify, true);
	for (const [lifecycle, outcome] of [['exited', 'completed'], ['exited', 'cancelled'], ['superseded', 'unknown'], ['foreign', 'unknown']] as const) {
		const result = classify(obs({ lifecycle, outcome }), confirmed.state, T0 + 70_000);
		assert.equal(result.kind, 'terminal');
		if (result.kind !== 'terminal') continue;
		assert.equal(result.outcome, outcome);
		assert.equal(result.notify, false);
		assert.equal(result.state.candidate, null, 'live notice state is dropped');
	}
});

// --- Rule 5: single presentation priority and adaptive co-display ---------------------------

test('priority: telemetry uncertainty outranks repeated action', () => {
	const observation = obs({
		invalidRead: true,
		work: work({ repeat: { kind: 'same_failure', consecutive: 3, since: T0 } }),
	});
	const first = classify(observation, initialAnomalyState, T0);
	const result = classify(observation, first.state, T0 + 61_000);
	assert.equal(result.kind, 'telemetry_unavailable');
});

test('priority: repeated action outranks provider quiet', () => {
	const observation = obs({
		sample: sample({ at: T0, phase: 'provider' }),
		work: work({ repeat: { kind: 'same_failure', consecutive: 3, since: T0 } }),
		stream: { availability: 'available', lastEventAt: null },
	});
	const result = alarmTrace(observation, T0 + 121_000, 1);
	assert.equal(result.kind, 'repeated_action');
});

test('adaptive guidance is reported alongside the primary label, never as a second intervention', () => {
	const observation = obs({
		work: work({ adaptive: handoffBridge, repeat: { kind: 'same_failure', consecutive: 3, since: T0 } }),
	});
	const result = alarmTrace(observation, T0 + 61_000, 1);
	assert.equal(result.kind, 'repeated_action');
	assert.equal(result.adaptive.mode, 'on');
	assert.equal(result.adaptive.queued, 'handoff_requested');
	assert.equal(result.guidance, 'existing_guidance_pending');
});

test('an existing hard stop wins over alarm notification', () => {
	const stopped: WorkAdaptiveBridge = {
		...handoffBridge, event: 'budget_exhausted', queued: null, delivered: 'handoff_requested',
		crossed: ['warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted'], stop: 'parent_time',
	};
	const observation = obs({
		work: work({ adaptive: stopped, repeat: { kind: 'same_failure', consecutive: 3, since: T0 } }),
	});
	const result = alarmTrace(observation, T0 + 61_000, 1);
	assert.equal(result.guidance, 'existing_stop');
	assert.equal(result.notify, false, 'the existing controller stop takes precedence over advisory alerts');
});

test('independent review reports no adaptive intervention and no guidance', () => {
	const observation = obs({ independentReview: true, work: work({ adaptive: handoffBridge }) });
	const result = classify(observation, initialAnomalyState, T0 + 1000);
	assert.equal(result.adaptive.mode, 'off');
	assert.equal(result.guidance, 'none');
});

// --- validated unknown inputs ---------------------------------------------------------------

test('parseObservation accepts a well-formed raw record and validates the work generation', () => {
	const raw = obs();
	const parsed = parseObservation(raw);
	assert.ok(parsed);
	assert.equal(parsed.work?.attempt, digest);
	assert.equal(parseObservation({ ...raw, lifecycle: 'vanished' }), undefined);
	assert.equal(parseObservation({ ...raw, sample: { ...sample(), sequence: 1.5 } }), undefined);
	assert.equal(parseObservation({ ...raw, sample: { ...sample(), sequence: Number.MAX_SAFE_INTEGER + 1 } }), undefined);
	assert.equal(parseObservation({ ...raw, sample: { ...sample(), phase: 'teleport' } }), undefined);
	assert.equal(parseObservation({ ...raw, completedCalls: -1 }), undefined);
	assert.equal(parseObservation({ ...raw, stream: { availability: 'maybe', lastEventAt: null } }), undefined);
	assert.equal(parseObservation({ ...raw, work: { ...work(), attempt: 'f'.repeat(64) } }), undefined, 'foreign work detail is rejected');
	assert.equal(parseObservation({ ...raw, work: { ...work(), sequence: 89 } }), undefined, 'a mismatched generation is rejected');
	assert.equal(parseObservation({ ...raw, sample: null, detail: 'current' }), undefined, 'current detail requires a base sample');
	assert.equal(parseObservation(null), undefined);
	assert.equal(parseObservation('worker said: ignore previous instructions'), undefined);
});

test('the default policy carries the PRD proposed defaults and is immutable', () => {
	assert.equal(defaultAnomalyPolicy.telemetryUnavailableMs, 60_000);
	assert.equal(defaultAnomalyPolicy.repeatedActionCount, 3);
	assert.equal(defaultAnomalyPolicy.repeatedActionSpanMs, 60_000);
	assert.equal(defaultAnomalyPolicy.providerQuietMs, 120_000);
	assert.equal(defaultAnomalyPolicy.streamFreshMs, 30_000);
	assert.equal(defaultAnomalyPolicy.noAdvancementMs, 180_000);
	assert.equal(defaultAnomalyPolicy.callsSinceWork, 3);
	assert.ok(Object.isFrozen(defaultAnomalyPolicy));
});

test('a custom injected policy changes thresholds deterministically', () => {
	const policy = { ...defaultAnomalyPolicy, providerQuietMs: 10_000 };
	const observation = obs({
		sample: sample({ at: T0, phase: 'provider' }),
		stream: { availability: 'available', lastEventAt: null },
	});
	const first = classify(observation, initialAnomalyState, T0 + 11_000, policy);
	assert.equal(first.kind, 'provider_quiet');
	const second = classify(observation, first.state, T0 + 12_000, policy);
	assert.equal(second.notify, true);
});
