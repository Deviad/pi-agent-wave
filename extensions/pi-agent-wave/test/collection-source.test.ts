import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GraphStore } from '../store.ts';
import { dispatchServices } from '../lib/collection-dispatch.ts';
import { approvedSources, frozenGrant } from '../lib/collection-grant.ts';
import { authorizedQuery, sourceProfile } from '../lib/collection-profile.ts';
import { parseHostServices, attachHostServices } from '../lib/host-services.mjs';

const catalog = {
	key: 'catalog', origin: 'https://catalog.example', route: '/items', mode: 'json',
	fields: { id: 'id', name: 'name' }, itemKey: 'id', pageKey: 'page', freshnessMs: 60000,
};

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave-sources-')));
	const agent = join(root, 'agent'); const dir = join(agent, 'wave-sources');
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	const store = new GraphStore({ dbPath: join(root, 'graph.db') });
	t.after(() => {
		store.close(); rmSync(root, { recursive: true, force: true });
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
	});
	function approve(overrides = {}) {
		const expiresUtc = new Date(Date.now() + 600000).toISOString();
		const text = JSON.stringify({ version: 1, graph: 'research', story: 'story', task: 'Compare', expiresUtc, profiles: [catalog], ...overrides });
		const digest = createHash('sha256').update(text).digest('hex');
		const path = join(dir, `${digest}.json`);
		writeFileSync(path, text, { mode: 0o600 });
		return { digest, path, text };
	}
	const init = (sourceGrant?: string) => store.initRun('story', 'research', 'Compare', undefined, undefined, { sourceGrant });
	return { root, agent, store, approve, init };
}

test('denied origin: no authorized run and no reads of a public source', t => {
	const { approve, init } = fixture(t);
	for (const origin of ['http://catalog.example', 'https://localhost', 'https://127.0.0.1', 'https://a:b@catalog.example', 'https://catalog.example/path', 'file:///local']) {
		const { digest } = approve({ profiles: [{ ...catalog, origin }] });
		assert.throws(() => init(digest), /source_denied/, origin);
	}
});

test('register the reserved service without arbitrary command or implicit attachment', () => {
	const name = 'wave-collection';
	const services = parseHostServices({ services: { [name]: { builtin: name } } });
	assert.deepEqual(attachHostServices(services, []), []);
	assert.throws(() => attachHostServices(services, [name]), /source_denied/);
	assert.throws(() => parseHostServices({ services: { [name]: { builtin: name, start: {} } } }), /source_denied/);
});

test('freeze only approved keys and digest, recheck private bytes and one-use run binding at service use', t => {
	const { agent, store, approve, init } = fixture(t);
	const { digest, path, text } = approve();
	const { runId } = init(digest);
	assert.throws(() => init(digest), /source_denied/);
	const workflow = store.autonomousWorkflow(runId);
	assert.deepEqual(workflow?.sourceGrant, { digest, keys: ['catalog'] });
	assert.doesNotMatch(JSON.stringify(workflow), /catalog\.example|wave-sources/);
	const op = store.next(runId).operations[0]!;
	assert.deepEqual(store.dispatchInfo(op).services, []);
	for (const audience of ['worker', 'supervisor'] as const) {
		const capsule = store.workflowCapsule(runId, op.id, audience);
		assert.ok('sources' in capsule);
		assert.deepEqual(capsule.sources.publicSources, ['catalog']);
		assert.doesNotMatch(JSON.stringify(capsule), /catalog\.example|wave-sources|\.db/);
	}
	const service = () => approvedSources(agent, digest, runId);
	const { profiles, receipt, deadline } = service();
	assert.equal(readFileSync(join(receipt, 'run'), 'utf8'), runId);
	assert.equal(authorizedQuery(profiles, { source: 'catalog', page: 1 }).url.href, 'https://catalog.example/items?page=1');
	for (const query of [null, {}, { source: 'other', page: 1 }, { source: 'catalog', page: 0 }, { source: 'catalog', page: 6 },
		{ source: 'catalog', page: 1, url: 'https://elsewhere.example' }, { source: 'catalog', page: '1' }]) {
		assert.throws(() => authorizedQuery(profiles, query), /source_denied/);
	}
	assert.throws(() => approvedSources(agent, digest, init().runId), /source_denied/);
	writeFileSync(path, `${text} `); assert.throws(service, /source_denied/);
	writeFileSync(path, text); assert.deepEqual(service().profiles, profiles);
	t.mock.method(Date, 'now', () => deadline); assert.throws(service, /source_denied/);
	t.mock.restoreAll();
	rmSync(path); assert.throws(service, /source_denied/);
	assert.deepEqual(store.autonomousWorkflow(runId), workflow, 'revocation blocks network use, not offline history');
});

