import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { approvedSources } from '../lib/collection-grant.ts';
import { authorizedQuery, denied } from '../lib/collection-profile.ts';

const [, , port, directory, digest, runId, node] = process.argv;
const key = process.env.WAVE_COLLECTION_KEY;
delete process.env.WAVE_COLLECTION_KEY;
if (!key || !/^[0-9a-f]{64}$/.test(key) || !['search', 'source_search'].includes(node)) denied();
const expected = Buffer.from(key);
const agent = Buffer.from(directory, 'base64url').toString();
const interactive = node === 'search';
const lookup = () => approvedSources(agent, digest, runId);

async function query(req: IncomingMessage) {
	const length = Number(req.headers['content-length'] ?? 0);
	if (req.headers['transfer-encoding'] || !Number.isInteger(length) || length < 0 || length > 4096) denied();
	if (!interactive) {
		if (length || req.method !== 'GET' || req.url !== '/snapshot') denied();
		return;
	}
	if (!length || req.method !== 'POST' || req.url !== '/exchange') denied();
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk);
	const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
	return value;
}

const server = createServer({ maxHeaderSize: 2048, requestTimeout: 4500 }, async (req, res) => {
	const supplied = Buffer.from(String(req.headers['x-wave-collection'] ?? ''));
	if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
		res.writeHead(403).end();
		return;
	}
	let gap = 'source_denied';
	try {
		const request = await query(req);
		const { graph, profiles } = lookup();
		if (graph !== (interactive ? 'research' : 'operations')) denied();
		if (interactive) authorizedQuery(profiles, request);
		gap = 'reader_unavailable';
	} catch { /* No diagnostic, URL or untrusted input is reflected. */ }
	res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
	res.end(JSON.stringify({ status: 'blocked', records: [], gaps: [gap], nextPage: null }));
});
server.setTimeout(4500, socket => socket.destroy());
server.listen(Number(port), '127.0.0.1');
