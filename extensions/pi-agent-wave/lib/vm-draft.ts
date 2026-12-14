import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { VmProgress } from './vm-progress.ts';
import { terminalText } from './worker-view.ts';

type Draft = { call: number; sequence: number; text: string; truncated: boolean; finalOnly: boolean };
const cache = new Map<string, Draft>();

function snapshot(file: string, digest: string, calls: number): Draft | undefined {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.mode & 0o077 || stat.size > 104000) return;
		const bytes = Buffer.alloc(stat.size);
		if (readSync(fd, bytes) !== bytes.length) return;
		const value: unknown = JSON.parse(bytes.toString());
		if (!value || typeof value !== 'object' || !('attempt' in value) || value.attempt !== digest ||
			!('call' in value) || value.call !== calls || !('sequence' in value) || typeof value.sequence !== 'number' ||
			!Number.isSafeInteger(value.sequence) || value.sequence < 1 || !('text' in value) || typeof value.text !== 'string' ||
			value.text.length > 16384 || !('truncated' in value) || typeof value.truncated !== 'boolean' ||
			!('finalOnly' in value) || typeof value.finalOnly !== 'boolean') return;
		return { call: calls, sequence: value.sequence, text: terminalText(value.text), truncated: value.truncated, finalOnly: value.finalOnly };
	} finally { closeSync(fd); }
}

/** Display only. Never include these lines in graph results or progress. */
export function draftLines(directory: string, name: string, key: string, progress: VmProgress | undefined, width: number): string[] {
	if (!progress?.calls || !isAbsolute(directory) || !/^[\w-]+$/.test(name) || !key) return [];
	const digest = createHash('sha256').update(key).digest('hex');
	if (progress.phase === 'finished') { cache.delete(digest); return []; }
	let draft = cache.get(digest);
	if (draft && draft.call > progress.calls) return [];
	if (draft?.call !== progress.calls) draft = undefined;
	try {
		const next = snapshot(join(directory, 'acpx', name, 'vm-draft.json'), digest, progress.calls);
		if (next && (!draft || next.sequence > draft.sequence)) {
			if (cache.size >= 64) cache.delete(cache.keys().next().value ?? '');
			cache.set(digest, next);
			draft = next;
		}
	} catch { /* Missing preview never affects authoritative output. */ }
	const heading = `── Live draft · untrusted · call ${progress.calls}${progress.phase === 'failed' ? ' · incomplete' : ''}${draft?.truncated ? ' · truncated' : ''} ──`;
	if (draft?.finalOnly) return [heading, 'Final-only · CLI proposal'];
	if (!draft?.text.trim()) return [heading, 'No public text yet'];
	return [heading, ...wrapTextWithAnsi(draft.text.trimEnd(), Math.max(8, width - 2)).map(line => `│ ${line}`)];
}
