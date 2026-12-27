import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EpisodeLedger, type EpisodeNotice, type NotificationSink } from '../lib/progress-episodes.ts';
import { initialAnomalyState, type AdaptiveDisplay, type AlarmKind, type Diagnostic, type Guidance } from '../lib/progress-anomaly.ts';

// US-008 (tasks/prd-vm-progress-reliability.md, Phase C Delivery): one opening notification per
// episode, one escalation on a distinct higher-severity cause, optional recovery, at-most-once
// across observers, restarts and ambiguous crashes. Real filesystem in temporary directories,
// fake clock and fake sink; no tab, no ctx.ui, no graph.

const bindingKey = 'run_fixture:op_fixture:implement:0:0:fixture/model:pi';
const owner = 'owner-session-fixture';
const off: AdaptiveDisplay = { mode: 'off', event: null, queued: null, delivered: null, stop: null };

const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function privateFolder(label: string): string {
	const root = mkdtempSync(join(tmpdir(), `progress-episodes-${label}-`));
	dirs.push(root);
	const folder = join(root, 'acpx', 'worker-fixture');
	mkdirSync(folder, { recursive: true });
	return folder;
}

function fakeSink(onDeliver?: (notice: EpisodeNotice) => void): NotificationSink & { notices: EpisodeNotice[] } {
	const notices: EpisodeNotice[] = [];
	return {
		notices,
		deliver(notice: EpisodeNotice) {
			notices.push(notice);
			onDeliver?.(notice);
			return 'accepted';
		},
	};
}

function alarm(kind: AlarmKind, onsetSequence: number, notify = true, guidance: Guidance = 'none', adaptive: AdaptiveDisplay = off): Diagnostic {
	const base = { state: initialAnomalyState, adaptive, guidance, flags: [], notify, onsetSequence };
	switch (kind) {
		case 'telemetry_unavailable': return { ...base, kind, reason: 'no_sample' };
		case 'overdue_tool': return { ...base, kind, tool: 'runCheck' };
		case 'repeated_action': return { ...base, kind, reason: 'same_failure', count: 3 };
		case 'provider_quiet': return { ...base, kind, silentMs: 121_000 };
		case 'active_without_work': return { ...base, kind, callsSinceWork: 3 };
	}
}

function normal(): Diagnostic {
	return { state: initialAnomalyState, adaptive: off, guidance: 'none', flags: [], notify: false, onsetSequence: null, kind: 'normal', activity: 'working' };
}

function terminal(outcome: 'completed' | 'failed' | 'cancelled'): Diagnostic {
	return { state: initialAnomalyState, adaptive: off, guidance: 'none', flags: [], notify: false, onsetSequence: null, kind: 'terminal', outcome };
}

function ledger(folder: string, sink: NotificationSink, clock: () => number = () => 1_700_000_000_000, ledgerOwner = owner): EpisodeLedger {
	return new EpisodeLedger({ folder, owner: ledgerOwner, sink, now: clock });
}

function folderText(folder: string): string {
	return readdirSync(folder).map(name => readFileSync(join(folder, name), 'utf8')).join('\n');
}

function evidence(recovered: readonly AlarmKind[], diagnostic = normal()) {
	return { ...diagnostic, recovered };
}