test('reject missing, insecure, altered, expired, wrong-scope and unsupported approvals before init', t => {
	const { approve, init, store } = fixture(t);
	assert.equal(store.autonomousWorkflow(init().runId)?.sourceGrant, undefined);
	for (const digest of ['../file', '0'.repeat(64)]) assert.throws(() => init(digest), /source_denied/);
	for (const override of [{ version: 2 }, { expiresUtc: '2000-01-01T00:00:00.000Z' }, { graph: 'operations' }, { story: 'other' },
		{ task: 'other' }, { profiles: [] }, { profiles: [catalog, catalog] }, { profiles: null }, { path: '/file' }]) {
		assert.throws(() => init(approve(override).digest), /source_denied/);
	}
	const { digest, path, text } = approve();
	assert.throws(() => store.initRun('story', 'build', 'Compare', undefined, undefined, { sourceGrant: digest }), /source_denied/);
	assert.throws(() => frozenGrant({ digest, keys: ['catalog'] }, 'build'), /source_denied/);
	assert.throws(() => frozenGrant({ digest: 'broken', keys: [] }, 'research'), /source_denied/);
	chmodSync(path, 0o644); assert.throws(() => init(digest), /source_denied/);
	chmodSync(path, 0o600); writeFileSync(path, 'x'.repeat(65537)); assert.throws(() => init(digest), /source_denied/);
	writeFileSync(path, 'changed'); assert.throws(() => init(digest), /source_denied/);
	rmSync(path); writeFileSync(`${path}.elsewhere`, text, { mode: 0o600 }); symlinkSync(`${path}.elsewhere`, path);
	assert.throws(() => init(digest), /source_denied/);
	rmSync(path); writeFileSync(path, text, { mode: 0o600 }); chmodSync(join(path, '..'), 0o755);
	assert.throws(() => init(digest), /source_denied/);
});

test('non-offline guest configuration cannot consume an approval', t => {
	const { approve, init } = fixture(t);
	const { digest } = approve();
	const previous = process.env.PI_WAVE_VM_NETWORK;
	try {
		process.env.PI_WAVE_VM_NETWORK = 'nat';
		assert.throws(() => init(digest), /source_denied/);
		process.env.PI_WAVE_VM_NETWORK = 'offline';
		assert.ok(init(digest).runId);
	} finally {
		if (previous === undefined) delete process.env.PI_WAVE_VM_NETWORK; else process.env.PI_WAVE_VM_NETWORK = previous;
	}
});

test('profiles bind exact GET fields, pagination and confirmed ceilings', () => {
	for (const override of [{ mode: 'script' }, { key: 'bad/key' }, { route: '/a/../b' }, { route: '//other.example' }, { route: '/item?q=value' },
		{ mode: 'html', fields: { id: 'a[href]' } }, { fields: {} }, { fields: [] }, { itemKey: 'secret' }, { pageKey: 'a&b' }, { maxPages: 6 },
		{ maxDecodedBytes: 2097153 }, { timeoutMs: 30001 }, { maxBrowserRequests: 101 }, { minNavigationIntervalMs: 999 }, { freshnessMs: 0 },
		{ lastPage: 6 }, { maxPages: null }, { headers: {} }, { pageKey: null, maxPages: 2 }]) {
		assert.throws(() => sourceProfile({ ...catalog, ...override }), /source_denied/);
	}
	const single = sourceProfile({ ...catalog, pageKey: null, mode: 'rendered' });
	assert.equal(authorizedQuery([single], { source: 'catalog', page: 1 }).url.search, '');
	assert.equal(single.lastPage, 1);
	const lower = { maxPages: 2, maxDecodedBytes: 256, timeoutMs: 500, minNavigationIntervalMs: 2000, maxBrowserRequests: 4, lastPage: 1 };
	assert.deepEqual(sourceProfile({ ...catalog, ...lower }), { ...catalog, ...lower });
});

const service = ['wave-collection'];
function registered(agent: string) {
	writeFileSync(join(agent, 'host-services.jsonc'), JSON.stringify({ services: { 'wave-collection': { builtin: 'wave-collection' } } }));
}

test('only explicit offline searches can attach; wrong node, other services and silent retries fail closed', t => {
	const { agent, approve, init, store } = fixture(t);
	const { digest, path } = approve();
	const { runId } = init(digest);
	const grant = store.autonomousWorkflow(runId)!.sourceGrant!;
	const dispatch = () => dispatchServices(agent, runId, 'search', grant, service);
	assert.throws(dispatch, /source_denied/);
	registered(agent);
	assert.deepEqual(dispatchServices(agent, runId, 'thinker_split', grant), []);
	assert.deepEqual(dispatchServices(agent, runId, 'search', undefined), []);
	assert.throws(() => dispatchServices(agent, runId, 'search', undefined, ['other']), /not registered/);
	assert.throws(() => dispatchServices(agent, runId, 'search', grant, service, 'other'), /source_denied/);
	assert.throws(() => dispatchServices(agent, runId, 'search', undefined, service), /source_denied/);
	assert.throws(() => dispatchServices(agent, runId, 'search', grant, service, 'nat'), /source_denied/);
	assert.throws(() => dispatchServices(agent, runId, 'thinker_synthesize', grant, service), /source_denied/);
	assert.throws(() => dispatchServices(agent, runId, 'source_search', grant, service), /source_denied/);
	assert.throws(() => dispatchServices(agent, runId, 'search', { ...grant, keys: ['other'] }, service), /source_denied/);
	for (const names of [[], ['other'], [...service, 'other']]) assert.throws(() => dispatchServices(agent, runId, 'search', grant, names), /source_denied/);
	assert.deepEqual(dispatch()[0]!.env, { WAVE_RPC_URL: 'http://127.0.0.1:{port}/exchange' });
	rmSync(path); assert.throws(dispatch, /source_denied/);
});

