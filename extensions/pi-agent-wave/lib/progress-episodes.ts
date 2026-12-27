import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readPrivateJson } from './vm-progress.ts';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isAlarmKind } from './progress-anomaly.ts';
import type { AdaptiveDisplay, AlarmKind, Diagnostic, Guidance } from './progress-anomaly.ts';

/** A legacy void sink cannot prove acceptance. Never infer a receipt from lack of an exception. */
export interface NotificationSink {
	deliver(notice: EpisodeNotice, eligible: () => boolean): 'accepted' | 'suppressed' | 'failed' | void;
}

export type NoticeKind = 'opened' | 'escalation' | 'recovery';

export interface EpisodeNotice {
	readonly kind: NoticeKind;
	readonly episode: string;
	readonly anomaly: AlarmKind;
	readonly onsetSequence: number;
	readonly guidance: Guidance;
	readonly adaptive: AdaptiveDisplay;
}

interface EpisodeRecord {
	readonly key: string;
	readonly anomaly: AlarmKind;
	readonly onsetSequence: number;
	readonly claimedAt: number;
	readonly deliveredAt: number | null;
	/** Zero is reserved for an inherited, non-replayable v1 episode. */
	readonly generation: number;
	readonly opening: AlarmKind;
}

interface LedgerFile {
	readonly version: 2;
	readonly owner: string;
	readonly attempt: string;
	readonly active: EpisodeRecord | null;
	readonly last: EpisodeRecord | null;
	readonly finished: boolean;
}

const stateName = 'vm-episodes.json';
const claimPrefix = 'vm-episode-claim-';
const hex64 = /^[0-9a-f]{64}$/;
const stateLimit = 4096;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const legacyKey = (attempt: string, kind: AlarmKind, sequence: number) => digest(`${attempt}:${kind}:${sequence}`);
const keyOf = (attempt: string, kind: AlarmKind, generation: number) => digest(`${attempt}:${kind}:g${generation}`);
const claimName = (key: string) => `${claimPrefix}${key}.json`;
const priorities = { telemetry_unavailable: 5, overdue_tool: 4, repeated_action: 3, provider_quiet: 2, active_without_work: 1 } satisfies Record<AlarmKind, number>;

function isRecord(input: unknown): input is Record<string, unknown> {
	return input !== null && typeof input === 'object' && !Array.isArray(input);
}

function exactKeys(input: Record<string, unknown>, keys: readonly string[]): boolean {
	return Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
}

const counter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const timestamp = (value: unknown): value is number => counter(value) && value > 0;

function parseEpisode(input: unknown, attempt: string, legacy: boolean): EpisodeRecord | null | undefined {
	if (input === null) return null;
	const keys = ['key', 'anomaly', 'onsetSequence', 'claimedAt', 'deliveredAt'];
	if (!isRecord(input) || !exactKeys(input, keys.concat(legacy ? ['escalated'] : ['generation', 'opening']))) return;
	const { key, anomaly, onsetSequence, claimedAt, deliveredAt } = input;
	if (typeof key !== 'string' || !isAlarmKind(anomaly) || !counter(onsetSequence) || !timestamp(claimedAt) ||
		!(deliveredAt === null || timestamp(deliveredAt))) return;
	// Old receipts could mean a muted UI. Carry the cause, never permission for a follow-up.
	const generation = legacy ? 0 : input.generation;
	if (!counter(generation) || (generation === 0 && !legacy && deliveredAt !== null)) return;
	const opening = legacy ? Object.keys(priorities).find(k => isAlarmKind(k) && legacyKey(attempt, k, onsetSequence) === key) : input.opening;
	if (!isAlarmKind(opening) || key !== (generation ? keyOf(attempt, opening, generation) : legacyKey(attempt, opening, onsetSequence)) || priorities[opening] > priorities[anomaly] ||
		(legacy && input.escalated !== (opening !== anomaly))) return;
	return { key, anomaly, onsetSequence, claimedAt, deliveredAt: legacy ? null : deliveredAt, generation, opening };
}

function readPrivate(path: string): unknown {
	const file = readPrivateJson(path, stateLimit);
	return file.kind === 'ok' ? file.value : undefined;
}

function writeExclusive(path: string, value: object): void {
	const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
	try {
		writeFileSync(fd, `${JSON.stringify(value)}\n`);
		fsyncSync(fd);
	} finally { closeSync(fd); }
}