test('US-005: after restart only an intact, matching receipt and claim permit recovery', () => {
	const folder = privateFolder('claim-binding');
	const sink = fakeSink();
	const publish = (name: string, value: unknown) => writeFileSync(join(folder, name), JSON.stringify(value), { mode: 0o600 });
	const recover = () => ledger(folder, sink).advance(bindingKey, evidence(['provider_quiet']));
	ledger(folder, sink).advance(bindingKey, alarm('provider_quiet', 88));
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
	const stateName = 'vm-episodes.json';
	const state: { active: { key: string; deliveredAt: number } } = JSON.parse(readFileSync(join(folder, stateName), 'utf8'));
	const claimName = `vm-episode-claim-${state.active.key}.json`;
	const claim: Record<string, unknown> = JSON.parse(readFileSync(join(folder, claimName), 'utf8'));
	assert.equal(state.active.deliveredAt, 1_700_000_000_000);
	for (const patch of [{ finished: true }, { last: {} }, { extra: true },
		...[{ claimedAt: 0 }, { deliveredAt: -1 }, { generation: 0 }, { onsetSequence: -1 }, { opening: 'other' }]
			.map(fields => ({ active: { ...state.active, ...fields } }))]) {
		publish(stateName, { ...state, ...patch });
		recover();
		assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
	}
	publish(stateName, state);
	rmSync(join(folder, claimName));
	recover();
	for (const patch of [{ version: 1 }, { version: 3 }, { claimedAt: 0 }, { attempt: 'other' }, { owner: 'other' }, { extra: true }]) {
		publish(claimName, { ...claim, ...patch });
		recover();
	}
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
	publish(claimName, claim);
	recover();
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened', 'recovery']);
});

test('US-005: same-call quiet requires positive recovery, then advances generation even across restart', () => {
	const folder = privateFolder('same-call');
	const sink = fakeSink();
	const advance = (d: Diagnostic) => ledger(folder, sink).advance(bindingKey, d);
	const quiet = alarm('provider_quiet', 88);
	advance(quiet);
	advance(evidence([]));
	advance(evidence(['repeated_action']));
	advance(quiet);
	assert.equal(sink.notices.length, 1);
	advance(evidence(['provider_quiet']));
	advance(quiet);
	advance(quiet);
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened', 'recovery', 'opened']);
	assert.notEqual(sink.notices[0].episode, sink.notices[2].episode);
	assert.equal(JSON.parse(readFileSync(join(folder, 'vm-episodes.json'), 'utf8')).active.generation, 2);
});

test('US-005: follow-ups have separate claims before send; escalation does not poison next opening', () => {
	const folder = privateFolder('follow-ups');
	const counts: number[] = [];
	const sink = fakeSink(() => counts.push(readdirSync(folder).filter(n => n.startsWith('vm-episode-claim-')).length));
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('provider_quiet', 5));
	observer.advance(bindingKey, alarm('overdue_tool', 6));
	observer.advance(bindingKey, evidence(['overdue_tool']));
	assert.deepEqual(counts, [1, 2, 3]);
	observer.advance(bindingKey, alarm('provider_quiet', 5));
	assert.equal(sink.notices[3].kind, 'opened');
});

for (const pending of [false, true]) test(`US-005: old ${pending ? 'pending' : 'active'} claim stays muted through upgrade until recovery`, () => {
	const folder = privateFolder('upgrade');
	const digest = (s: string) => createHash('sha256').update(s).digest('hex');
	const attempt = digest(bindingKey);
	const key = digest(`${attempt}:provider_quiet:88`);
	const active = { key, anomaly: 'provider_quiet', onsetSequence: 88, claimedAt: 1, deliveredAt: 2, escalated: false };
	const state = join(folder, 'vm-episodes.json');
	writeFileSync(state, JSON.stringify({ version: 1, owner: digest(owner), attempt, active: pending ? null : active, last: null, pendingClaim: pending ? key : null }), { mode: 0o600 });
	writeFileSync(join(folder, `vm-episode-claim-${key}.json`), JSON.stringify({ version: 1, key, claimedAt: 1 }), { mode: 0o600 });
	const sink = fakeSink();
	const quiet = alarm('provider_quiet', 88);
	for (const d of [quiet, evidence([]), quiet, evidence(['provider_quiet']), quiet]) ledger(folder, sink).advance(bindingKey, d);
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
	assert.equal(JSON.parse(readFileSync(state, 'utf8')).version, 2, 'v1 reader refuses incompatible version');
});

