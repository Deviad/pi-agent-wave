import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { route } from '../scripts/vm-provider.mjs';

const api = 'openai-completions';
const id = 'deepseek-v4.1-flash';
const model = { id, contextWindow: 8192, maxTokens: 2048, compat: { supportsStore: false } };

test('catalog transport honors model API overrides and fails closed on ambiguous or unsafe bindings', () => {
	const config = { api, baseUrl: 'https://example.invalid/v1', models: [model] };
	const bind = (changes: object) => route(`new-provider/${id}`, { providers: { 'new-provider': { ...config, ...changes } } });
	assert.deepEqual(bind({ api: 'other', models: [{ ...model, api }] }).model.compat, model.compat);
	for (const changes of [{ models: [model, model] }, { models: [] }, { models: [{ ...model, api: 'other' }] },
		{ baseUrl: 'http://example.invalid' }, { baseUrl: 'https://user:pass@example.invalid' }]) assert.throws(() => bind(changes));
});

for (const provider of ['alibaba', 'new-provider']) {
	test(`broker discovers ${provider} via the attempt catalog and validates streamed native arguments`, async t => {
		const home = await mkdtemp(join(tmpdir(), 'wave-catalog-'));
		t.after(() => rm(home, { recursive: true, force: true }));
		const args = { answer: 'Documenti', program: `print('è')\n` };
		const raw = JSON.stringify(args);
		let request = '', auth = '';
		const server = createServer(async (req, res) => {
			auth = req.headers.authorization ?? '';
			for await (const chunk of req) request += chunk;
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			const start = { index: 0, id: 'call_1', type: 'function', function: { name: 'submit_changes', arguments: raw.slice(0, 5) } };
			for (const call of [start, { index: 0, function: { arguments: raw.slice(5) } }, null]) {
				const choice = { index: 0, delta: call ? { tool_calls: [call] } : {}, finish_reason: call ? null : 'tool_calls' };
				res.write(`data: ${JSON.stringify({ id: 'test', model: id, choices: [choice] })}\n\n`);
			}
			res.end('data: [DONE]\n\n');
		});
		t.after(() => { server.close(); server.closeAllConnections(); });
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const address = server.address();
		assert.ok(address && typeof address !== 'string');
		const config = { api, baseUrl: `http://127.0.0.1:${address.port}/v1`, models: [model], apiKey: 'not-the-attempt-key' };
		await writeFile(join(home, 'models.json'), JSON.stringify({ providers: { [provider]: config } }));
		await writeFile(join(home, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key: 'synthetic' } }), { mode: 0o600 });
		const script = `import json,sys,time
sys.path.insert(0,sys.argv[1])
from vm_broker import ask
spec=dict(model=sys.argv[2],agent='pi',providerNode=sys.argv[3],pi='no-cli-allowed',thinking=None)
print(json.dumps(ask(spec,'hello','task',time.monotonic()+15,dict(node='implement', readOnly=False))))`;
		const { stdout } = await promisify(execFile)('python3', ['-I', '-B', '-c', script, join(import.meta.dirname, '../scripts'), `${provider}/${id}`, process.execPath],
			{ env: { HOME: home, PI_CODING_AGENT_DIR: home, PATH: process.env.PATH }, timeout: 20000 });
		assert.deepEqual(JSON.parse(stdout), args);
		assert.equal(auth, 'Bearer synthetic');
		const body = JSON.parse(request);
		assert.equal(body.model, id);
		assert.equal(body.tools.length, 1);
		assert.equal(body.tools[0].function.name, 'submit_changes');
	});
}
