import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { AgentRow } from '../store.ts';
import type { RuntimeAttempt } from './runtime-results.ts';

const labels = new Map(Object.entries({
	preparing: 'preparing request', inline: 'inline snapshot ready', indexed: 'snapshot indexed',
	provider: 'awaiting provider response', returned: 'provider returned; validating',
	reads: 'snapshot reads validated', rejected: 'proposal rejected', correcting: 'preparing correction',
	service: 'awaiting service', service_return: 'service returned', check: 'running check', check_return: 'check returned',
	preparing_guest: 'preparing guest', guest: 'awaiting guest return', guest_return: 'guest returned',
	submitted: 'proposal submitted', finished: 'broker returned; awaiting capture', failed: 'broker failed',
}));
const reasons = new Set(['syntax', 'duplicate-key', 'blocks', 'envelope', 'argument-integrity', 'schema-policy', 'stop', 'validator-failure', 'snapshot.unknown-key', 'snapshot.invalid-offset']);
const numberIn = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;

function isRecord(input: unknown): input is Record<string, unknown> {
	return input !== null && typeof input === 'object' && !Array.isArray(input);
}

const prompts = new Set(['warning', 'checkpoint_requested', 'handoff_requested']);
const events = new Set([...prompts, 'step_started', 'instruction_delivered', 'step_verified', 'step_split', 'budget_exhausted', 'recovery_blocked']);

function adaptiveState(data: unknown) {
	if (!isRecord(data)) return;
	const { step, event, verified, verifiedAt, queued, callsLeft, timeLeft } = data;
	if (typeof step !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(step) || typeof event !== 'string' || !events.has(event) ||
		!numberIn(verified, 0, 3) || !(verifiedAt === null || numberIn(verifiedAt, 1, Number.MAX_SAFE_INTEGER)) ||
		!(queued === null || typeof queued === 'string' && prompts.has(queued)) || !numberIn(callsLeft, 0, 12) || !numberIn(timeLeft, 0, 3300000)) return;
	return { step, event, verified, verifiedAt, queued, callsLeft, timeLeft };
}

export function projectAdaptive(data: unknown, now: number, terminal = false): string {
	const state = adaptiveState(data);
	if (!state) return '';
	const { step, event, verified, verifiedAt, queued, callsLeft, timeLeft } = state;
	const age = verifiedAt === null || verifiedAt > now ? 'age unknown' : `${Math.floor((now - verifiedAt) / 1000)}s ago`;
	const label = queued ? `${queued.replaceAll('_', ' ')} queued` : event.replaceAll('_', ' ');
	const action = terminal || event === 'recovery_blocked' ? 'inspect retained evidence' : 'await capture';
	return `${step} · verified ${verified} (${age}) · ${label} · ${Math.ceil(timeLeft / 1000)}s at sample · ${callsLeft} calls left · tokens unknown · ${action}${terminal ? '' : ' · '}`;
}

function parse(input: unknown, digest: string) {
	if (!isRecord(input)) return;
	const { attempt, sequence, at, phase, calls, snapshot, reads, repeats, correction, reason } = input;
	if (attempt !== digest || typeof phase !== 'string' || !labels.has(phase) ||
		!numberIn(sequence, 1, 96) || !numberIn(at, 1, Number.MAX_SAFE_INTEGER) || !numberIn(calls, 0, 16) ||
		!numberIn(reads, 0, 8) || !numberIn(repeats, 0, reads) || typeof correction !== 'boolean' ||
		(snapshot !== 'inline' && snapshot !== 'indexed' && snapshot !== 'unknown') || (snapshot !== 'indexed' && reads !== 0) ||
		(reason !== null && (typeof reason !== 'string' || !reasons.has(reason)))) return;
	const adaptive = adaptiveState(input.adaptive);
	return { sequence, at, phase, calls, snapshot, reads, repeats, correction, reason, ...(adaptive ? { adaptive } : {}) };
}

export type VmProgress = NonNullable<ReturnType<typeof parse>> & { readonly lastEventAt?: number | null };
const latest = new Map<string, VmProgress>();

function readPrivateSnapshot(path: string): unknown {
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size > 1024 || stat.mode & 0o077) return;
			const bytes = Buffer.alloc(stat.size);
			if (readSync(fd, bytes) === bytes.length) return JSON.parse(bytes.toString());
		} finally { closeSync(fd); }
	} catch { return; }
}

/** Each supervisor attempt has one private directory. No stream text is parsed as telemetry. */
export function readProgress(directory: string, name: string, key: string): VmProgress | undefined {
	if (!isAbsolute(directory) || !/^[\w-]+$/.test(name) || !key) return;
	const digest = createHash('sha256').update(key).digest('hex');
	const folder = join(directory, 'acpx', name);
	let milestone = latest.get(digest);
	const next = parse(readPrivateSnapshot(join(folder, 'vm-progress.json')), digest);
	if (next && (!milestone || (milestone.sequence < next.sequence && !['finished', 'failed'].includes(milestone.phase)))) {
		if (!milestone && latest.size >= 256) latest.delete(latest.keys().next().value ?? '');
		milestone = next;
		latest.set(digest, milestone);
	}
	if (milestone?.phase !== 'provider' || !milestone.calls) return milestone;

	// Activity can advance while the same milestone is cached. Never advance the milestone clock with it.
	const sample = readPrivateSnapshot(join(folder, 'vm-activity.json'));
	if (!isRecord(sample) || Object.keys(sample).length !== 3 || sample.attempt !== digest || sample.call !== milestone.calls ||
		(sample.lastEventAt !== null && !numberIn(sample.lastEventAt, milestone.at, Date.now()))) {
		return { ...milestone, lastEventAt: undefined };
	}
	if (milestone.lastEventAt != null && (sample.lastEventAt === null || sample.lastEventAt <= milestone.lastEventAt)) return milestone;
	const progress = { ...milestone, lastEventAt: sample.lastEventAt };
	latest.set(digest, progress);
	return progress;
}

export function activeProgress(agent: AgentRow | undefined, attempt: RuntimeAttempt | undefined) {
	if (!agent?.run_directory || agent.transport !== 'headless' || !attempt || attempt.processState !== 'running' ||
		attempt.supersededAt || attempt.agentId !== agent.id || attempt.attemptKey !== agent.acpx_attempt_key) return;
	return readProgress(agent.run_directory, agent.name, attempt.attemptKey);
}

export function renderProgress(p: VmProgress | undefined, now = Date.now(), surface: 'summary' | 'detail' = 'summary'): string {
	if (!p) return 'no progress reported';
	const age = Math.max(0, Math.floor((now - p.at) / 1000));
	const snapshot = p.snapshot === 'indexed' ? `indexed, ${p.reads}/8 reads used, ${p.repeats} repeated` :
		p.snapshot === 'inline' ? 'inline; reads not offered' : 'unknown';
	const detail = surface === 'detail';
	const stream = p.phase !== 'provider' || (detail && !p.calls) ? (detail ? ' · stream n/a' : '') : p.lastEventAt === undefined ? ' · stream activity unknown' :
		p.lastEventAt === null ? ' · no stream event yet' : ` · last stream event ${Math.max(0, Math.floor((now - p.lastEventAt) / 1000))}s ago`;
	return `${projectAdaptive(p.adaptive, now)}${labels.get(p.phase)}${p.calls ? ` (call ${p.calls})` : ''}${stream} · ${detail ? 'milestone' : 'last progress'} ${age}s ago · snapshot: ${snapshot} · correction: ${p.correction ? 'used' : 'unused'}${p.reason ? ` · rejection: ${p.reason}` : ''}`;
}
