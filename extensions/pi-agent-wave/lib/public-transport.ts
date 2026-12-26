import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import http from 'node:http';
import { isIP } from 'node:net';
import tls from 'node:tls';
import { publicAddress } from './public-address.ts';

function blocked(code: 'invalid_host' | 'invalid_request' | 'blocked_address' | 'peer_mismatch' | 'unsupported_encoding' | 'byte_limit' | 'invalid_response') {
	return Object.assign(new Error(code), { code });
}

function validateHost(host: string) {
	if (host.length > 253 || isIP(host) || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa|\d+)$/.test(host)
		|| !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw blocked('invalid_host');
}

function absentFamily(error: unknown): string[] {
	if (error instanceof Error && 'code' in error && error.code === 'ENODATA') return [];
	throw error;
}

export async function resolvePublic(host: string, signal: AbortSignal): Promise<readonly string[]> {
	signal.throwIfAborted();
	validateHost(host);
	const resolver = new Resolver();
	const cancel = () => resolver.cancel();
	signal.addEventListener('abort', cancel, { once: true });
	try {
		const [v4, v6] = await Promise.all([resolver.resolve4(host).catch(absentFamily), resolver.resolve6(host).catch(absentFamily)]);
		signal.throwIfAborted();
		const addresses = [...v4, ...v6];
		if (!addresses.length || !addresses.every(publicAddress)) throw blocked('blocked_address');
		return addresses;
	} catch (error) {
		signal.throwIfAborted();
		cancel();
		throw error;
	} finally {
		signal.removeEventListener('abort', cancel);
	}
}

interface PinnedRequest {
	url: URL;
	address: string;
	signal: AbortSignal;
	maxBytes: number;
	beforeSend: () => void;
}
interface PublicResponse {
	status: number;
	body: Uint8Array;
	contentType: string;
	location?: string;
}

async function readResponse(response: http.IncomingMessage, maxBytes: number): Promise<PublicResponse> {
	const { rawHeaders, statusCode } = response;
	if (!statusCode) throw blocked('invalid_response');
	// Node drops or joins duplicate fields in response.headers.
	const singletons = new Set(['location', 'content-type', 'content-encoding', 'transfer-encoding', 'content-length']);
	const seen = new Set<string>();
	for (let i = 0; i < rawHeaders.length; i += 2) {
		const name = rawHeaders[i].toLowerCase();
		if (!singletons.has(name)) continue;
		if (seen.has(name)) throw blocked('invalid_response');
		seen.add(name);
	}
	const { headers } = response;
	if ((headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity'
		|| (headers['transfer-encoding'] ?? 'chunked').toLowerCase() !== 'chunked') throw blocked('unsupported_encoding');
	if (Number(headers['content-length']) > maxBytes) throw blocked('byte_limit');
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of response) {
		size += chunk.length;
		if (size > maxBytes) throw blocked('byte_limit');
		chunks.push(chunk);
	}
	if (!response.complete) throw blocked('invalid_response');
	return { status: statusCode, body: Buffer.concat(chunks, size), contentType: headers['content-type'] ?? '',
		...(headers.location === undefined ? {} : { location: headers.location }) };
}

export async function pinnedGet({ url, address, signal, maxBytes, beforeSend }: PinnedRequest): Promise<PublicResponse> {
	signal.throwIfAborted();
	const { hostname, protocol, username, password, port, pathname, search } = url;
	validateHost(hostname);
	if (protocol !== 'https:' || username || password || port || !Number.isSafeInteger(maxBytes) || maxBytes < 0)
		throw blocked('invalid_request');
	if (!publicAddress(address)) throw blocked('blocked_address');
	const socket = tls.connect({ host: address, port: 443, servername: hostname, rejectUnauthorized: true });
	try {
		await once(socket, 'secureConnect', { signal });
		signal.throwIfAborted();
		if (!socket.authorized || socket.remoteAddress !== address) throw blocked('peer_mismatch');
		beforeSend();
		signal.throwIfAborted();
		// Hand HTTP only the verified socket. No pool, proxy, second lookup or redirect handling.
		const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
			const request = http.request({ method: 'GET', path: pathname + search, signal, createConnection: () => socket,
				headers: { Host: hostname, 'Accept-Encoding': 'identity', Connection: 'close' } }, resolve);
			// Keep the parser's byte limit but never silently truncate raw header pairs.
			request.maxHeadersCount = 0;
			request.once('error', reject);
			request.once('upgrade', () => reject(blocked('invalid_response')));
			request.end();
		});
		const result = await readResponse(response, maxBytes);
		signal.throwIfAborted();
		return result;
	} catch (error) {
		signal.throwIfAborted();
		throw error;
	} finally {
		socket.destroy();
	}
}
