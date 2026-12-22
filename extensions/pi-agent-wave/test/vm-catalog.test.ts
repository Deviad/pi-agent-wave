import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { draftLines } from '../lib/vm-draft.ts';
import { readProgress } from '../lib/vm-progress.ts';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

for (const provider of ['alibaba', 'new-provider', 'draft-provider']) {
	test(`broker discovers ${provider} via the attempt catalog and validates streamed native arguments`, async t => {
		const run = await mkdtemp(join(tmpdir(), 'wave-catalog-'));
		const home = join(run, 'acpx', provider);
		await mkdir(join(home, 'providers', 'pi-agent'), { recursive: true });
		t.after(() => rm(run, { recursive: true, force: true }));
		const args = { answer: 'Documenti', program: `print('è')\n` };
		const raw = JSON.stringify(args);
		let request = '', auth = '', waiting = '';
		const observed: string[] = [];
		let activity = '', milestone = '';
		const server = createServer(async (req, res) => {
			request = '';
			auth = req.headers.authorization ?? '';
			for await (const chunk of req) request += chunk;
			// Withhold the first byte until the independent observer has looked.
			waiting = await readFile(join(home, 'vm-progress.json'), 'utf8').catch(() => 'missing');
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			if (provider === 'draft-provider' && !observed.length) {
				for (const content of ['First line 🌊\n', 'Second line\n']) {
					res.write(`data: ${JSON.stringify({ id: 'test', model: id, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
					let snapshot = '';
					for (let i = 0; i < 100; i++) {
						const phase = readProgress(run, provider, `test-${provider}`);
						snapshot = draftLines(run, provider, `test-${provider}`, phase, 80).join(' ');
						if (snapshot.includes(content.trim())) break;
						await new Promise(resolve => setTimeout(resolve, 10));
					}
					observed.push(snapshot);
				}
				for (const content of ['synthe', 'tic\n']) {
					res.write(`data: ${JSON.stringify({ id: 'test', model: id, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
				}
				for (let i = 0; i < 200; i++) {
					const last = await readFile(join(home, 'vm-draft.json'), 'utf8').catch(() => '');
					if (last && last.includes('[redacted]')) { observed.push(last); break; }
					await new Promise(resolve => setTimeout(resolve, 10));
				}
				res.end('data: {"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
				return;
			}
			const start = { index: 0, id: 'call_1', type: 'function', function: { name: 'submit_changes', arguments: raw.slice(0, 5) } };
			for (const call of [start, { index: 0, function: { arguments: raw.slice(5) } }, null]) {
				const choice = { index: 0, delta: call ? { tool_calls: [call] } : {}, finish_reason: call ? null : 'tool_calls' };
				res.write(`data: ${JSON.stringify({ id: 'test', model: id, choices: [choice] })}\n\n`);
				if (call === start) {
					// Hold the incomplete tool call open until the broker observes communication.
					for (let i = 0; i < 200; i++) {
						activity = await readFile(join(home, 'vm-activity.json'), 'utf8').catch(() => '');
						if (activity && JSON.parse(activity).call === JSON.parse(waiting).calls && JSON.parse(activity).lastEventAt) break;
						await new Promise(resolve => setTimeout(resolve, 10));
					}
					milestone = await readFile(join(home, 'vm-progress.json'), 'utf8').catch(() => '');
				}
			}
			res.end('data: [DONE]\n\n');
		});
		t.after(() => { server.close(); server.closeAllConnections(); });
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const address = server.address();
		assert.ok(address && typeof address !== 'string');
		const config = { api, baseUrl: `http://127.0.0.1:${address.port}/v1`, models: [model], apiKey: 'not-the-attempt-key' };
		const agentDir = join(home, 'providers', 'pi-agent');
		await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { [provider]: config } }));
		await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key: 'synthetic' } }), { mode: 0o600 });
		const script = `import json,sys,time
sys.path.insert(0,sys.argv[1])
import vm_broker as broker
from pathlib import Path
spec=dict(model=sys.argv[2],agent='pi',providerNode=sys.argv[3],pi='no-cli-allowed',thinking=None,attempt='test-'+sys.argv[2].split('/')[0],source={},owned=[],readOnly=False,graphNode='implement')
broker.session=lambda path,spec,prompt,root: broker.proposal(spec,prompt)
frozen=json.dumps(spec,sort_keys=True)
print(json.dumps(broker.execute(Path.home()/'vm.json',spec,['secret-canary'])))
assert json.dumps(spec,sort_keys=True)==frozen, 'proposal changed frozen settlement request: '+str(set(spec)-set(json.loads(frozen)))`;
		const { stdout } = await promisify(execFile)('python3', ['-I', '-B', '-c', script, join(import.meta.dirname, '../scripts'), `${provider}/${id}`, process.execPath],
			{ env: { HOME: home, PI_CODING_AGENT_DIR: agentDir, PATH: process.env.PATH }, timeout: 20000 });
		assert.deepEqual(JSON.parse(stdout), args);
		assert.notEqual(waiting, 'missing', 'no broker progress while provider is waiting');
		assert.equal(JSON.parse(waiting).phase, 'provider');
		assert.equal(milestone, waiting);
		assert.ok(activity, 'no live activity during tool-only response');
		const { attempt, calls, at } = JSON.parse(waiting);
		const { lastEventAt } = JSON.parse(activity);
		assert.deepEqual(JSON.parse(activity), { attempt, call: calls, lastEventAt });
		assert.ok(Number.isSafeInteger(lastEventAt) && lastEventAt >= at && lastEventAt <= Date.now());
		if (provider === 'draft-provider') {
			assert.match(observed[0], /Live transcript .*call 1.*First line 🌊/);
			assert.match(observed[0], /→ request.*payload/);
			assert.equal(observed.length, 3);
			assert.doesNotMatch(observed[2], /synthe/);
			assert.match(observed[2], /\[redacted\]/);
			assert.match(observed[2], /secret-canary/);
			assert.doesNotMatch(observed[0], /Second line/);
			assert.match(observed[1], /First line 🌊.*Second line/);
			assert.equal(JSON.parse(waiting).calls, 2);
		} else assert.equal(JSON.parse(waiting).calls, 1);
		assert.equal(JSON.parse(waiting).snapshot, 'inline');
		assert.doesNotMatch(waiting, /secret-canary|synthetic|Documenti/);
		assert.equal(auth, 'Bearer synthetic');
		const body = JSON.parse(request);
		assert.equal(body.model, id);
		assert.equal(body.parallel_tool_calls, provider === 'alibaba' ? false : undefined);
		assert.equal(body.tools.length, 1);
		assert.equal(body.tools[0].function.name, 'submit_changes');
	});
}
