import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import * as zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { route, propose } from '../scripts/vm-provider.mjs';

for (const selected of ['claude-code/claude-sonnet-4-6', 'openai-codex/gpt-5.4']) {
	test(`VM ${selected} uses the exact catalog entry without host tools`, async () => {
		const binding = route(selected);
		assert.equal(`${binding.model.provider}/${binding.model.id}`, selected);
		assert.throws(() => route(`${selected}-unknown`));
		const response = await propose(binding, 'system', 'input', 'synthetic', 'high', (model, context, options) => {
			assert.equal(context.tools, undefined);
			assert.equal(options.apiKey, 'synthetic');
			assert.equal(options.reasoning, 'high');
			return { result: async () => ({ role: 'assistant', provider: model.provider, model: model.id, stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }) };
		});
		assert.equal(response.content[0].text, 'ok');
		await assert.rejects(propose(binding, '', '', '', 'off'));
	});

	test(`VM ${selected} parses a loopback stream without advertising tools`, async () => {
		const binding = route(selected);
		const item = { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'ok', annotations: [] }] };
		const events = selected.startsWith('claude-code/') ? [
			{ type: 'message_start', message: { ...item, model: binding.model.id, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
			{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
			{ type: 'content_block_stop', index: 0 },
			{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
			{ type: 'message_stop' },
		] : [
			{ type: 'response.output_item.added', item: { ...item, content: [] } },
			{ type: 'response.output_text.delta', delta: 'ok' },
			{ type: 'response.output_item.done', item },
			{ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } },
		];
		let request = '';
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const bytes = Buffer.concat(chunks);
			request = (req.headers['content-encoding'] === 'zstd' ? zlib.zstdDecompressSync(bytes) : bytes).toString();
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			res.end();
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		try {
			const address = server.address();
			assert.ok(address && typeof address !== 'string');
			const model = { ...binding.model, baseUrl: `http://127.0.0.1:${address.port}` };
			const claim = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url');
			const response = await propose({ ...binding, model }, 'system', 'hello', `fixture.${claim}.fixture`, 'off',
				(m, context, options) => binding.stream(m, context, { ...options, transport: 'sse' }));
			assert.equal(response.content[0].text, 'ok');
			assert.equal(JSON.parse(request).model, model.id);
			assert.equal(JSON.parse(request).tools?.length ?? 0, 0);
		} finally {
			server.close();
			server.closeAllConnections();
		}
	});
}
