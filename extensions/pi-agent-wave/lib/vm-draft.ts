import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { VmProgress } from './vm-progress.ts';
import { terminalText } from './worker-view.ts';

type Entry = Readonly<{ kind: string; text: string }>;
export type Draft = Readonly<{
	attempt: string; call: number; sequence: number; entries: readonly Entry[];
	truncated: boolean; rolled?: boolean; omitted?: boolean; visibleAt?: number | null;
}>;
const cache = new Map<string, Draft & { readonly sealed?: boolean }>();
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
			!('entries' in value) || !Array.isArray(value.entries) || value.entries.length > 256) return;
		const raw: unknown[] = value.entries;
		const entries: Entry[] = [];
		let total = 0;
		for (const item of raw) {
			if (!item || typeof item !== 'object' || !('kind' in item) || typeof item.kind !== 'string' || !KINDS.has(item.kind) ||
				!('text' in item) || typeof item.text !== 'string' || item.text.length > CAPS[item.kind] || /[\ud800-\udfff]/u.test(item.text)) return;
			total += item.text.length;
			if (total > TOTAL) return;
			entries.push({ kind: item.kind, text: terminalText(item.text).trimEnd() });
		}
		const time = 'visibleAt' in value ? value.visibleAt : undefined;
		const visibleAt = time === null || (typeof time === 'number' && Number.isSafeInteger(time) && time > 0 && time <= Date.now()) ? time : undefined;
		return { attempt: digest, call: calls, sequence: value.sequence, entries, visibleAt, truncated: value.truncated,
			rolled: 'rolled' in value && value.rolled === true, omitted: 'omitted' in value && value.omitted === true };
	} finally { closeSync(fd); }
}

/** Display only. Never include these lines in graph results or progress. */
export function readDraft(directory: string, name: string, key: string, progress: VmProgress | undefined): Draft | undefined {
	if (!progress?.calls || !isAbsolute(directory) || !/^[\w-]+$/.test(name) || !key) return;
	const digest = createHash('sha256').update(key).digest('hex');
	if (progress.phase === 'finished') { cache.delete(digest); return; }
	let draft = cache.get(digest);
	if (draft && draft.call > progress.calls) return;
	if (draft?.call !== progress.calls) {
		// Remember the call even before its first valid publication.
		if (!draft && cache.size >= 64) cache.delete(cache.keys().next().value ?? '');
		draft = { attempt: digest, call: progress.calls, sequence: 0, entries: [], truncated: false };
		cache.set(digest, draft);
	}
	if (draft.sealed) return draft;
	try {
		const next = snapshot(join(directory, 'acpx', name, 'vm-draft.json'), digest, progress.calls);
		if (next && next.sequence > draft.sequence) {
			cache.set(digest, next);
			draft = next;
		}
	} catch { /* Missing preview never affects authoritative output. */ }
	if (progress.phase === 'failed') cache.set(digest, { ...draft, sealed: true });
	return draft;
}

export function draftHeading(draft: Draft, incomplete: boolean, now = Date.now()): string {
	const time = draft.visibleAt;
	const age = time === null ? 'no live text yet' : time === undefined || time > now ? 'live text unknown' : `live text ${Math.floor((now - time) / 1000)}s ago`;
	return ['── Live transcript', 'untrusted', `call ${draft.call}`, incomplete && 'incomplete', age,
		draft.rolled && 'older output omitted', draft.omitted && 'some content omitted',
		draft.truncated && !draft.rolled && !draft.omitted && 'truncated'].filter(Boolean).join(' · ') + ' ──';
}

type Anchor = Readonly<{ line: number; offset: number }>;
type Row = Anchor & { text: string };
export type DraftView = Readonly<{ live: Draft; frozen?: Draft; anchor?: Anchor }>;

function bodyRows(draft: Draft, width: number): Row[] {
	const rows: Row[] = [];
	let line = 0;
	function append(source: string, prefix = '') {
		let offset = 0;
		for (const part of wrapTextWithAnsi(source, Math.max(1, width - prefix.length))) {
			// Wrapping can drop whitespace at a break. Anchor in the original logical line.
			const start = Math.max(offset, source.indexOf(part, offset));
			rows.push({ line, offset: start, text: prefix + part });
			offset = start + part.length;
		}
		line++;
	}
	if (!draft.entries.length) append('No activity yet');
	for (const entry of draft.entries) {
		append(LABELS[entry.kind]);
		if (entry.text) for (const source of entry.text.split('\n')) append(source, width > 3 ? '│ ' : '');
	}
	return rows;
}

export function updateDraftView(view: DraftView | undefined, live: Draft, incomplete = false): DraftView {
	if (incomplete || !view || view.live.attempt !== live.attempt || view.live.call !== live.call) return { live };
	return { ...view, live };
}

export function draftControls({ live, frozen }: DraftView): string {
	if (!frozen) return 'LIVE · ↑/↓ scroll · g oldest retained · G tail';
	const changed = live.entries.length !== frozen.entries.length || live.entries.some(({ kind, text }, i) =>
		kind !== frozen.entries[i].kind || text !== frozen.entries[i].text);
	return `PAUSED · G latest${changed ? ' · live buffer advancing' : ''}`;
}

export function draftViewport(view: DraftView, width: number, height: number) {
	const rows = bodyRows(view.frozen ?? view.live, width);
	const tail = Math.max(0, rows.length - height);
	const anchor = view.anchor;
	let top = tail;
	while (anchor && top > 0) {
		const row = rows[top];
		if (row.line < anchor.line || (row.line === anchor.line && row.offset <= anchor.offset)) break;
		top--;
	}
	const lines = rows.slice(top, top + height).map(row => row.text);
	function navigate(key: string): DraftView {
		if (key === 'G' || key === '\x1b[F' || key === '\x1b[4~' || key === '\x1bOF') return { live: view.live };
		if (!view.frozen && !view.live.entries.length) return view;
		let index = top;
		if (key === 'g') index = 0;
		else if (key === 'k' || key === '\x1b[A') index = Math.max(0, top - 1);
		else if (key === 'j' || key === '\x1b[B') index = Math.min(tail, top + 1);
		else return view;
		const { line, offset } = rows[index];
		return { live: view.live, frozen: view.frozen ?? view.live, anchor: { line, offset } };
	}
	return { lines, navigate };
}

export function draftLines(directory: string, name: string, key: string, progress: VmProgress | undefined, width: number): string[] {
	const draft = readDraft(directory, name, key, progress);
	return draft ? [draftHeading(draft, progress?.phase === 'failed'), ...bodyRows(draft, width).map(row => row.text)] : [];
}
