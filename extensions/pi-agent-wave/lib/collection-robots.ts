/** Conservative subset: only a single unrestricted wildcard group. Unknown rules deny. */
export function permitsPublicRead(text: string): boolean {
	if (/[^\t\r\n\x20-\x7e]/.test(text)) return false;
	const lines = text.split(/\r\n?|\n/).map(line => line.split('#', 1)[0].trim()).filter(Boolean);
	return lines.length >= 2 && /^user-agent:\s*\*$/i.test(lines[0]) &&
		lines.slice(1).every(line => /^(?:allow:\s*\/|disallow:)$/i.test(line));
}