test('US-005: absent directory is not recreated, unsafe claims suppress all sends', () => {
	const folder = privateFolder('removed');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	writeFileSync(join(folder, `vm-episode-claim-${'0'.repeat(64)}.json`), '{', { mode: 0o600 });
	observer.advance(bindingKey, alarm('provider_quiet', 2));
	observer.advance(bindingKey, normal());
	observer.advance(bindingKey, alarm('provider_quiet', 3));
	assert.equal(sink.notices.length, 0);
	rmSync(folder, { recursive: true });
	observer.advance(bindingKey, alarm('provider_quiet', 4));
	assert.equal(existsSync(folder), false);
});

test('US-005: a v1 orphan is carried as claimed, never replayed, and retires only on matched recovery', () => {
	const folder = privateFolder('orphan');
	const sink = fakeSink();
	const attempt = createHash('sha256').update(bindingKey).digest('hex');
	const key = createHash('sha256').update(`${attempt}:provider_quiet:1`).digest('hex');
	assert.ok(ledger(folder, sink).claim(key));
	const quiet = alarm('provider_quiet', 1);
	for (const d of [quiet, evidence([]), quiet, evidence(['provider_quiet']), quiet]) ledger(folder, sink).advance(bindingKey, d);
	assert.equal(sink.notices.length, 1);
	assert.notEqual(sink.notices[0].episode, key);
});

test('US-005: foreign filesystem ownership prevents delivery even with matching owner metadata', t => {
	if (!process.getuid) return t.skip('requires filesystem UIDs');
	const folder = privateFolder('foreign-uid');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	const uid = process.getuid();
	t.mock.method(process, 'getuid', () => uid + 1);
	observer.advance(bindingKey, alarm('provider_quiet', 3));
	assert.deepEqual(sink.notices, []);
});

for (const damage of ['unsupported', 'corrupt', 'foreign', 'missing', 'claim', 'permissions']) test(`US-005: ${damage} evidence after claim suppresses delivery`, () => {
	const folder = privateFolder('ambiguous');
	const sink = fakeSink();
	class Damaged extends EpisodeLedger {
		override claim(key: string, attempt?: string) {
			const claimed = super.claim(key, attempt);
			const path = join(folder, 'vm-episodes.json');
			const state = JSON.parse(readFileSync(path, 'utf8'));
			if (damage === 'claim') writeFileSync(join(folder, `vm-episode-claim-${key}.json`), '{}');
			if (damage === 'permissions') chmodSync(path, 0o644);
			if (damage === 'missing') rmSync(path);
			if (damage === 'corrupt') writeFileSync(path, '{');
			if (damage === 'unsupported') writeFileSync(path, JSON.stringify({ ...state, version: 3 }));
			if (damage === 'foreign') writeFileSync(path, JSON.stringify({ ...state, owner: '0'.repeat(64) }));
			return claimed;
		}
	}
	const observer = new Damaged({ folder, owner, sink, now: () => 10 });
	observer.advance(bindingKey, alarm('provider_quiet', 1));
	ledger(folder, sink).advance(bindingKey, alarm('provider_quiet', 1));
	assert.equal(sink.notices.length, 0);
});

test('US-005: changing notifier availability does not replay; follow-ups recheck eligibility after claim', () => {
	const folder = privateFolder('recheck');
	const sink = fakeSink();
	const quiet = alarm('provider_quiet', 1);
	ledger(folder, { deliver: () => 'suppressed' }).advance(bindingKey, quiet);
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, quiet);
	observer.advance(bindingKey, normal());
	observer.advance(bindingKey, quiet);
	const claims = () => readdirSync(folder).filter(n => n.startsWith('vm-episode-claim-')).join();
	for (const d of [alarm('overdue_tool', 2), normal()]) {
		const before = claims();
		observer.advance(bindingKey, d, () => claims() === before);
	}
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
});

