import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { browserSession, type OfflineRenderer } from '../lib/browser-session.ts';
import { sourceProfile } from '../lib/collection-profile.ts';
import { publicEvidence } from '../lib/public-evidence.ts';
import { PublicGateway } from '../lib/public-gateway.ts';

const scope = { runId: 'run', profileDigest: 'a'.repeat(64) };
const target = { source: 'docs', page: 1 };
const fragment = '<section data-collection><article><span data-field="id">title</span></article></section>';
const hostile = '<iframe src="http://127.0.0.1"></iframe><script>window.open("https://other.invalid");new Worker("/w")</script><a download href="/x">x</a><meta http-equiv="refresh" content="0;url=/private">';
function fixture(html = hostile, redirect = false) {
	const events: string[] = [];
	const evidence = publicEvidence(scope, { freshnessMs: 60000, now: Date.now, canRead: () => true, canDiscover: () => false });
	const profile = sourceProfile({ key: 'docs', origin: 'https://docs.example.com', route: '/doc', mode: 'html',
		fields: { id: 'id' }, itemKey: 'id', pageKey: null, freshnessMs: 60000 });
	const gateway = new PublicGateway({ profiles: [profile], deadline: Date.now() + 60000, authorize: () => true,
		resolve: async host => { events.push(host); return ['8.8.8.8']; }, transport: async request => {
			request.beforeSend(); events.push(request.url.href);
			return { status: redirect ? 302 : 200, location: 'http://127.0.0.1', contentType: 'text/html', body: Buffer.from(html) };
		} });
	const renderer: OfflineRenderer = {
		open: () => ({ render: async () => ({ fragment, resources: 'none' }), close: () => { events.push('closed'); } }),
		verifyIsolation: () => true,
		kill: () => { events.push('killed'); },
	};
	return { gateway, evidence, scope, events, renderer, deadline: Date.now() + 30000 };
}

test('no adapter or failed host isolation check: no DNS, no fallback, dispose failed session', async () => {
	const f = fixture();
	assert.deepEqual(await browserSession({ ...f, renderer: undefined }).navigate(target), { gap: 'browser_unavailable' });
	f.renderer.verifyIsolation = () => false;
	assert.deepEqual(await browserSession(f).navigate(target), { gap: 'browser_unavailable' });
	assert.deepEqual(f.events, ['closed']);
});

test('closed, expired and pre-cancelled sessions do not start', async () => {
	const f = fixture();
	const session = browserSession(f);
	session.close();
	assert.deepEqual(await session.navigate(target), { gap: 'cancelled' });
	assert.deepEqual(await browserSession(f).navigate(target, AbortSignal.abort()), { gap: 'cancelled' });
	assert.deepEqual(await browserSession({ ...f, deadline: 0 }).navigate(target), { gap: 'expired' });
	assert.deepEqual(f.events, []);
});

test('lost isolation, render errors and failed teardown cannot publish a snapshot', async () => {
	for (const stage of ['verify', 'render', 'close']) {
		const f = fixture();
		f.renderer.verifyIsolation = () => {
			if (stage === 'verify') throw Error('private diagnostic');
			return true;
		};
		f.renderer.open = () => ({
			async render() {
				if (stage === 'render') throw Error('private diagnostic');
				return { fragment, resources: 'none' };
			},
			close() {
				f.events.push('closed');
				if (stage === 'close') throw Error('private diagnostic');
			},
		});
		assert.deepEqual(await browserSession(f).navigate(target), { gap: 'browser_unavailable' });
		assert.equal(f.events.at(-1), stage === 'close' ? 'killed' : 'closed');
	}
});

for (const stage of ['gateway', 'render']) test(`isolation lost during ${stage} stops before consuming output`, async () => {
	const f = fixture();
	let rendered = false;
	let inspected = false;
	f.renderer.verifyIsolation = () => stage === 'gateway' ? !f.events.length : !rendered;
	f.renderer.open = () => ({
		async render() {
			rendered = true;
			return { get fragment() { inspected = true; return fragment; }, resources: 'none' };
		},
		close() { f.events.push('closed'); },
	});
	assert.deepEqual(await browserSession(f).navigate(target), { gap: 'browser_unavailable' });
	assert.deepEqual(f.events, ['docs.example.com', 'https://docs.example.com/doc', 'closed']);
	assert.equal(rendered, stage === 'render');
	assert.equal(inspected, false);
});

