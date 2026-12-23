import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { denied, fieldsOf, sourceKeys, sourceProfile } from './collection-profile.ts';

const digestPattern = /^[0-9a-f]{64}$/;
export type SourceGrant = { digest: string; keys: string[] };

export function frozenGrant(value: unknown, graph: unknown): SourceGrant {
	const { digest, keys } = fieldsOf(value, ['digest', 'keys']);
	if ((graph !== 'operations' && graph !== 'research') || typeof digest !== 'string' || !digestPattern.test(digest)) denied();
	return { digest, keys: sourceKeys(keys) };
}

function directory(path: string) {
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || realpathSync.native(path) !== path) denied();
	return path;
}

function privateBytes(path: string) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o177 || stat.nlink !== 1 ||
			stat.size > 65536 || realpathSync.native(path) !== path) denied();
		const bytes = Buffer.alloc(stat.size + 1);
		let count = 0;
		while (count < bytes.length) {
			const n = readSync(fd, bytes, count, bytes.length - count, null);
			if (!n) break;
			count += n;
		}
		if (count !== stat.size) denied();
		return bytes.subarray(0, count);
	} finally { closeSync(fd); }
}

/** No host paths, JSON parsing details or profile data in preparation errors. */
function approval(agentDir: string, digest: string, runId: string, claim?: { story: string; graph: string; task: string }) {
	try {
		if (typeof digest !== 'string' || !digestPattern.test(digest) || !/^run_[0-9a-f-]{36}$/.test(runId) || !lstatSync(agentDir).isDirectory()) denied();
		const root = directory(join(realpathSync.native(agentDir), 'wave-sources'));
		const bytes = privateBytes(join(root, `${digest}.json`));
		if (createHash('sha256').update(bytes).digest('hex') !== digest) denied();
		const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
		const doc = fieldsOf(value, ['version', 'story', 'graph', 'task', 'profiles', 'expiresUtc']);
		if (doc.version !== 1 || typeof doc.expiresUtc !== 'string' || !Array.isArray(doc.profiles) ||
			(claim && (doc.story !== claim.story || doc.graph !== claim.graph || doc.task !== claim.task))) denied();
		const deadline = Date.parse(doc.expiresUtc);
		if (new Date(deadline).toISOString() !== doc.expiresUtc || deadline <= Date.now()) denied();
		const profiles = doc.profiles.map(sourceProfile);
		const grant = frozenGrant({ digest, keys: profiles.map(p => p.key) }, doc.graph);
		const receipt = join(root, `${digest}.claim`);
		const identity = join(receipt, 'run');
		if (claim) {
			// An interrupted claim consumes the approval. Never guess that it is safe to reuse.
			mkdirSync(receipt, { mode: 0o700 });
			writeFileSync(identity, runId, { flag: 'wx', mode: 0o600, flush: true });
		}
		directory(receipt);
		if (privateBytes(identity).toString() !== runId) denied();
		return { grant, profiles, receipt, deadline, graph: doc.graph };
	} catch { return denied(); }
}

export function claimSources(agentDir: string, digest: string, runId: string, run: { story: string; graph: string; task: string }) {
	return approval(agentDir, digest, runId, run).grant;
}

export function approvedSources(agentDir: string, digest: string, runId: string) {
	return approval(agentDir, digest, runId);
}