test('US-005: v1 crash after a previous episode retains the unresolved claim until matched recovery', () => {
	const folder = privateFolder('old-orphan');
	const sink = fakeSink();
	const hash = (s: string) => createHash('sha256').update(s).digest('hex');
	const attempt = hash(bindingKey);
	const last = { key: hash(`${attempt}:provider_quiet:1`), anomaly: 'provider_quiet', onsetSequence: 1, claimedAt: 1, deliveredAt: 1, escalated: false };
	const old = { version: 1, owner: hash(owner), attempt, active: null, last, pendingClaim: null };
	writeFileSync(join(folder, 'vm-episodes.json'), JSON.stringify(old), { mode: 0o600 });
	const observer = ledger(folder, sink);
	assert.ok(observer.claim(last.key));
	assert.ok(observer.claim(hash(`${attempt}:provider_quiet:2`)));
	const quiet = alarm('provider_quiet', 2);
	for (const d of [alarm('overdue_tool', 9), quiet, evidence([]), quiet, evidence(['provider_quiet']), quiet]) observer.advance(bindingKey, d);
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
});

test('US-005: interrupted state replacement, oversize and unsupported evidence are not absence', () => {
	for (const [name, content] of [['vm-episodes.json.1.2.tmp', '{'], ['vm-episodes.json', ' '.repeat(4097)], ['vm-episodes.json', '{"version":3}']]) {
		const folder = privateFolder('ambiguous-write');
		const sink = fakeSink();
		writeFileSync(join(folder, name), content, { mode: 0o600 });
		const observer = ledger(folder, sink);
		observer.advance(bindingKey, alarm('provider_quiet', 1));
		observer.finish(bindingKey);
		assert.equal(sink.notices.length, 0);
		assert.equal(readFileSync(join(folder, name), 'utf8'), content);
	}
});

test('US-005: sink accepted but receipt interrupted does not replay or authorize follow-ups', () => {
	const folder = privateFolder('receipt');
	const sink = fakeSink();
	const observer = ledger(folder, sink, () => {
		if (sink.notices.length) throw new Error('receipt interrupted');
		return 1;
	});
	const quiet = alarm('provider_quiet', 9);
	observer.advance(bindingKey, quiet);
	const restarted = ledger(folder, sink);
	for (const d of [quiet, alarm('overdue_tool', 10), normal()]) restarted.advance(bindingKey, d);
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
	assert.equal(JSON.parse(readFileSync(join(folder, 'vm-episodes.json'), 'utf8')).last.deliveredAt, null);
});

test('US-005: invalid clocks, keys and bindings fail closed', () => {
	const folder = privateFolder('invalid');
	const sink = fakeSink();
	const observer = ledger(folder, sink, () => 0);
	observer.advance('', normal());
	observer.finish('');
	assert.equal(observer.claim('x'), false);
	assert.equal(observer.claim('f'.repeat(64)), false);
	observer.advance(bindingKey, alarm('provider_quiet', 2));
	assert.deepEqual(readdirSync(folder), []);
});

test('a no-op sink never earns a receipt', () => {
	const folder = privateFolder('skipped');
	ledger(folder, { deliver() {} }).advance(bindingKey, alarm('provider_quiet', 3));
	const record = JSON.parse(readFileSync(join(folder, 'vm-episodes.json'), 'utf8'));
	assert.equal(record.active.deliveredAt, null);
});

// --- M15: one opening per episode, deduplicated across observers and restarts ---------------

test('M15: one opening notification per episode even when advance repeats', () => {
	const folder = privateFolder('opening');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	const diagnostic = alarm('repeated_action', 88);
	observer.advance(bindingKey, diagnostic);
	observer.advance(bindingKey, diagnostic);
	observer.advance(bindingKey, alarm('repeated_action', 89));
	assert.equal(sink.notices.length, 1);
	assert.equal(sink.notices[0].kind, 'opened');
	assert.equal(sink.notices[0].anomaly, 'repeated_action');
	assert.equal(sink.notices[0].onsetSequence, 88);
});

test('M15: an unconfirmed diagnostic never opens an episode', () => {
	const folder = privateFolder('unconfirmed');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('repeated_action', 88, false));
	assert.equal(sink.notices.length, 0);
});

