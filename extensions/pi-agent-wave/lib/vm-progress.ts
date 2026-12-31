import { createHash } from 'node:crypto';
import { implementationStepMs } from './adaptive/build-policy-resolver.ts';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { AgentRow } from '../store.ts';
import type { RuntimeAttempt } from './runtime-results.ts';
import type { WorkSnapshot } from './vm-work.ts';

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
		!(queued === null || typeof queued === 'string' && prompts.has(queued)) || !numberIn(callsLeft, 0, 12) || !numberIn(timeLeft, 0, implementationStepMs)) return;
	return { step, event, verified, verifiedAt, queued, callsLeft, timeLeft };
}

export function projectAdaptive(data: unknown, now: number, terminal = false, tokens?: number | null): string {
	const state = adaptiveState(data);
	if (!state) return '';
	const { step, event, verified, verifiedAt, queued, callsLeft, timeLeft } = state;
	const age = verifiedAt === null || verifiedAt > now ? 'age unknown' : `${Math.floor((now - verifiedAt) / 1000)}s ago`;
	const label = queued ? `${queued.replaceAll('_', ' ')} queued` : event.replaceAll('_', ' ');
	const action = terminal || event === 'recovery_blocked' ? 'inspect retained evidence' : 'await capture';
	return `${step} · verified ${verified} (${age}) · ${label} · ${Math.ceil(timeLeft / 1000)}s at sample · ${callsLeft} calls left · ${tokens == null ? 'tokens unknown' : `${tokens} tokens`} · ${action}${terminal ? '' : ' · '}`;
}

function parse(input: unknown, digest: string) {
	if (!isRecord(input)) return;
	const { attempt, sequence, at, phase, calls, snapshot, reads, repeats, correction, reason } = input;
	if (attempt !== digest || typeof phase !== 'string' || !labels.has(phase) ||
		!numberIn(sequence, 1, Number.MAX_SAFE_INTEGER) || !numberIn(at, 1, Number.MAX_SAFE_INTEGER) || !numberIn(calls, 0, Number.MAX_SAFE_INTEGER) ||
		!numberIn(reads, 0, 8) || !numberIn(repeats, 0, reads) || typeof correction !== 'boolean' ||
		(snapshot !== 'inline' && snapshot !== 'indexed' && snapshot !== 'unknown') || (snapshot !== 'indexed' && reads !== 0) ||
		(reason !== null && (typeof reason !== 'string' || !reasons.has(reason)))) return;
	const adaptive = adaptiveState(input.adaptive);
	const { callStartedAt } = input;
	if (callStartedAt !== undefined && (calls === 0 || !numberIn(callStartedAt, 1, at))) return;
	return { sequence, at, phase, calls, snapshot, reads, repeats, correction, reason,
		...(callStartedAt !== undefined ? { callStartedAt } : {}), ...(adaptive ? { adaptive } : {}) };
}

export type VmProgress = NonNullable<ReturnType<typeof parse>> & { readonly lastEventAt?: number | null };
type HighWater = { base: VmProgress; event?: number };
const latest = new Map<string, HighWater>();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const boundaryName = 'vm-progress-boundary.json';
export const boundaryLimit = 2048;

/** A rejection fence, not an alternate source of live samples or stream activity. */
export interface ProgressBoundary {
	version: 1;
	owner: string;
	attempt: string;
	capturedAt: number;
	base: VmProgress;
	event: number | null;
}

function readBoundary(folder: string, attempt: string, owner: string, now: number): ProgressBoundary | 'invalid' | undefined {
	const file = readPrivateJson(join(folder, boundaryName), boundaryLimit);
	if (file.kind === 'absent') return;
	if (file.kind !== 'ok' || !isRecord(file.value)) return 'invalid';
	const { version, capturedAt, event, base: data } = file.value;
	if (version !== 1 || file.value.attempt !== attempt || file.value.owner !== owner || Object.keys(file.value).length !== 6 ||
		!numberIn(capturedAt, 1, now) || !isRecord(data)) return 'invalid';
	const base = parse({ ...data, attempt }, attempt);
	if (!base || base.at > capturedAt || JSON.stringify(base) !== JSON.stringify(data) ||
		(event !== null && (!base.calls || !numberIn(event, base.callStartedAt ?? 1, capturedAt)))) return 'invalid';
	return { version, capturedAt, owner, attempt, base, event };
}

export type PrivateJson = { kind: 'ok'; value: unknown } | { kind: 'absent' | 'invalid' | 'unavailable' };

