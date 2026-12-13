import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('Pi runtime renews expired Claude OAuth, persists rotation and emits no token', () => {
	const dir = mkdtempSync(join(tmpdir(), 'wave-claude-'));
	try {
		const path = join(dir, 'auth.json');
		const initial = { type: 'oauth', access: 'sk-ant-oat01-' + 'x'.repeat(60), refresh: 'old', expires: 1 };
		const save = entry => writeFileSync(path, JSON.stringify({ 'claude-code': entry, other: { type: 'api_key', key: 'unrelated' } }), { mode: 0o600 });
		const stub = join(dir, 'offline.mjs');
		writeFileSync(stub, `globalThis.fetch = async (_, options) => {
			if (options.method !== 'POST' || new URLSearchParams(options.body).get('refresh_token') !== 'old') throw Error('unexpected request');
			return Response.json({access_token: 'sk-ant-oat01-' + 'y'.repeat(60), refresh_token: 'rotated', expires_in: 3600});
		};`);
		const run = () => spawnSync(process.execPath, ['--experimental-strip-types', '--import', pathToFileURL(stub).href, fileURLToPath(new URL('../scripts/claude-vm-oauth.mjs', import.meta.url))], { cwd: dir, env: { HOME: '/dev/null', PATH: '/dev/null', PI_CODING_AGENT_DIR: dir }, encoding: 'utf8', timeout: 30000 });
		save(initial);
		const current = run();
		assert.equal(current.status, 0);
		assert.equal(current.stdout, '');
		assert.ok(!current.stderr.includes('sk-ant-oat'));
		const updated = JSON.parse(readFileSync(path, 'utf8'));
		assert.equal(updated['claude-code'].refresh, 'rotated');
		assert.equal(updated.other.key, 'unrelated');
		writeFileSync(stub, `globalThis.fetch = async () => Response.json({}, {status:401});`);
		save(initial);
		assert.equal(run().status, 1);
		save({ type: 'api_key', key: 'synthetic' });
		assert.equal(run().status, 1);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
