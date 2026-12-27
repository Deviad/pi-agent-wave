import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical, runtimeDigest as digest } from '../runtime-results.ts';

function privateEntry(path: string, directory: boolean) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return false;
	if (!(directory ? stat.isDirectory() : stat.isFile()) || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
		throw new Error('Unsafe approval storage');
	}
	return true;
}

type Key = 'request' | 'seal' | 'revoked' | `decision-${number}`;

// Immutable records: concurrent reviews cannot replace a decision or remove a revocation.
export function approvalStore(agentDir: string, id: string) {
	if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid preparation ID');
	const parent = join(agentDir, 'automatic-approvals');
	const folder = join(parent, id);
	function read(key: Key): unknown {
		const path = join(folder, key);
		if (!privateEntry(parent, true) || !privateEntry(folder, true) || !privateEntry(path, false)) return undefined;
		const record: unknown = JSON.parse(readFileSync(path, 'utf8'));
		if (!record || typeof record !== 'object' || !('value' in record) || !('digest' in record) ||
			record.digest !== digest({ id, key, value: record.value })) throw new Error('Invalid approval record');
		return record.value;
	}
	function save(key: Key, value: unknown) {
		for (const path of [parent, folder]) {
			mkdirSync(path, { mode: 0o700, recursive: true });
			if (!privateEntry(path, true)) throw new Error('Approval directory unavailable');
		}
		const temp = join(folder, randomUUID());
		writeFileSync(temp, canonical({ value, digest: digest({ id, key, value }) }), { flag: 'wx', mode: 0o600, flush: true });
		try {
			linkSync(temp, join(folder, key));
		} catch (error) {
			if (canonical(read(key)) !== canonical(value)) throw error;
		} finally {
			unlinkSync(temp);
		}
	}
	function active() {
		if (read('revoked') !== undefined) throw new Error('Preparation revoked');
	}
	return { read, save, active };
}
