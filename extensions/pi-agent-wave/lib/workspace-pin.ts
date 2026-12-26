import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GraphStore } from '../store.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sha256 = /^[a-f0-9]{64}$/;

function pinPath(dbPath: string, runId: string, source: string, create: boolean): string {
	if (!/^run_[a-f0-9-]+$/.test(runId)) throw new Error('Invalid pin run');
	let dir = dirname(dbPath);
	for (const part of ['evidence', runId]) {
		dir = join(dir, part);
		if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
		const stat = lstatSync(dir);
		if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) throw new Error('Unsafe pin directory');
	}
	return join(dir, `workspace-pin-${digest(source)}`);
}

// Fixed-size record. The checksum detects corruption or a misplaced file; trust rests on private supervisor storage.
function record(source: string, head: string): string {
	return `${head}\n${digest(JSON.stringify([source, head]))}\n`;
}

function readHead(path: string, source: string): string | null {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		const size = record(source, '0'.repeat(64)).length;
		if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o400 || stat.size !== size) return null;
		const bytes = Buffer.alloc(size);
		if (readSync(fd, bytes) !== size) return null;
		const head = bytes.toString('utf8', 0, 64);
		return sha256.test(head) && bytes.equals(Buffer.from(record(source, head))) ? head : null;
	} finally { closeSync(fd); }
}

export function retainSupervisorHead(dbPath: string, runId: string, source: string, head: string): void {
	if (typeof head !== 'string' || !sha256.test(head)) throw new Error('Invalid supervisor head digest');
	const path = pinPath(dbPath, runId, source, true);
	const temporary = `${path}.${randomUUID()}`;
	const fd = openSync(temporary, 'wx', 0o400);
	try {
		try {
			writeFileSync(fd, record(source, head));
			fsyncSync(fd);
		} finally { closeSync(fd); }
		try { linkSync(temporary, path); }
		catch (error) {
			if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
			if (readHead(path, source) !== head) throw new Error('Workspace pin conflict');
		}
	} finally { unlinkSync(temporary); }
}

/** Internal evidence reader. GraphStore alone selects the eligible source. */
export function recoveryPin(store: GraphStore, runId: string, operationId: string, replacementAttemptKey: string) {
	const source = () => store.workspaceRecoverySource(runId, operationId, replacementAttemptKey);
	const sourceAttemptKey = source();
	if (!sourceAttemptKey) return null;
	let head: string | null;
	try { head = readHead(pinPath(store.dbPath, runId, sourceAttemptKey, false), sourceAttemptKey); }
	catch { return null; }
	return head && source() === sourceAttemptKey ? { sourceAttemptKey, head } : null;
}
