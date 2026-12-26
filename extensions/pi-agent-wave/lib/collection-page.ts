import { gatewayGap, parsePage, type CollectionReply } from './collection-reader.ts';
import type { PublicGateway } from './public-gateway.ts';

/** Never select the parser or projection from worker arguments. */
export async function collectionPage(gateway: PublicGateway, request: unknown, signal?: AbortSignal): Promise<CollectionReply> {
	let received = false;
	try {
		const { body, profile, page } = await gateway.read(request, signal);
		received = true;
		const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
		return parsePage(profile, page, { status: 200, body: text });
	} catch (error) {
		const gap = received ? 'invalid_page' : gatewayGap(error);
		return { status: 'blocked', records: [], gaps: [gap], nextPage: null };
	}
}