export function readPrivateJson(path: string, limit: number): PrivateJson {
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || stat.mode & 0o077 ||
				(process.getuid && stat.uid !== process.getuid())) return { kind: 'invalid' };
			const bytes = Buffer.alloc(stat.size + 1);
			if (readSync(fd, bytes) !== stat.size) return { kind: 'invalid' };
			return { kind: 'ok', value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, stat.size))) };
		} finally { closeSync(fd); }
	} catch (error) {
		if (isRecord(error) && error.code === 'ENOENT') return { kind: 'absent' };
		if (error instanceof SyntaxError || error instanceof TypeError || (isRecord(error) && error.code === 'ELOOP')) return { kind: 'invalid' };
		return { kind: 'unavailable' };
	}
}

export type ProgressCapture = (
	| { kind: 'current'; sample: VmProgress }
	| { kind: 'terminal'; sample?: VmProgress; lastKnown?: VmProgress }
	| { kind: 'invalid' | 'stale' | 'not_yet_reported' | 'unavailable'; lastKnown?: VmProgress }
) & { boundary?: ProgressBoundary | 'invalid' };

/** A successful read, not a cache hit, establishes currency. Milestones are not heartbeats. */
export function captureProgress(directory: string, name: string, key: string, now: number, waiting = false, session?: string | null): ProgressCapture {
	if (!isAbsolute(directory) || !/^[\w-]+$/.test(name) || !key) return { kind: 'invalid' };
	const digest = hash(key);
	const folder = join(directory, 'acpx', name);
	const owner = session === undefined ? undefined : hash(JSON.stringify(session));
	const prior = owner ? readBoundary(folder, digest, owner, now) : undefined;
	if (prior === 'invalid') return { kind: 'invalid', boundary: 'invalid' };
	const cached = latest.get(digest);
	const file = readPrivateJson(join(folder, 'vm-progress.json'), 1024);
	const terminal = [prior, cached].find(mark => mark && (mark.base.phase === 'finished' || mark.base.phase === 'failed'));
	if (terminal) {
		// Freeze classification even after a failed refresh. Only the matching file can supply display data.
		const base = terminal.base;
		const current = file.kind === 'ok' && base.at <= now && JSON.stringify(parse(file.value, digest)) === JSON.stringify(base);
		const result: ProgressCapture = current ? { kind: 'terminal', sample: base } : { kind: 'terminal', lastKnown: base };
		if (owner && terminal !== prior && base.at <= now && (terminal.event ?? 0) <= now) {
			result.boundary = { version: 1, owner, attempt: digest, capturedAt: now, base, event: terminal.event ?? null };
		}
		return result;
	}
	const lastKnown = prior && prior.base.sequence >= (cached?.base.sequence ?? 0) ? prior.base : cached?.base;
	if (file.kind === 'absent') return { kind: waiting && !lastKnown ? 'not_yet_reported' : 'unavailable', lastKnown };
	if (file.kind !== 'ok') return { kind: file.kind, lastKnown };
	const base = parse(file.value, digest);
	if (!base) return { kind: 'invalid', lastKnown };
	if (base.at > now || (lastKnown && (base.sequence < lastKnown.sequence || base.at < lastKnown.at || base.calls < lastKnown.calls))) {
		return { kind: 'stale', lastKnown };
	}
	let event: number | undefined;
	for (const mark of [prior, cached]) {
		if (!mark) continue;
		if (mark.base.sequence === base.sequence && JSON.stringify(mark.base) !== JSON.stringify(base)) return { kind: 'invalid', lastKnown };
		if (mark.base.calls !== base.calls) continue;
		if (mark.base.callStartedAt !== undefined && mark.base.callStartedAt !== base.callStartedAt) return { kind: 'invalid', lastKnown };
		if (mark.event != null) event = Math.max(event ?? 0, mark.event);
	}
	if (!cached && latest.size >= 256) latest.delete(latest.keys().next().value ?? '');
	const highWater = { base, event };
	latest.set(digest, highWater);
	const result = (sample: VmProgress): ProgressCapture => {
		const kind = base.phase === 'finished' || base.phase === 'failed' ? 'terminal' : 'current';
		const event = highWater.event ?? null;
		if (!owner || (prior && prior.base.sequence === base.sequence && prior.event === event)) return { kind, sample };
		return { kind, sample, boundary: { version: 1, owner, attempt: digest, capturedAt: now, base, event } };
	};
	if (base.phase !== 'provider' || !base.calls) return result(base);
	const activity = readPrivateJson(join(folder, 'vm-activity.json'), 1024);
	const data = activity.kind === 'ok' ? activity.value : null;
	if (!isRecord(data) || Object.keys(data).length !== 3 || data.attempt !== digest || data.call !== base.calls ||
		(data.lastEventAt !== null && !numberIn(data.lastEventAt, base.callStartedAt ?? base.at, now)) ||
		(highWater.event !== undefined && (data.lastEventAt === null || data.lastEventAt < highWater.event))) {
		return result(base);
	}
	highWater.event = data.lastEventAt ?? undefined;
	return result({ ...base, lastEventAt: data.lastEventAt });
}

