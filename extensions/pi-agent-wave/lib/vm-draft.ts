import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { VmProgress } from './vm-progress.ts';
import { terminalText } from './worker-view.ts';

type Entry = { kind: string; text: string };
type Draft = { call: number; sequence: number; entries: Entry[]; truncated: boolean };
const cache = new Map<string, Draft>();
const KINDS = new Set(['request', 'reasoning', 'text', 'tool', 'proposal', 'check', 'check_return', 'service', 'service_return']);
const LABELS: Record<string, string> = {
	request: '→ request', reasoning: '· reasoning', text: '· text', tool: '→ tool call',
	proposal: '← proposal', check: '→ check', check_return: '← check output',
	service: '→ service', service_return: '← service response',
};
const CAPS: Record<string, number> = {
	request: 16384, proposal: 16384, tool: 16384, text: 8192, reasoning: 8192,
	check: 4096, check_return: 4096, service: 4096, service_return: 4096,
};
const TOTAL = 48000;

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
			!Number.isSafeInteger(value.sequence) || value.sequence < 1 || !('truncated' in value) || typeof value.truncated !== 'boolean' ||
			!('entries' in value) || !Array.isArray(value.entries)) return;
		const raw: unknown[] = value.entries;
		const entries: Entry[] = [];
		let total = 0;
		for (const item of raw) {
			if (!item || typeof item !== 'object' || !('kind' in item) || typeof item.kind !== 'string' || !KINDS.has(item.kind) ||
				!('text' in item) || typeof item.text !== 'string' || item.text.length > CAPS[item.kind]) return;
			total += item.text.length;
			if (total > TOTAL) return;
			entries.push({ kind: item.kind, text: terminalText(item.text) });
		}
		return { call: calls, sequence: value.sequence, entries, truncated: value.truncated };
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
	const heading = `── Live transcript · untrusted · call ${progress.calls}${progress.phase === 'failed' ? ' · incomplete' : ''}${draft?.truncated ? ' · truncated' : ''} ──`;
	if (!draft || !draft.entries.length) return [heading, 'No activity yet'];
	const lines = [heading];
	for (const entry of draft.entries) {
		lines.push(LABELS[entry.kind]);
		const text = entry.text.trimEnd();
		if (text) lines.push(...wrapTextWithAnsi(text, Math.max(8, width - 2)).map(line => `│ ${line}`));
	}
	return lines;
}