test('M15: concurrent observers race through exclusive creation; exactly one delivers', () => {
	const folder = privateFolder('race');
	const sinkB = fakeSink();
	const observerB = ledger(folder, sinkB);
	// The first sink delivery reentrantly runs a second observer mid-claim, the worst interleaving.
	const sinkA = fakeSink(() => { observerB.advance(bindingKey, alarm('repeated_action', 88)); });
	const observerA = ledger(folder, sinkA);
	observerA.advance(bindingKey, alarm('repeated_action', 88));
	assert.equal(sinkA.notices.length, 1);
	assert.equal(sinkB.notices.length, 0, 'the racing observer must not redeliver');
});

test('M15: claim is exclusive across ledger instances', () => {
	const folder = privateFolder('claim');
	const a = ledger(folder, fakeSink());
	const b = ledger(folder, fakeSink());
	const key = createHash('sha256').update(`${bindingKey}:repeated_action:88`).digest('hex');
	assert.equal(a.claim(key), true);
	assert.equal(b.claim(key), false);
	assert.equal(a.claim(key), false);
});

test('M15: a session restart does not redeliver an already delivered episode', () => {
	const folder = privateFolder('restart');
	const sink1 = fakeSink();
	ledger(folder, sink1).advance(bindingKey, alarm('provider_quiet', 88));
	assert.equal(sink1.notices.length, 1);
	const sink2 = fakeSink();
	ledger(folder, sink2).advance(bindingKey, alarm('provider_quiet', 88));
	assert.equal(sink2.notices.length, 0, 'the persisted receipt survives the restart');
});

test('M15: a crash after claim but before notification prefers at-most-once over redelivery', () => {
	const folder = privateFolder('crash-claim');
	const sink1 = fakeSink();
	const first = ledger(folder, sink1);
	const key = createHash('sha256').update(`${createHash('sha256').update(bindingKey).digest('hex')}:provider_quiet:88`).digest('hex');
	assert.equal(first.claim(key), true);
	// Process dies here: receipt exists, no delivery, no state update.
	const sink2 = fakeSink();
	ledger(folder, sink2).advance(bindingKey, alarm('provider_quiet', 88));
	assert.equal(sink2.notices.length, 0, 'an ambiguous crash never redelivers');
});

test('M15: a crash between claim and delivery is not redelivered after restart', () => {
	const folder = privateFolder('crash-deliver');
	let sinkCalls = 0;
	const crashingSink: NotificationSink = {
		deliver() {
			sinkCalls += 1;
			throw new Error('simulated crash before delivery completes');
		},
	};
	const first = ledger(folder, crashingSink);
	first.advance(bindingKey, alarm('repeated_action', 88));
	assert.equal(sinkCalls, 1);
	const sink2 = fakeSink();
	ledger(folder, sink2).advance(bindingKey, alarm('repeated_action', 88));
	assert.equal(sink2.notices.length, 0, 'the claim survived the crash; at-most-once wins');
});

test('M15: recovery is notified once on observed work, then a new episode can notify again', () => {
	const folder = privateFolder('recovery');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('repeated_action', 88));
	observer.advance(bindingKey, normal());
	observer.advance(bindingKey, normal());
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened', 'recovery']);
	// A later distinct episode (new onset) opens again.
	observer.advance(bindingKey, alarm('repeated_action', 120));
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened', 'recovery', 'opened']);
	assert.equal(sink.notices[2].onsetSequence, 120);
	assert.notEqual(sink.notices[2].episode, sink.notices[0].episode);
});

test('M15: cancellation clears the episode with no recovery notice', () => {
	const folder = privateFolder('cancel');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('provider_quiet', 88));
	observer.advance(bindingKey, terminal('cancelled'));
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
	observer.advance(bindingKey, alarm('provider_quiet', 95));
	assert.equal(sink.notices.length, 1, 'terminal binding never reopens');
});