function packedScripts(root: string) {
	const installed = join(root, 'node_modules', '@dpugliese', 'pi-agent-wave');
	mkdirSync(installed, { recursive: true });
	const archive = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--offline', '--pack-destination', root], {
		cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { ...process.env, npm_config_cache: join(root, 'npm-cache') },
	}).trim();
	execFileSync('tar', ['-xzf', join(root, archive), '-C', installed, '--strip-components=1']);
	return join(installed, 'scripts');
}

for (const layout of ['checkout', 'node_modules']) test(`${layout}: authenticated loopback requires an exact protocol and cannot turn an unavailable reader into empty success`, t => {
	const { root, agent, store, approve, init } = fixture(t);
	const { digest } = approve({ profiles: [{ ...catalog, mode: 'rendered' }] });
	registered(agent);
	const { runId } = init(digest);
	const [entry] = dispatchServices(agent, runId, 'search', store.autonomousWorkflow(runId)!.sourceGrant, service);
	const script = `import json, sys
from pathlib import Path
from http.client import HTTPConnection
sys.path.insert(0,sys.argv[1])
from vm_dispatch import launch_service
from host_service_launcher import wait_ready, stop_all
root = Path(sys.argv[2])
s = launch_service(root, json.load(sys.stdin), interactive=True)
try:
    assert not wait_ready(s)
    def request(method='POST', path='/exchange', body='{}', headers=None):
        c = HTTPConnection('127.0.0.1', s['port'], timeout=3)
        try:
            c.request(method, path, body=body, headers=s['headers'] if headers is None else headers)
            r = c.getresponse()
            if headers is not None:
                assert r.status == 403 and not r.read()
                return
            d = json.loads(r.read())
            assert r.status == 200 and d['status'] == 'blocked' and d['records'] == []
            return d['gaps']
        finally:
            c.close()
    request(headers={})
    request(headers={'X-Wave-Collection': '0'*64})
    for wrong in [dict(method='GET'),dict(path='/snapshot'),dict(body='x'*4097),dict(body=''),dict(body='{'),dict(body='{}')]:
        assert request(**wrong) == ['source_denied']
    assert request(body='{"source":"catalog","page":1}') == ['reader_unavailable']
finally:
    stop_all(root, [s])`;
	const source = fileURLToPath(new URL('../scripts', import.meta.url));
	const scripts = layout === 'checkout' ? source : packedScripts(root);
	const args = entry!.args.map(arg => arg.replace(source, scripts));
	assert.ok(args.some(arg => arg.startsWith(scripts)));
	execFileSync('python3', ['-I', '-B', '-c', script, scripts, root],
		{ encoding: 'utf8', input: JSON.stringify({ ...entry, args }), timeout: 15000 });
});

for (const graph of ['research', 'operations'] as const) {
	test(`real ${graph} service transport rechecks revocation and closes without public access`, t => {
		const { root, agent, store, approve } = fixture(t);
		const { path, digest } = approve({ graph }); registered(agent);
		const commands = graph === 'research' ? undefined : [{ id: 'one', name: 'Compare', ownedPaths: [join(root, 'out')], command: { executable: 'node', args: ['-e', ''], cwd: root } }];
		const { runId } = store.initRun('story', graph, 'Compare', undefined, commands, { sourceGrant: digest });
		const attached = dispatchServices(agent, runId, graph === 'research' ? 'search' : 'source_search', store.autonomousWorkflow(runId)!.sourceGrant, service);
		assert.doesNotMatch(JSON.stringify(attached), /catalog\.example|graph\.db/);
		rmSync(path);
		const script = `import base64, json, sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from vm_dispatch import interactive_services, service_inputs
root, services = Path(sys.argv[2]), json.load(sys.stdin)
if sys.argv[3] == 'research':
    with interactive_services(root, services) as exchange:
        data = exchange('wave-collection', '{"source":"catalog","page":1}')
else:
    data = base64.b64decode(service_inputs(root, services, {})['service-wave-collection']).decode()
assert not (root/'running.json').exists()
print(data)`;
		const result = execFileSync('python3', ['-I', '-B', '-c', script, fileURLToPath(new URL('../scripts', import.meta.url)), root, graph],
			{ encoding: 'utf8', input: JSON.stringify(attached), timeout: 15000 });
		assert.deepEqual(JSON.parse(result), { status: 'blocked', records: [], gaps: ['source_denied'], nextPage: null });
	});
}
