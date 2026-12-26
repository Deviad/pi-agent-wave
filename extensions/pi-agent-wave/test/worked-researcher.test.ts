import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('M30 Researcher: packaged discovery across restart and single-use fixture submissions', t => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), 'wave-researcher-')));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: home, TMPDIR: home,
		npm_config_offline: 'true', npm_config_cache: join(home, 'cache') };
	const packed = join(home, 'node_modules', '@dpugliese', 'pi-agent-wave');
	mkdirSync(packed, { recursive: true });
	const source = fileURLToPath(new URL('../', import.meta.url));
	const archive = execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--silent', '--pack-destination', home],
		{ cwd: source, env, encoding: 'utf8' }).trim();
	execFileSync('tar', ['-xf', join(home, archive), '--strip-components=1', '-C', packed], { env });
	const driver = fileURLToPath(new URL('./support/worked-researcher.mjs', import.meta.url));
	function run(phase: string) {
		const trace = execFileSync(process.execPath, [driver, packed, phase],
			{ cwd: home, env, encoding: 'utf8', timeout: 30000 });
		t.diagnostic(trace.trim());
		return JSON.parse(trace);
	}
	assert.deepEqual(run('initial'), { prompts: ['search.example.org', 'docs.example.org'], reads: ['search', 'docs'] });
	assert.deepEqual(run('restart'), {
		prompts: ['related.example.org'], reads: ['search', 'docs', 'search', 'docs', 'related', 'redirect'],
		partial: { citation: 'https://docs.example.org/item', excerpt: 'Alpha', gap: 'related.example.org' },
		redirect: 'redirect_denied', restored: 'domain_approval_required',
		actions: [{ previewSends: 0, sends: 1, outcome: 'confirmed' }, { previewSends: 0, sends: 1, outcome: 'unknown' }],
	});
});