/** Observation-only adaptive sample for settled failure notices and terminal worker views.
 * Retained evidence wins; the attempt's own acpx directory is only a pre-cleanup fallback. */
export function readRetainedProgressSample(dbPath: string, identity: { runId: string; attemptKey: string }, now = Date.now(),
	live?: { directory: string | null; name: string }): Pick<VmProgress, 'adaptive'> | undefined {
	if (!identity.attemptKey || !/^[\w-]{1,256}$/.test(identity.runId)) return;
	const digest = hash(identity.attemptKey);
	const paths = [join(dirname(dbPath), 'evidence', identity.runId, `adaptive-${digest}`, 'vm-progress.json')];
	if (live?.directory && isAbsolute(live.directory) && /^[\w-]+$/.test(live.name)) paths.push(join(live.directory, 'acpx', live.name, 'vm-progress.json'));
	for (const path of paths) {
		const file = readPrivateJson(path, 1024);
		if (file.kind !== 'ok' || !isRecord(file.value) || file.value.attempt !== digest) continue;
		if (file.value.at !== undefined && !numberIn(file.value.at, 1, now)) continue;
		const adaptive = adaptiveState(file.value.adaptive);
		if (adaptive) return { adaptive };
	}
	return;
}

/** Compatibility for value-only consumers. Never classify this historical fallback. */
export function readProgress(directory: string, name: string, key: string): VmProgress | undefined {
	const capture = captureProgress(directory, name, key, Date.now());
	if (capture.kind === 'current') return capture.sample;
	if (capture.kind === 'terminal') return capture.sample ?? capture.lastKnown;
	return capture.lastKnown;
}

export function activeProgress(agent: AgentRow | undefined, attempt: RuntimeAttempt | undefined) {
	if (!agent?.run_directory || agent.transport !== 'headless' || !attempt || attempt.processState !== 'running' ||
		attempt.supersededAt || attempt.agentId !== agent.id || attempt.attemptKey !== agent.acpx_attempt_key) return;
	return readProgress(agent.run_directory, agent.name, attempt.attemptKey);
}

export function renderProgress(p: VmProgress | undefined, now = Date.now(), surface: 'summary' | 'detail' = 'summary',
	work?: Pick<WorkSnapshot, 'inspection'> & Partial<Pick<WorkSnapshot, 'adaptive' | 'remaining'>>): string {
	if (!p) return 'no progress reported';
	const age = Math.max(0, Math.floor((now - p.at) / 1000));
	const snapshot = p.snapshot === 'indexed' ? `indexed, ${p.reads}${work?.inspection === 'legacy' ? '/8' : ''} reads used, ${p.repeats} repeated` :
		p.snapshot === 'inline' ? 'inline; reads not offered' : 'unknown';
	const adaptive = work?.adaptive ?? p.adaptive;
	const bridge = work?.adaptive && 'ordinal' in work.adaptive ? work.adaptive : undefined;
	const tokens = bridge?.tokens ?? work?.remaining?.outputTokens;
	const policy = bridge ? `thresholds ${bridge.thresholds.join('/')}% · crossed ${bridge.crossed.map(event => event.replaceAll('_', ' ')).join(' → ') || 'none'} · queued ${bridge.queued?.replaceAll('_', ' ') ?? 'none'} · delivered ${bridge.delivered?.replaceAll('_', ' ') ?? 'none'} · stop ${bridge.stop ?? 'none'} · ` : '';
	const detail = surface === 'detail';
	const stream = p.phase !== 'provider' || (detail && !p.calls) ? (detail ? ' · stream n/a' : '') : p.lastEventAt === undefined ? ' · stream activity unknown' :
		p.lastEventAt === null ? ' · no stream event yet' : ` · last stream event ${Math.max(0, Math.floor((now - p.lastEventAt) / 1000))}s ago`;
	return `${projectAdaptive(adaptive, now, false, tokens)}${policy}${labels.get(p.phase)}${p.calls ? ` (call ${p.calls})` : ''}${stream} · ${detail ? 'milestone' : 'last progress'} ${age}s ago · snapshot: ${snapshot} · correction: ${p.correction ? 'used' : 'unused'}${p.reason ? ` · rejection: ${p.reason}` : ''}`;
}