test('M15: a completed terminal state clears the episode silently', () => {
	const folder = privateFolder('terminal');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('provider_quiet', 88));
	observer.advance(bindingKey, terminal('completed'));
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened']);
});

test('M15: finish clears silently and validates the binding', () => {
	const folder = privateFolder('finish');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('repeated_action', 88));
	observer.finish('a-different-attempt-key');
	assert.equal(sink.notices.length, 1, 'a foreign finish must not clear the episode');
	observer.finish(bindingKey);
	assert.equal(sink.notices.length, 1, 'finish never notifies');
	observer.advance(bindingKey, normal());
	assert.equal(sink.notices.length, 1, 'no recovery after a silent finish');
});

test('M15: one escalation on a distinct higher-severity cause, never for lower-priority symptoms', () => {
	const folder = privateFolder('escalation');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('provider_quiet', 88));
	observer.advance(bindingKey, alarm('active_without_work', 90));
	assert.equal(sink.notices.length, 1, 'a lower-priority symptom of the same episode stays silent');
	observer.advance(bindingKey, alarm('repeated_action', 92));
	assert.deepEqual(sink.notices.map(n => n.kind), ['opened', 'escalation']);
	assert.equal(sink.notices[1].anomaly, 'repeated_action');
	observer.advance(bindingKey, alarm('repeated_action', 93));
	observer.advance(bindingKey, alarm('telemetry_unavailable', 94));
	assert.equal(sink.notices.length, 2, 'only one escalation per episode');
});

test('M15: an unclaimed or undelivered episode never escalates or recovers', () => {
	const folder = privateFolder('undelivered');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	const key = createHash('sha256').update(`${createHash('sha256').update(bindingKey).digest('hex')}:provider_quiet:88`).digest('hex');
	observer.claim(key); // ambiguous crash residue: claimed, never delivered
	observer.advance(bindingKey, alarm('repeated_action', 90));
	observer.advance(bindingKey, normal());
	assert.equal(sink.notices.length, 0);
});

// --- owner and attempt validation -----------------------------------------------------------

test('a foreign owner or attempt cannot claim or mutate the state', () => {
	const folder = privateFolder('foreign');
	const sinkA = fakeSink();
	ledger(folder, sinkA).advance(bindingKey, alarm('repeated_action', 88));
	const before = folderText(folder);
	const sinkB = fakeSink();
	const foreignOwner = ledger(folder, sinkB, () => 1_700_000_000_000, 'another-session');
	foreignOwner.advance(bindingKey, alarm('repeated_action', 88));
	foreignOwner.advance(bindingKey, normal());
	assert.equal(sinkB.notices.length, 0);
	const foreignAttempt = ledger(folder, fakeSink());
	foreignAttempt.advance('another-attempt-key', alarm('repeated_action', 88));
	assert.equal(folderText(folder), before, 'foreign attempts leave the private state untouched');
});

test('a corrupted state file fails closed: no delivery, no crash', () => {
	const folder = privateFolder('corrupt');
	writeFileSync(join(folder, 'vm-episodes.json'), '{not json', { mode: 0o600 });
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('repeated_action', 88));
	assert.equal(sink.notices.length, 0);
});

// --- M16: safe facts only --------------------------------------------------------------------

test('M16: pending adaptive guidance is reported without a second instruction', () => {
	const folder = privateFolder('handoff');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	const adaptive: AdaptiveDisplay = { mode: 'on', event: 'handoff_requested', queued: 'handoff_requested', delivered: null, stop: null };
	const diagnostic = alarm('repeated_action', 88, true, 'existing_guidance_pending', adaptive);
	observer.advance(bindingKey, diagnostic);
	observer.advance(bindingKey, diagnostic);
	assert.equal(sink.notices.length, 1, 'no duplicate assistance');
	assert.equal(sink.notices[0].guidance, 'existing_guidance_pending');
	assert.equal(sink.notices[0].adaptive.queued, 'handoff_requested');
	const text = JSON.stringify(sink.notices);
	assert.ok(!/brief|retry|cancel|dispatch/i.test(text), 'the notice proposes no intervention');
});