function claimsFor(record: EpisodeRecord): string[] {
	const keys = [record.key];
	if (record.anomaly !== record.opening) keys.push(digest(`${record.key}:escalation:${record.anomaly}`));
	keys.push(digest(`${record.key}:recovery`));
	return keys;
}

/** Only the serialized owner advances state. A failed write/read never grants permission to send. */
export class EpisodeLedger {
	private readonly folder: string;
	private readonly ownerDigest: string;
	private readonly sink: NotificationSink;
	private readonly clock: () => number;

	constructor(options: { folder: string; owner: string; sink: NotificationSink; now: () => number }) {
		if (!options.folder || !options.owner) throw new Error('episode ledger requires a folder and owner');
		this.folder = options.folder;
		this.ownerDigest = digest(options.owner);
		this.sink = options.sink;
		this.clock = options.now;
	}

	static episodeKey(binding: string, anomaly: AlarmKind, generation: number): string {
		return keyOf(digest(binding), anomaly, generation);
	}

	claim(key: string, attempt?: string): boolean {
		if (!hex64.test(key)) return false;
		try {
			const claimedAt = this.clock();
			if (!timestamp(claimedAt)) return false;
			writeExclusive(join(this.folder, claimName(key)), attempt
				? { version: 2, owner: this.ownerDigest, attempt, key, claimedAt }
				: { version: 1, key, claimedAt });
			this.flush();
			return true;
		} catch { return false; }
	}

	advance(binding: string, diagnostic: Diagnostic, eligible: () => boolean = () => true): void {
		if (!binding) return;
		try {
			if (!eligible()) return;
			if (diagnostic.kind === 'terminal') return this.finish(binding);
			const state = this.load(digest(binding), diagnostic);
			if (!state || state.finished) return;
			const { active } = state;
			if (active && (diagnostic.recovered?.includes(active.anomaly) ?? diagnostic.kind === 'normal')) {
				const closed = this.close(state, false);
				if (active.deliveredAt !== null) this.send(closed, active, 'recovery', diagnostic, eligible);
				return;
			}
			const kind = diagnostic.kind;
			if (!isAlarmKind(kind) || !diagnostic.notify) return;
			if (active) {
				if (active.deliveredAt === null || active.opening !== active.anomaly || priorities[kind] <= priorities[active.anomaly]) return;
				const escalated = { ...active, anomaly: kind };
				const updated = { ...state, active: escalated };
				this.save(updated);
				this.send(updated, escalated, 'escalation', diagnostic, eligible);
				return;
			}
			const generation = (state.last?.generation ?? 0) + 1;
			const claimedAt = this.clock();
			const onsetSequence = diagnostic.onsetSequence ?? 0;
			if (!counter(generation) || !timestamp(claimedAt) || !counter(onsetSequence)) return;
			const key = keyOf(state.attempt, kind, generation);
			const record = { key, generation, anomaly: kind, opening: kind, onsetSequence, claimedAt, deliveredAt: null };
			// Reserve the generation first. Even a crash before exclusive creation cannot replay it.
			const reserved = { ...state, active: record };
			this.save(reserved);
			if (!this.send(reserved, record, 'opened', diagnostic, eligible)) return;
			const deliveredAt = this.clock();
			if (timestamp(deliveredAt) && eligible() && isDeepStrictEqual(this.load(state.attempt), reserved)) {
				this.save({ ...state, active: { ...record, deliveredAt } });
			}
		} catch { /* Missing, unsafe or ambiguous private evidence never blocks collection. */ }
	}

	private send(state: LedgerFile, record: EpisodeRecord, kind: NoticeKind, diagnostic: Diagnostic, eligible: () => boolean): boolean {
		const { key, anomaly, onsetSequence } = record;
		const event = kind === 'opened' ? key : digest(`${key}:${kind}${kind === 'escalation' ? `:${anomaly}` : ''}`);
		if (!this.claim(event, state.attempt) || !isDeepStrictEqual(this.load(state.attempt), state) ||
			!lstatSync(join(this.folder, claimName(event))).isFile() || !eligible()) return false;
		return this.sink.deliver({ kind, episode: key, anomaly, onsetSequence, guidance: diagnostic.guidance, adaptive: diagnostic.adaptive }, eligible) === 'accepted';
	}

	finish(binding: string): void {
		if (!binding) return;
		try {
			const state = this.load(digest(binding));
			if (state && !state.finished && (state.active || state.last)) this.close(state, true);
		} catch { /* Normal attempt cleanup owns inaccessible files. */ }
	}

