import { sourceProfile } from './collection-profile.ts';
import { PublicGateway } from './public-gateway.ts';

export async function rehearseGateway(): Promise<void> {
	const profile = sourceProfile({ key: 'fixture', origin: 'https://fixture.example', route: '/items',
		fields: { id: 'id' }, itemKey: 'id', pageKey: null, mode: 'json', freshnessMs: 1 });
	const query = { source: profile.key, page: 1 };
	const href = 'https://fixture.example/items';
	const pin = '93.184.216.34';
	const payload = '[{"id":"fixture"}]';
	const events: string[] = [];
	const gateway = (allow: boolean) => new PublicGateway({
		profiles: [profile], now: () => 0, deadline: 10000,
		authorize(source, url, stage) {
			events.push(stage);
			return allow && source === profile.key && url === href;
		},
		async resolve(host) {
			events.push(host);
			return [pin];
		},
		async transport({ url, address, beforeSend }) {
			events.push('transport');
			if (url.href !== href || address !== pin) throw new Error('Unexpected fixture destination');
			beforeSend();
			return { status: 200, contentType: 'application/json', body: Buffer.from(payload) };
		},
	});

	const result = await gateway(true).read(query);
	if (!Buffer.from(result.body).equals(Buffer.from(payload)) ||
		events.join(',') !== 'dns,fixture.example,connect,transport,send,delivery') {
		throw new Error('Gateway fixture delivery failed');
	}

	events.length = 0;
	try { await gateway(false).read(query); }
	catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'denied' && events.join(',') === 'dns') return;
		throw error;
	}
	throw new Error('Gateway fixture unexpectedly allowed a denied request');
}
