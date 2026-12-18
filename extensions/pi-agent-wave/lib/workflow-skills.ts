import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeName } from '../types.ts';
import { graphDefinition } from '../graph-core.ts';

const graphs = ['build', 'research', 'operations'] as const;
const nodes = new Set(graphs.flatMap(graph => graphDefinition(graph).nodes.map(node => node.name)));
const identifier = /^[a-z][a-z0-9-]{0,47}$/;
const limit = 32 * 1024;
const config = 'wave-workflow-skills.json';

function invalid(key: string): never {
	throw new Error(`[skill_integrity] Invalid or unapproved autonomousWorkflow skill: ${key}`);
}

function fields(value: unknown, allowed: string[], key: string): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) invalid(key);
	return Object.fromEntries(Object.entries(value));
}

function unique(value: unknown, seen: Set<string>, key: string): string {
	if (typeof value !== 'string' || !identifier.test(value) || seen.has(value)) invalid(key);
	seen.add(value);
	return value;
}

/** Never read through a link or trust a path check in place of checking the opened descriptor. */
function readText(root: string, parts: string[], key: string, maximum: number): string {
	try {
		let path = root;
		for (const part of parts.slice(0, -1)) {
			path = join(path, part);
			if (!lstatSync(path).isDirectory()) invalid(key);
		}
		path = join(path, parts.at(-1)!);
		const before = lstatSync(path);
		if (!before.isFile()) invalid(key);
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || realpathSync.native(path) !== path ||
				stat.size > maximum || stat.mode & 0o111 || (key === config && (stat.uid !== process.getuid?.() || stat.mode & 0o077))) invalid(key);
			const bytes = Buffer.alloc(stat.size + 1);
			let count = 0;
			while (count < bytes.length) {
				const size = readSync(fd, bytes, count, bytes.length - count, null);
				if (!size) break;
				count += size;
			}
			if (count !== stat.size) invalid(key);
			return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
		} finally { closeSync(fd); }
	} catch { return invalid(key); }
}

function source(root: string, name: string, key: string, file: unknown): string {
	const label = `${name}/${key}`;
	if (typeof file !== 'string' || file.includes('\\') || file.includes('\0') ||
		(key === 'main' ? file !== 'SKILL.md' : !/^references\/.+\.(md|txt)$/.test(file))) invalid(label);
	const parts = file.split('/');
	if (parts.some(part => !part || part === '.' || part === '..')) invalid(label);
	return readText(root, ['skills', name, ...parts], label, limit);
}

function allowedNodes(value: unknown, name: string): NodeName[] | null {
	if (value === null) return null;
	if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length ||
		!value.every((n): n is NodeName => nodes.has(n) && n !== 'terminal')) invalid(name);
	return [...value].sort();
}

/** With no source root, validate only retained bytes, never the current operator files. */
export function validateSkills(value: unknown, root?: string) {
	if (!Array.isArray(value) || value.length > 12) invalid(config);
	const names = new Set<string>();
	let total = 0;
	return value.map(item => {
		const skill = fields(item, ['name', 'description', 'nodes', 'documents'], config);
		const name = unique(skill.name, names, config);
		const description = skill.description;
		if (typeof description !== 'string' || !description.trim() || description.includes('\0') ||
			Buffer.from(description).toString() !== description || [...description].length > 240) invalid(name);
		if (root && skill.nodes === null) invalid(name);
		const selected = allowedNodes(root && !('nodes' in skill) ? null : skill.nodes, name);
		if (!Array.isArray(skill.documents) || skill.documents.length > 8) invalid(name);
		const keys = new Set<string>();
		const documents = skill.documents.map(item => {
			const doc = fields(item, root ? ['key', 'file', 'sha256'] : ['key', 'bytes', 'sha256', 'text'], name);
			const key = unique(doc.key, keys, name);
			const text = root ? source(root, name, key, doc.file) : doc.text;
			if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Buffer.from(text).toString() !== text) invalid(`${name}/${key}`);
			const bytes = Buffer.byteLength(text);
			total += bytes;
			const sha256 = createHash('sha256').update(text).digest('hex');
			if (bytes > limit || total > 256 * 1024 || (!root && bytes !== doc.bytes) || sha256 !== doc.sha256) invalid(`${name}/${key}`);
			return { key, bytes, sha256, text };
		}).sort((a, b) => a.key < b.key ? -1 : 1);
		if (!keys.has('main')) invalid(`${name}/main`);
		return { name, description, nodes: selected, documents };
	}).sort((a, b) => a.name < b.name ? -1 : 1);
}

export function freezeSkills(agentDir: string) {
	if (!lstatSync(join(agentDir, config), { throwIfNoEntry: false })) return [];
	if (!lstatSync(agentDir).isDirectory()) invalid(config);
	const root = realpathSync.native(agentDir);
	let value: unknown;
	try { value = JSON.parse(readText(root, [config], config, 1024 * 1024)); }
	catch { return invalid(config); }
	const catalog = fields(value, ['version', 'skills'], config);
	if (catalog.version !== 1) invalid(config);
	return validateSkills(catalog.skills, root);
}
