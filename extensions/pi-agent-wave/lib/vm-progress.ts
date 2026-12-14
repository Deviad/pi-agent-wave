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

function parse(input: unknown, digest: string) {
	if (!isRecord(input)) return;
	const { attempt, sequence, at, phase, calls, snapshot, reads, repeats, correction, reason } = input;
	if (attempt !== digest || typeof phase !== 'string' || !labels.has(phase) ||
		!numberIn(sequence, 1, 96) || !numberIn(at, 1, Number.MAX_SAFE_INTEGER) || !numberIn(calls, 0, 16) ||
		!numberIn(reads, 0, 8) || !numberIn(repeats, 0, reads) || typeof correction !== 'boolean' ||
		(snapshot !== 'inline' && snapshot !== 'indexed' && snapshot !== 'unknown') || (snapshot !== 'indexed' && reads !== 0) ||
		(reason !== null && (typeof reason !== 'string' || !reasons.has(reason)))) return;
	return { sequence, at, phase, calls, snapshot, reads, repeats, correction, reason };
}

export type VmProgress = NonNullable<ReturnType<typeof parse>>;
const latest = new Map<string, VmProgress>();

/** Each supervisor attempt has one private directory. No stream text is parsed as telemetry. */
export function readProgress(directory: string, name: string, key: string): VmProgress | undefined {
	if (!isAbsolute(directory) || !/^[\w-]+$/.test(name) || !key) return;
	const digest = createHash('sha256').update(key).digest('hex');
	const previous = latest.get(digest);
	try {
		const fd = openSync(join(directory, 'acpx', name, 'vm-progress.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size > 1024 || stat.mode & 0o077) return previous;
			const bytes = Buffer.alloc(stat.size);
			if (readSync(fd, bytes) !== bytes.length) return previous;
			const next = parse(JSON.parse(bytes.toString()), digest);
			if (!next || (previous && (previous.sequence >= next.sequence || ['finished', 'failed'].includes(previous.phase)))) return previous;
			if (latest.size >= 256) latest.delete(latest.keys().next().value ?? '');
			latest.set(digest, next);
			return next;
		} finally { closeSync(fd); }
	} catch { return previous; }
}

export function activeProgress(agent: AgentRow | undefined, attempt: RuntimeAttempt | undefined) {
	if (!agent?.run_directory || agent.transport !== 'headless' || !attempt || attempt.processState !== 'running' ||
		attempt.supersededAt || attempt.agentId !== agent.id || attempt.attemptKey !== agent.acpx_attempt_key) return;
	return readProgress(agent.run_directory, agent.name, attempt.attemptKey);
}

export function renderProgress(p: VmProgress | undefined, now = Date.now()): string {
	if (!p) return 'no progress reported';
	const age = Math.max(0, Math.floor((now - p.at) / 1000));
	const snapshot = p.snapshot === 'indexed' ? `indexed, ${p.reads}/8 reads used, ${p.repeats} repeated` :
		p.snapshot === 'inline' ? 'inline; reads not offered' : 'unknown';
	return `${labels.get(p.phase)}${p.calls ? ` (call ${p.calls})` : ''} · last progress ${age}s ago · snapshot: ${snapshot} · correction: ${p.correction ? 'used' : 'unused'}${p.reason ? ` · rejection: ${p.reason}` : ''}`;
}