	private close(state: LedgerFile, finished: boolean): LedgerFile {
		const closed = { ...state, active: null, last: state.active ?? state.last, finished };
		this.save(closed);
		if (!state.active || !state.last) return closed;
		for (const key of claimsFor(state.last)) {
			const path = join(this.folder, claimName(key));
			if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
		}
		return closed;
	}

	private load(attempt: string, diagnostic?: Diagnostic): LedgerFile | undefined {
		if (!lstatSync(this.folder).isDirectory()) return;
		const names = readdirSync(this.folder);
		if (names.some(name => name.startsWith(`${stateName}.`) && name.endsWith('.tmp'))) return;
		const owner = this.ownerDigest;
		const empty: LedgerFile = { version: 2, owner, attempt, active: null, last: null, finished: false };
		const claims = names.filter(name => name.startsWith(claimPrefix));
		const hasState = names.includes(stateName);
		if (!hasState && !claims.length) return empty;
		// A v1 crash could leave only the exclusive file. Require its exact binding/cause match.
		const file = hasState ? readPrivate(join(this.folder, stateName)) : {
			version: 1, owner, attempt, active: null, last: null, pendingClaim: null,
		};
		if (!isRecord(file) || file.owner !== owner || file.attempt !== attempt) return;
		const legacy = file.version === 1;
		if ((!legacy && file.version !== 2) || !exactKeys(file, ['version', 'owner', 'attempt', 'active', 'last', legacy ? 'pendingClaim' : 'finished'])) return;
		const finished = legacy ? false : file.finished;
		let active = parseEpisode(file.active, attempt, legacy);
		const last = parseEpisode(file.last, attempt, legacy);
		if (active === undefined || last === undefined || typeof finished !== 'boolean' || (finished && active)) return;
		if (!legacy && active && active.generation !== (last?.generation ?? 0) + 1 && active.generation !== 0) return;
		// V1 wrote the exclusive file before state, possibly beside the last closed episode.
		// Bind only an exact observed match; unknown claims must never become a fresh opening.
		const previous = last ? claimsFor(last).map(claimName) : [];
		const pending = legacy && (file.pendingClaim !== null || (!active && claims.some(name => !previous.includes(name))));
		if (pending) {
			if (active || !diagnostic || !isAlarmKind(diagnostic.kind)) return;
			const onsetSequence = diagnostic.onsetSequence ?? 0;
			const key = legacyKey(attempt, diagnostic.kind, onsetSequence);
			if ((file.pendingClaim !== null && file.pendingClaim !== key) || !claims.includes(claimName(key))) return;
			const claim = readPrivate(join(this.folder, claimName(key)));
			if (!isRecord(claim) || claim.version !== 1 || !timestamp(claim.claimedAt)) return;
			active = { key, opening: diagnostic.kind, anomaly: diagnostic.kind, onsetSequence, generation: 0, claimedAt: claim.claimedAt, deliveredAt: null };
		}
		const known = new Set<string>();
		for (const record of [active, last]) {
			if (!record) continue;
			if (record.deliveredAt !== null && !claims.includes(claimName(record.key))) return;
			for (const key of claimsFor(record)) known.add(key);
		}
		for (const name of claims) {
			const claim = readPrivate(join(this.folder, name));
			if (!isRecord(claim) || typeof claim.key !== 'string' || !known.has(claim.key) || claimName(claim.key) !== name || !timestamp(claim.claimedAt)) return;
			const key = claim.key;
			if (claim.version === 1) {
				if (!exactKeys(claim, ['version', 'key', 'claimedAt']) || ![active, last].some(r => r?.generation === 0 && claimsFor(r).includes(key))) return;
			} else if (claim.version !== 2 || !exactKeys(claim, ['version', 'owner', 'attempt', 'key', 'claimedAt']) || claim.owner !== owner || claim.attempt !== attempt) return;
		}
		const state = { ...empty, active, last, finished };
		if (pending) this.save(state);
		return state;
	}

	private flush(): void {
		const fd = openSync(this.folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		try { fsyncSync(fd); } finally { closeSync(fd); }
	}

	private save(file: LedgerFile): void {
		const temporary = join(this.folder, `${stateName}.${randomUUID()}.tmp`);
		writeExclusive(temporary, file);
		renameSync(temporary, join(this.folder, stateName));
		this.flush();
	}
}
