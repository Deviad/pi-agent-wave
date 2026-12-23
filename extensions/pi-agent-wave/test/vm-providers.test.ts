import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import * as zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { toolsFor, normalize } from '../scripts/vm-tools.mjs';
import { route, propose, codexCatalogEntry } from '../scripts/vm-provider.mjs';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';

test('tool-only events send fixed throttled markers; a full pipe never changes the proposal', () => {
	const script = `
import { propose, route } from './vm-provider.mjs';
const binding = route('openai-codex/gpt-5.6-luna');
const raw = JSON.stringify({ answer: 'private-canary\\u001b', program: '' });
let clock = 0;
Object.defineProperty(performance, 'now', { value: () => clock });
const message = await propose(binding, '', '', 'synthetic', 'off', () => ({
	async *[Symbol.asyncIterator]() {
		yield { type: 'toolcall_delta', contentIndex: 0, delta: raw.slice(0, 3) };
		clock = 999;
		yield { type: 'toolcall_delta', contentIndex: 0, delta: raw.slice(3) };
		clock = 1000;
		yield { type: 'toolcall_delta', contentIndex: 0, delta: '' };
	},
	result: async () => ({ role: 'assistant', provider: binding.model.provider, model: binding.model.id,
		stopReason: 'toolUse', content: [{ type: 'toolCall', arguments: JSON.parse(raw) }] }),
}), [{ name: 'submit_changes' }]);
if (message.content[0].rawArguments !== raw) throw Error('proposal changed');
console.log(JSON.stringify(message));`;
	// Use real inherited nonblocking descriptors, including EAGAIN with no active reader.
	const driver = `import os, subprocess, sys
cmd = [sys.argv[1], '--experimental-strip-types', '--input-type=module', '-e', sys.argv[2]]
baseline = subprocess.check_output(cmd, timeout=10)
for full in (False, True):
    r, w = os.pipe()
    os.set_blocking(w, False)
    if full:
        try:
            while True: os.write(w, b'x')
        except BlockingIOError: pass
    result = subprocess.check_output(cmd, env=dict(os.environ, WAVE_ACTIVITY_FD=str(w)), pass_fds=(w,), timeout=10)
    os.close(w)
    assert result == baseline
    with os.fdopen(r, 'rb') as pipe:
        data = pipe.read()
        assert (data and not data.strip(b'x')) if full else data == b'..'`;
	execFileSync('python3', ['-IB', '-c', driver, process.execPath, script], {
		cwd: new URL('../scripts/', import.meta.url), env: { PATH: process.env.PATH, HOME: process.env.HOME },
	});
});

test('Claude rejection categories expose neither server detail nor credentials', async () => {
	const binding = route('claude-code/claude-opus-5-5');
	for (const [detail, category] of [['400 invalid billing header secret', '400 check Claude headers'], ['403 private', '403 access denied'], ['400 private', '400']]) {
		await assert.rejects(propose(binding, '', '', 'synthetic', 'off', () => ({
			[Symbol.asyncIterator]: async function* () {},
			result: async () => ({ stopReason: 'error', errorMessage: detail }),
		})), { message: `VM provider HTTP ${category}` });
	}
});

test('Codex distinguishes missing response, incomplete stream and provider events without exposing details', async () => {
	const binding = route('openai-codex/gpt-5.6-luna');
	for (const [status, event, category] of [
		[undefined, undefined, 'no-response'], [200, undefined, 'incomplete'],
		[undefined, { type: 'error', code: 'model_not_found' }, 'event model_not_found'],
		[200, { type: 'error', error: { code: 'context_length_exceeded' } }, 'event context_length_exceeded'],
		[200, { type: 'response.created' }, 'incomplete'],
		[200, { type: 'response.failed', response: { error: { code: 'private' } } }, 'event unknown'],
		[200, { type: 'error', code: 'model_not_found\nprivate' }, 'event unknown'],
	] as const) {
		await assert.rejects(propose(binding, '', '', 'synthetic', 'off', (_, __, options) => ({
			[Symbol.asyncIterator]: async function* () {},
			result: async () => {
				if (status) options.onResponse({ status });
				if (event) options.onProviderStreamEvent(event);
				return { stopReason: 'error', errorMessage: 'private' };
			},
		})), { message: `VM provider stream failed: ${category}` });
	}
});

