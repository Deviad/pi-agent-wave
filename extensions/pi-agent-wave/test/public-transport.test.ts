import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import tls from 'node:tls';
import { publicAddress } from '../lib/public-address.ts';

test('short IPv6 hextets are not in the global unicast prefix', () => {
	for (const ip of ['2::1', '3::1', '200::1', '300::1']) assert.equal(publicAddress(ip), false, ip);
});
import { pinnedGet, resolvePublic } from '../lib/public-transport.ts';

const pin = '8.8.8.8';
const host = 'reader.example';
const url = new URL(`https://${host}/read?q=x#ignored`);

test('only canonical public unicast addresses', () => {
	for (const ip of [pin, '1.1.1.1', '172.32.0.1', '2001:4860:4860::8888', '2606:4700:4700::1111'])
		assert.ok(publicAddress(ip), ip);
	for (const ip of ['0.1.2.3', '10.0.0.1', '100.64.0.1', '100.127.255.255', '127.1.2.3', '168.63.129.16',
		'169.254.169.254', '172.31.0.1', '192.0.0.9', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.19.1.1',
		'198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', '010.0.0.1', '8.8.8.8 ', '0x08080808',
		'134744072', '::', '::1', '::ffff:808:808', '::ffff:8.8.8.8', '64:ff9b::808:808', '100::1', '2001::1',
		'2001:20::1', '2001:db8::1', '2002:808:808::1', '3fff::1', 'fc00::1', 'fe80::1', 'ff02::1',
		'2606:4700::8.8.8.8', '2606:4700::1%lo', '2606:4700:0::1', '[2606:4700::1]'])
		assert.equal(publicAddress(ip), false, ip);
});

test('DNS validates the whole answer and cancels outstanding work', async t => {
	const controller = new AbortController();
	const { signal } = controller;
	let v6: string[] = [];
	t.mock.method(Resolver.prototype, 'resolve4', async () => [pin]);
	t.mock.method(Resolver.prototype, 'resolve6', async () => v6);
	assert.deepEqual(await resolvePublic(host, signal), [pin]);
	v6 = ['::ffff:127.0.0.1'];
	await assert.rejects(resolvePublic(host, signal), /address/);
	t.mock.method(Resolver.prototype, 'resolve6', () => new Promise((_resolve, reject) => {
		t.mock.method(Resolver.prototype, 'cancel', () => reject(new Error('cancelled')));
	}));
	const pending = resolvePublic(host, signal);
	controller.abort();
	await assert.rejects(pending, { name: 'AbortError' });
	await assert.rejects(resolvePublic(host, signal), { name: 'AbortError' });
});

test('DNS distinguishes absent families from partial failures and rejects empty answers', async t => {
	const signal = new AbortController().signal;
	let code = 'ENODATA';
	t.mock.method(Resolver.prototype, 'resolve6', async () => { throw Object.assign(new Error(code), { code }); });
	let answers = [pin];
	const lookup = t.mock.method(Resolver.prototype, 'resolve4', async () => answers);
	await assert.rejects(resolvePublic('metadata.local', signal), /invalid_host/);
	assert.equal(lookup.mock.callCount(), 0);
	assert.deepEqual(await resolvePublic(host, signal), [pin]);
	answers = [];
	await assert.rejects(resolvePublic(host, signal), /blocked_address/);
	answers = [pin];
	code = 'ETIMEOUT';
	await assert.rejects(resolvePublic(host, signal), /ETIMEOUT/);
});

test('invalid destinations never dial', async t => {
	const dial = t.mock.method(tls, 'connect', () => { throw new Error('unexpected dial'); });
	for (const target of ['http://reader.example', 'https://user:pass@reader.example', 'https://reader.example:8443', 'https://8.8.8.8', 'https://localhost']) {
		await assert.rejects(pinnedGet({ url: new URL(target), address: pin, signal: new AbortController().signal, maxBytes: 4, beforeSend() {} }));
	}
	await assert.rejects(pinnedGet({ url, address: '127.0.0.1', signal: new AbortController().signal, maxBytes: 4, beforeSend() {} }));
	assert.equal(dial.mock.callCount(), 0);
});

