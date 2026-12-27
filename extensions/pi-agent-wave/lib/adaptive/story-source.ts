import { createHash } from 'node:crypto';

export type Source = { name: string; text: string };
type Span = { start: number; end: number; text: string };
export type Section = {
	document: string; digest: string; title: string; key?: string; start: number;
	dependencies: string[]; items: Span[]; prose: Span[];
};

export function clarify(reason: string, ...sources: string[]): never {
	throw new Error(`[needs_clarification] ${reason}: ${sources.slice(0, 3).map(s => JSON.stringify(s.slice(0, 180))).join('; ')}`);
}

export function normalize(value: string): string {
	return value.trim().toLowerCase().replace(/^us[- ]?(\d+)$/, (_, digits: string) => `us-${digits.padStart(3, '0')}`);
}

// A fence is a paragraph boundary. Never join text across an omitted example.
function* lines(text: string) {
	let offset = 0;
	let fence = '';
	for (const raw of text.split(/(?<=\n)/)) {
		const line = raw.replace(/\r?\n$/, '');
		const start = offset;
		offset += Buffer.byteLength(raw);
		const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[0];
		if (fence) {
			if (marker?.startsWith(fence) && marker === line.trim()) fence = '';
			continue;
		}
		if (marker) fence = marker;
		yield { line: fence ? '' : line, start };
	}
}

const storyHeading = /^us[- ]?(\d+)\b\s*[:–—-]?\s*(.*)$/i;
function acceptanceLabel(label: string): boolean {
	const field = label.replace(/:$/, '').trimEnd();
	const emphasized = field.match(/^(\*\*?|__?)(.+)\1$/);
	return /^(?:acceptance criteria|acceptance tests|requirements):?$/i.test(emphasized?.[2] ?? field);
}
const illustrative = /^(?:examples?|non[- ]?goals?|out of scope)(?:\s*:.*)?$/i;
const metadata = /^(?:(?:files|start|status|author|date|version):|description:$)/i;

function boilerplate(text: string): boolean {
	if (/\b(?:must|shall|required)\b/i.test(text)) return false;
	const plain = text.replaceAll('**', '');
	return metadata.test(plain) || /^(?:this (?:document|prd) (?:describes|covers)|<!--.*-->$)/i.test(text);
}

// Keep the literal heading body for byte offsets. Only unwrap emphasis around the entire label.
function headingSpan(line: string, start: number, body: string): Span {
	const offset = line.lastIndexOf(body);
	const wrapped = body.length > 4 && body.startsWith('**') && body.endsWith('**');
	const text = wrapped ? body.slice(2, -2) : body;
	const from = start + Buffer.byteLength(line.slice(0, offset)) + (wrapped ? 2 : 0);
	return { start: from, end: from + Buffer.byteLength(text), text };
}

export function sections({ name, text }: Source): Section[] {
	const digest = createHash('sha256').update(text).digest('hex');
	const bytes = Buffer.from(text);
	const result: Section[] = [];
	function begin(title: string, start: number, key?: string): Section {
		const section = { document: name, digest, title, start, key, dependencies: [], items: [], prose: [] };
		result.push(section);
		return section;
	}
	let current = begin(name, 0);
	let depth = 0;
	let acceptanceDepth: number | undefined;
	let afterField = false;
	let omittedDepth = 0;
	let previous: Span | undefined;
	let paragraph = false;
	for (const { line, start } of lines(text)) {
		const clean = line.trim().replaceAll('**', '');
		const heading = line.trim().match(/^(#{1,6})\s+(.+?)(?:\s+#+)?$/);
		const label = heading?.[2].replaceAll('**', '') ?? clean;
		// A Setext underline fixes the label's level. Otherwise a field belongs to its
		// enclosing story, including level zero for a document without a title.
		const underline = afterField && /^(?:=+|-+)$/.test(line.trim());
		afterField = false;
		if (underline) {
			acceptanceDepth = clean.startsWith('=') ? 1 : 2;
			continue;
		}
		if (heading && acceptanceDepth !== undefined && heading[1].length <= acceptanceDepth) acceptanceDepth = undefined;
		if (omittedDepth && (!heading || heading[1].length > omittedDepth)) continue;
		omittedDepth = 0;
		if (heading && illustrative.test(label)) {
			omittedDepth = heading[1].length;
			previous = undefined;
			continue;
		}
		const explicit = heading && label.match(storyHeading);
		if (!heading && acceptanceLabel(label)) {
			acceptanceDepth ??= depth;
			afterField = true;
			previous = undefined;
			continue;
		}
		if (!clean || /^(?:-{3,}|_{3,}|\*{3,})$/.test(line.trim())) {
			previous = undefined;
			continue;
		}
		if (heading) {
			previous = undefined;
			const level = heading[1].length;
			const nested = current.key ? level > depth : acceptanceDepth !== undefined;
			if (!explicit && acceptanceLabel(label) && (!current.key || nested)) {
				acceptanceDepth ??= level;
				continue;
			}
			if (!explicit && nested) {
				if (!/^description:?$/i.test(label)) current.items.push(headingSpan(line, start, heading[2]));
				continue;
			}
			acceptanceDepth = undefined;
			depth = level;
			current = begin(explicit?.[2] || label, start, explicit ? normalize(`us-${explicit[1]}`) : undefined);
			continue;
		}
		const deps = clean.match(/^(?:[-*+]\s+)?(?:depends on|dependencies|prerequisites|after):\s*(.*)$/i);
		if (deps) {
			if (!/^none\.?$/i.test(deps[1])) current.dependencies.push(...deps[1].split(/\s*(?:,|\band\b)\s*/i));
			previous = undefined;
			continue;
		}
		const bullet = line.match(/^\s*(?:[-*+]|\d+[.)])\s+/)?.[0] ?? '';
		const box = line.slice(bullet.length).match(/^\[[ xX]\](?:\s+|$)/)?.[0] ?? '';
		const body = line.slice(bullet.length + box.length).trim();
		const end = start + Buffer.byteLength(line.trimEnd());
		if (previous && !bullet && !box && (paragraph || /^\s/.test(line))) {
			previous.end = end;
			previous.text = bytes.toString('utf8', previous.start, end);
			continue;
		}
		const content = body || line.trim();
		previous = { start: end - Buffer.byteLength(content), end, text: content };
		paragraph = !box && !bullet;
		if (paragraph) {
			current.prose.push(previous);
			if (boilerplate(content)) previous = undefined;
		} else current.items.push(previous);
	}
	const numbered = result.some(s => s.key);
	for (const section of result) {
		if (section.items.length || (numbered && !section.key)) {
			section.prose = section.prose.filter(p => !boilerplate(p.text));
		}
	}
	return result.filter(s => s.key || s.items.length || s.prose.length);
}