test('only Alibaba completions with native tools override parallel calls', async () => {
	const binding = route('openai-codex/gpt-5.6-luna');
	for (const [provider, api, enabled] of [['alibaba', 'openai-completions', true], ['alibaba', 'openai-responses', false], ['other', 'openai-completions', false]] as const) {
		const model = { ...binding.model, provider, api };
		await propose({ ...binding, model }, '', '', 'synthetic', 'off', (_, __, options) => {
			const payload = { parallel_tool_calls: true, input: 'original' };
			if (enabled) assert.deepEqual(options.onPayload(payload), { parallel_tool_calls: false, input: 'original' });
			else assert.equal(options.onPayload, undefined);
			assert.equal(payload.parallel_tool_calls, true);
			return { [Symbol.asyncIterator]: async function* () {}, result: async () => ({ role: 'assistant', provider, model: model.id, stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }) };
		}, toolsFor({ readOnly: true }));
	}
});

test('VM keeps Codex HTTP status when the SDK strips the prefix', async () => {
	const binding = route('openai-codex/gpt-5.6-luna');
	await assert.rejects(propose(binding, '', '', 'synthetic', 'off', (_, __, options) => ({
		[Symbol.asyncIterator]: async function* () {},
		result: async () => {
			await options.onResponse({ status: 400 });
			return { stopReason: 'error', errorMessage: 'The model secret is not supported for your account' };
		},
	})), { message: 'VM provider HTTP 400 unsupported model' });
});

/** Tools a Responses request declares: top-level, or (Pi 1.8.0, `supportsAdditionalTools`) in an `additional_tools` input item. */
function requestTools(body: { tools?: { name: string }[]; input?: { type?: string; tools?: { name: string }[] }[] }): { name: string }[] {
	return [...(body.tools ?? []), ...(body.input ?? []).flatMap((item) => (item.type === 'additional_tools' ? item.tools ?? [] : []))];
}

const custom = 'openai-codex/test-next-model';
const entry = { id: custom.split('/')[1], name: 'Test model', api: 'openai-codex-responses', contextWindow: 42000, maxTokens: 3000 };
const astra = 'openai-codex/gpt-6.3-astra';
const catalog = { providers: { 'openai-codex': { models: [entry, { ...entry, id: 'gpt-6.3-astra' }] } } };

test('Codex projects only the selected capabilities, never a custom endpoint or credentials', () => {
	const unsafe = { ...entry, baseUrl: 'https://invalid.invalid', apiKey: 'secret', headers: { secret: 'private' } };
	const source = { providers: { 'openai-codex': { models: [unsafe, { id: 'another' }] } } };
	const projected = codexCatalogEntry(custom, source);
	assert.equal(projected.id, entry.id);
	assert.doesNotMatch(JSON.stringify(projected), /secret|private|invalid.invalid|another/);
	assert.equal(route(custom, source).model.baseUrl, route('openai-codex/gpt-5.6-luna').model.baseUrl);
	for (const models of [[], [entry, entry], [{ ...entry, api: 'wrong' }], [{ ...entry, maxTokens: -1 }]]) {
		assert.throws(() => route(custom, { providers: { 'openai-codex': { models } } }));
	}
});