test('pinned TLS with an offline loopback double', { timeout: 15000 }, async t => {
	const dir = mkdtempSync(join(tmpdir(), 'transport-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const key = join(dir, 'key.pem');
	const cert = execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${host}`,
		'-addext', `subjectAltName=DNS:${host}`, '-keyout', key], { stdio: ['ignore', 'pipe', 'ignore'] });
	let reply = 'HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\ntest';
	let wire = '';
	let holdOpen = false;
	let peer = pin;
	const server = tls.createServer({ key: readFileSync(key), cert }, socket => {
		socket.on('error', () => {});
		socket.on('data', chunk => {
			wire += chunk;
			if (holdOpen) socket.write(reply);
			else socket.end(reply);
		});
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => server.close());
	const local = server.address();
	assert.ok(local && typeof local !== 'string');
	const connect = tls.connect;
	const dial = t.mock.method(tls, 'connect', (options: tls.ConnectionOptions) => {
		assert.equal(options.host, pin);
		assert.equal(options.port, 443);
		assert.equal(options.rejectUnauthorized, true);
		const socket = connect({ ...options, host: '127.0.0.1', port: local.port, ca: cert });
		if (holdOpen) socket.once('data', () => setImmediate(() => controller.abort()));
		Object.defineProperty(socket, 'remoteAddress', { get: () => peer });
		return socket;
	});
	const controller = new AbortController();
	const request = { url, address: pin, signal: controller.signal, maxBytes: 4, beforeSend: t.mock.fn() };
	await assert.rejects(pinnedGet({ ...request, url: new URL('https://wrong.example') }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
	peer = '1.1.1.1';
	await assert.rejects(pinnedGet(request), /peer/);
	peer = pin;
	assert.equal(request.beforeSend.mock.callCount(), 0);
	await assert.rejects(pinnedGet({ ...request, beforeSend() { throw new Error('revoked'); } }), /revoked/);
	const result = await pinnedGet(request);
	assert.equal(dial.mock.callCount(), 4);
	assert.equal(request.beforeSend.mock.callCount(), 1);
	assert.deepEqual(result, { status: 302, location: '/next', contentType: 'text/plain', body: Buffer.from('test') });
	assert.match(wire, /^GET \/read\?q=x HTTP\/1\.1\r\n/);
	assert.match(wire, /\r\nHost: reader\.example\r\n/i);
	assert.match(wire, /Accept-Encoding: identity/i);
	assert.doesNotMatch(wire, /cookie|authorization|ignored/i);
	assert.equal(wire.split('GET ').length, 2);
	for (const headers of [
		'Location: /first\r\nlOcAtIoN: /second',
		'Content-Type: text/plain\r\ncontent-type: text/html',
		'Content-Encoding: identity\r\ncontent-encoding: identity',
		`Location: /first\r\n${'X: a\r\n'.repeat(2000)}Location: /last`,
	]) {
		reply = `HTTP/1.1 302 Found\r\n${headers}\r\n\r\n`;
		await assert.rejects(pinnedGet(request), { code: 'invalid_response' }, headers.split('\r\n')[0]);
	}
	// The HTTP parser can reject ambiguous framing before delivering a response.
	for (const headers of ['Content-Length: 0\r\ncontent-length: 0', 'Transfer-Encoding: chunked\r\ntransfer-encoding: chunked']) {
		reply = `HTTP/1.1 200 OK\r\n${headers}\r\n\r\n0\r\n\r\n`;
		await assert.rejects(pinnedGet(request), { code: /^(invalid_response|HPE_.*)$/ });
	}
	reply = 'HTTP/1.1 204 No Content\r\n\r\n';
	assert.deepEqual(await pinnedGet(request), { status: 204, contentType: '', body: Buffer.alloc(0) });
	reply = 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';
	await assert.rejects(pinnedGet(request), /invalid_response/);
	for (const headers of ['Content-Encoding: gzip', 'Transfer-Encoding: gzip, chunked', 'Content-Length: 5', 'Transfer-Encoding: chunked']) {
		reply = `HTTP/1.1 200 OK\r\n${headers}\r\n\r\n5\r\n12345\r\n0\r\n\r\n`;
		await assert.rejects(pinnedGet(request), /encoding|limit/);
	}
	reply = 'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nx';
	await assert.rejects(pinnedGet(request), /aborted|reset/i);
	const revoked = new AbortController();
	await assert.rejects(pinnedGet({ ...request, signal: revoked.signal, beforeSend() { revoked.abort(); } }), { name: 'AbortError' });
	holdOpen = true;
	await assert.rejects(pinnedGet(request), { name: 'AbortError' });
});
