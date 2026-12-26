import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rehearseGateway } from '../lib/gateway-rehearsal.ts';
import { PublicGateway } from '../lib/public-gateway.ts';

test('rehearses delivery and explicit denial with the real gateway', async t => {
	const read = t.mock.method(PublicGateway.prototype, 'read');
	assert.equal(await rehearseGateway(), undefined);
	assert.equal(read.mock.callCount(), 2);
	const [allowed, denied] = read.mock.calls;
	assert.deepEqual(allowed!.arguments, [{ source: 'fixture', page: 1 }]);
	assert.deepEqual(denied!.arguments, allowed!.arguments);
	await assert.rejects(denied!.result!, { code: 'denied' });
});

test('rejects altered delivery even after a successful read', async t => {
	const read = PublicGateway.prototype.read;
	t.mock.method(PublicGateway.prototype, 'read', async function (this: PublicGateway, query: unknown) {
		return { ...await read.call(this, query), body: Buffer.from('{}') };
	});
	await assert.rejects(rehearseGateway(), /delivery/);
});

test('requires a denial at the DNS authorization boundary, not just a matching code', async t => {
	const read = t.mock.method(PublicGateway.prototype, 'read');
	const failure = Object.assign(new Error('missing authorization check'), { code: 'denied' });
	read.mock.mockImplementationOnce(async () => { throw failure; }, 1);
	await assert.rejects(rehearseGateway(), /missing authorization check/);
});

test('fails if the denied request delivers instead', async t => {
	const read = t.mock.method(PublicGateway.prototype, 'read');
	read.mock.mockImplementationOnce(async () => read.mock.calls[0]!.result!, 1);
	await assert.rejects(rehearseGateway(), /unexpectedly allowed/);
});

test('does not count an unrelated failure as a denial', async t => {
	const read = t.mock.method(PublicGateway.prototype, 'read');
	read.mock.mockImplementationOnce(async () => { throw new Error('unexpected failure'); }, 1);
	await assert.rejects(rehearseGateway(), /unexpected failure/);
});