for (const selected of ['claude-code/claude-sonnet-4-6', 'openai-codex/gpt-5.6-luna', custom, astra]) {
	test(`VM ${selected} uses the exact catalog entry without host tools`, async () => {
		const binding = route(selected, catalog);
		assert.equal(`${binding.model.provider}/${binding.model.id}`, selected);
		assert.throws(() => route(`${selected}-unknown`, catalog));
		const response = await propose(binding, 'system', 'input', 'synthetic', 'high', (model, context, options) => {
			assert.deepEqual(getCurrentTools(context.messages), []);
			assert.equal(options.apiKey, 'synthetic');
			assert.equal(options.reasoning, 'high');
			return { [Symbol.asyncIterator]: async function* () {}, result: async () => ({ role: 'assistant', provider: model.provider, model: model.id, stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }) };
		});
		assert.equal(response.content[0].text, 'ok');
		await assert.rejects(propose(binding, '', '', '', 'off'));
		for (const [detail, expected] of [['429 rate_limit_error secret', 'VM provider HTTP 429 rate limited'], ['401 sensitive body', 'VM provider HTTP 401'], ['token 401 secret', selected.startsWith('openai-codex/') ? 'VM provider stream failed: no-response' : 'VM provider stream failed']]) {
			await assert.rejects(propose(binding, '', '', 'synthetic', 'off', () => ({
				[Symbol.asyncIterator]: async function* () {},
				result: async () => ({ stopReason: 'error', errorMessage: detail }),
			})), { message: expected });
		}
	});

	test(`VM ${selected} parses loopback text and native tool streams`, async () => {
		const binding = route(selected, catalog);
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
		let args = JSON.stringify({ answer: 'native' });
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const bytes = Buffer.concat(chunks);
			request = (req.headers['content-encoding'] === 'zstd' ? zlib.zstdDecompressSync(bytes) : bytes).toString();
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			const name = requestTools(JSON.parse(request))[0]?.name;
			const fn = { type: 'function_call', name, id: 'fc_1', call_id: 'call_1', arguments: args };
			const stream = !name ? events : selected.startsWith('claude-code/') ? [
				events[0],
				{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name, id: 'call_1', input: {} } },
				{ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: args } },
				events[3], { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }, events[5],
			] : [
				{ type: 'response.output_item.added', item: { ...fn, arguments: '' } },
				{ type: 'response.function_call_arguments.delta', delta: args },
				{ type: 'response.output_item.done', item: fn },
				{ type: 'response.completed', response: { id: 'resp_2', status: 'completed', output: [fn] } },
			];
			for (const event of stream) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			res.end();
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		try {
			const address = server.address();
			assert.ok(address && typeof address !== 'string');
			const model = { ...binding.model, baseUrl: `http://127.0.0.1:${address.port}` };
			const claim = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url');
			for (const effort of selected.startsWith('openai-codex/') ? [undefined, 'off', 'low', 'medium', 'high', 'xhigh'] : ['off']) {
				const response = await propose({ ...binding, model }, 'system', 'hello', `fixture.${claim}.fixture`, effort,
					(m, context, options) => binding.stream(m, context, { ...options, transport: 'sse' }));
				assert.equal(response.content[0].text, 'ok');
				const body = JSON.parse(request);
				assert.equal(body.model, selected.split('/')[1]);
				assert.equal(requestTools(body).length, 0);
				if (selected.startsWith('openai-codex/')) {
					assert.equal(body.reasoning.effort, !effort || effort === 'off' ? 'low' : effort);
				}
				const tools = toolsFor({ readOnly: true });
				const native = await propose({ ...binding, model }, 'system', 'hello', `fixture.${claim}.fixture`, effort,
					(m, context, options) => binding.stream(m, context, { ...options, transport: 'sse' }), tools);
				const block = native.content[0];
				assert.equal(block.type, 'toolCall');
				assert.equal(block.name, 'submit_answer');
				assert.equal(normalize(tools, { name: block.name, arguments: block.arguments }).answer, 'native');
			}
			args = JSON.stringify({ name: 'testing', key: 'boundaries' });
			const approved = toolsFor({ readOnly: true, skills: true });
			const skill = await propose({ ...binding, model }, 'system', 'hello', `fixture.${claim}.fixture`, 'off',
				(m, context, options) => binding.stream(m, context, { ...options, transport: 'sse' }), approved);
			const call = skill.content[0];
			assert.equal(call.name, 'load_skill');
			assert.deepEqual(JSON.parse(call.rawArguments), call.arguments);
			assert.deepEqual(normalize(approved, { name: call.name, arguments: call.arguments }),
				{ skill: { name: 'testing', key: 'boundaries' } });
		} finally {
			server.close();
			server.closeAllConnections();
		}
	});
}