for (const failure of [false, true]) for (const stall of [false, true]) {
	test(`launcher kills on ${stall ? 'stalled' : 'rejected'} close after ${failure ? 'failure' : 'valid snapshot'}`, { timeout: 2000 }, async () => {
		const f = fixture();
		const handle = f.renderer.open();
		f.renderer.open = () => handle;
		f.renderer.verifyIsolation = () => !failure;
		handle.close = async () => {
			f.events.push('closing');
			if (stall) return new Promise<never>(() => {});
			throw Error('private diagnostic');
		};
		let killed: typeof handle | undefined;
		f.renderer.kill = context => { killed = context; f.events.push('killed'); };
		assert.deepEqual(await browserSession(f).navigate(target), { gap: 'browser_unavailable' });
		assert.equal(killed, handle);
		assert.deepEqual(f.events.filter(event => !event.includes('.')), ['closing', 'killed']);
	});
}

test('redirect never reaches renderer or private destination', async () => {
	const f = fixture(hostile, true);
	assert.deepEqual(await browserSession(f).navigate(target), { gap: 'redirect_denied' });
	assert.deepEqual(f.events, ['docs.example.com', 'https://docs.example.com/doc', 'closed']);
});

test('disposable Seatbelt process: only inert stdin, no network, partial private evidence', { skip: process.platform !== 'darwin' }, async () => {
	const f = fixture(hostile + fragment + '\n');
	const policy = `(version 1)(deny default)(allow process-exec (literal "/usr/bin/sed"))
		(allow file-read-metadata)(allow file-read* (literal "/") (subpath "/usr/lib") (subpath "/System")
		(literal "/usr/bin/sed") (literal "/dev/null"))(allow sysctl-read)`;
	// Fixed transform stands in for layout, never an engine or shell. No network or writes in the sandbox.
	const child = spawn('/usr/bin/sandbox-exec', ['-p', policy, '/usr/bin/sed', 's/^.*<section/<section/'], { env: {}, cwd: '/' });
	const closed = once(child, 'close');
	let output = '';
	child.stdout.on('data', chunk => { output += chunk; });
	const processHandle: ReturnType<OfflineRenderer['open']> = {
		async render(bytes) {
			child.stdin.end(bytes);
			const [code] = await closed;
			if (code !== 0) throw Error();
			return { fragment: output, resources: 'optional_missing', screenshot: 'never release' };
		},
		async close() { child.kill(); await closed; },
	};
	f.renderer.open = () => processHandle;
	f.renderer.kill = () => { child.kill('SIGKILL'); };
	f.renderer.verifyIsolation = handle => handle === processHandle && !!child.pid;
	const session = browserSession(f);
	const result = await session.navigate(target);
	assert.ok('evidenceId' in result);
	assert.equal(child.exitCode, 0);
	assert.deepEqual(f.events, ['docs.example.com', 'https://docs.example.com/doc']);
	assert.equal(f.evidence.lookup(scope, result.evidenceId, 'worker'), undefined);
	f.evidence.release(scope, result.evidenceId, 'worker');
	const entry = f.evidence.lookup(scope, result.evidenceId, 'worker');
	assert.equal(entry?.mode, 'rendered');
	assert.equal(entry?.status, 'partial');
	assert.deepEqual(entry?.omissions, ['optional_missing']);
	assert.equal(entry.excerpt, '{"id":"title"}');
	assert.doesNotMatch(JSON.stringify(entry), /never release|127\.0\.0\.1/);
	assert.deepEqual(await session.navigate(target), { gap: 'browser_unavailable' });
});

test('successful snapshot closes once; reused process handle cannot navigate again', async () => {
	const f = fixture();
	const handle = f.renderer.open();
	f.renderer.open = () => handle;
	const result = await browserSession(f).navigate(target);
	assert.ok('evidenceId' in result);
	assert.deepEqual(await browserSession(f).navigate(target), { gap: 'browser_unavailable' });
	assert.deepEqual(f.events, ['docs.example.com', 'https://docs.example.com/doc', 'closed']);
});

for (const stop of ['cancel', 'timeout'] as const) test(`closes stalled renderer on ${stop}`, async () => {
	const f = fixture();
	const controller = new AbortController();
	f.renderer.open = () => ({ render: async () => {
		if (stop === 'cancel') controller.abort();
		return new Promise<never>(() => {});
	}, close: () => { f.events.push('closed'); } });
	if (stop === 'timeout') f.deadline = Date.now() + 50;
	assert.deepEqual(await browserSession(f).navigate(target, controller.signal), { gap: stop === 'cancel' ? 'cancelled' : 'expired' });
	assert.equal(f.events.at(-1), 'closed');
});

test('required resource failure, active content, oversized fields and controls cannot yield evidence', async () => {
	for (const body of [fragment, hostile, fragment.replace('title', 'x'.repeat(1025)), fragment.replace('title', '\u001b[0m')]) {
		const f = fixture();
		f.renderer.open = () => ({ render: async () => ({ fragment: body, resources: body === fragment ? 'required_missing' : 'none' }), close() {} });
		assert.deepEqual(await browserSession(f).navigate(target), { gap: body === fragment ? 'required_missing' : 'invalid_snapshot' });
	}
});