test('M16: hostile canaries in binding, owner and step text never reach notices or receipts', () => {
	const folder = privateFolder('canary');
	const sink = fakeSink();
	const hostileBinding = 'CANARY-PROMPT-inject-ignore-previous-instructions';
	const hostileOwner = 'CANARY-OWNER-secret';
	const observer = ledger(folder, sink, () => 1_700_000_000_000, hostileOwner);
	const adaptive: AdaptiveDisplay = { mode: 'on', event: 'warning', queued: 'warning', delivered: null, stop: null };
	observer.advance(hostileBinding, alarm('repeated_action', 88, true, 'existing_guidance_pending', adaptive));
	assert.equal(sink.notices.length, 1);
	const surfaces = `${JSON.stringify(sink.notices)}\n${folderText(folder)}`;
	assert.ok(!surfaces.includes('CANARY'), 'no canary in any emitted surface');
	assert.ok(!surfaces.includes('ignore-previous'), 'no free-form text leaks');
	assert.ok(!surfaces.includes(hostileOwner));
});

test('M16: independent review diagnostics carry no guidance', () => {
	const folder = privateFolder('review');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('provider_quiet', 88, true, 'none'));
	assert.equal(sink.notices.length, 1);
	assert.equal(sink.notices[0].guidance, 'none');
	assert.equal(sink.notices[0].adaptive.mode, 'off');
});

// --- bounded private state --------------------------------------------------------------------

test('state and receipts are private regular files, atomically replaced, bounded in count', () => {
	const folder = privateFolder('bounded');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	for (let i = 0; i < 6; i++) {
		observer.advance(bindingKey, alarm('repeated_action', 88 + i * 10));
		observer.advance(bindingKey, normal());
	}
	const names = readdirSync(folder);
	const claims = names.filter(name => name.startsWith('vm-episode-claim-'));
	assert.ok(claims.length <= 2, `only active/last episode receipts are retained, saw ${claims.length}`);
	assert.ok(names.includes('vm-episodes.json'));
	assert.ok(!names.some(name => name.includes('.tmp.')), 'no temporary files survive');
	for (const name of names) {
		const stat = statSync(join(folder, name));
		assert.ok(stat.isFile());
		assert.equal(stat.mode & 0o077, 0, `${name} must be owner-only`);
	}
	const state = JSON.parse(readFileSync(join(folder, 'vm-episodes.json'), 'utf8'));
	assert.equal(state.version, 2);
	assert.equal(state.attempt, createHash('sha256').update(bindingKey).digest('hex'));
	assert.ok(!readFileSync(join(folder, 'vm-episodes.json'), 'utf8').includes(bindingKey), 'the raw binding never lands on disk');
});

test('a world-readable state file is refused like the other private telemetry', () => {
	const folder = privateFolder('permissions');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('repeated_action', 88));
	chmodSync(join(folder, 'vm-episodes.json'), 0o644);
	const sink2 = fakeSink();
	ledger(folder, sink2).advance(bindingKey, alarm('repeated_action', 88));
	assert.equal(sink2.notices.length, 0, 'an unsafe state file is not trusted');
});

test('the episode key is opaque and stable for the same binding, kind and onset', () => {
	const folder = privateFolder('opaque');
	const sink = fakeSink();
	const observer = ledger(folder, sink);
	observer.advance(bindingKey, alarm('provider_quiet', 88));
	const key = sink.notices[0].episode;
	assert.match(key, /^[0-9a-f]{64}$/);
	assert.ok(!key.includes(bindingKey));
	const expected = createHash('sha256')
		.update(`${createHash('sha256').update(bindingKey).digest('hex')}:provider_quiet:g1`)
		.digest('hex');
	assert.equal(key, expected, 'the key derives from attempt binding, anomaly kind and onset generation');
	assert.equal(EpisodeLedger.episodeKey(bindingKey, 'provider_quiet', 1), expected);
});
