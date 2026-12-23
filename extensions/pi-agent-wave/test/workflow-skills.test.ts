import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { GraphStore } from '../store.ts';

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
function fixture(t: import('node:test').TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'workflow-skills-'));
	const agent = join(root, 'agent');
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	const dbPath = join(root, 'store.db');
	const store = new GraphStore({ dbPath });
	t.after(() => {
		store.close(); rmSync(root, { recursive: true, force: true });
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
	});
	const config = join(agent, 'wave-workflow-skills.json');
	const dir = join(agent, 'skills/testing'); mkdirSync(join(dir, 'references'), { recursive: true });
	const file = join(dir, 'SKILL.md');
	const main = (text: string | Buffer) => {
		writeFileSync(file, text);
		return { file: 'SKILL.md', key: 'main', sha256: digest(text) };
	};
	const doc = main('approved\r\n');
	const reference = { file: 'references/check.txt', key: 'check', sha256: digest('秘密') };
	writeFileSync(join(dir, reference.file), '秘密');
	const skill = { name: 'testing', description: 'Check results', documents: [doc, reference] };
	const approve = (...skills: unknown[]) => writeFileSync(config, JSON.stringify({ version: 1, skills }), { mode: 0o600 });
	const init = () => store.initRun('skill', 'research', 'Read').runId;
	return { config, root, agent, store, dbPath, file, main, doc, reference, skill, approve, init };
}

test('only approved private regular files can enter a run', t => {
	const { root, config, file, main, doc, skill, approve, init } = fixture(t);
	writeFileSync(join(root, 'wave-workflow-skills.json'), 'malformed');
	assert.ok(init());
	writeFileSync(config, '{', { mode: 0o600 });
	const reject = () => assert.throws(init, /skill_integrity/);
	reject();
	for (const bad of [{ extra: true }, { name: '../testing' }, { description: ' ' }, { nodes: ['unknown'] }, { nodes: ['test', 'test'] }, { documents: [] }, { documents: [doc, doc] }]) {
		approve({ ...skill, ...bad }); reject();
	}
	approve(skill, skill); reject();
	for (const path of ['../file', '/file', 'references/../file.md', 'references//file.md', 'references/a.py', 'references\\a.md']) {
		approve({ ...skill, documents: [doc, { ...doc, key: 'bad', file: path }] }); reject();
	}
	for (const bytes of [Buffer.from([255]), '', 'a\0b', 'x'.repeat(32769)]) {
		approve({ ...skill, documents: [main(bytes)] }); reject();
	}
	approve(skill); assert.throws(init, /testing.*main/);
	main('approved\r\n'); chmodSync(config, 0o644); reject(); chmodSync(config, 0o600);
	chmodSync(file, 0o700); reject(); rmSync(file); symlinkSync(config, file); reject();
	rmSync(config); symlinkSync(join(root, 'wave-workflow-skills.json'), config); reject();
});

test('stale approvals fail before a branch, worktree or run is created and disclose only the key', t => {
	const { root, store, dbPath, main, skill, approve } = fixture(t);
	const repo = join(root, 'repo'); mkdirSync(repo);
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
	git('init', '-q', '-b', 'main');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture');
	const refs = git('show-ref');
	const trees = git('worktree', 'list', '--porcelain');
	approve(skill); main('unapproved-canary');
	assert.throws(() => store.initRun('test', 'build', 'Edit', undefined, undefined,
		{ dispatchWorkspaceRoot: repo, workspaceModel: 'branch' }), { message: /^\[skill_integrity\] [^:]+: testing\/main$/ });
	assert.equal(git('show-ref'), refs);
	assert.equal(git('worktree', 'list', '--porcelain'), trees);
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try { assert.deepEqual(db.prepare('SELECT id FROM runs').all(), []); } finally { db.close(); }
});

test('reopened run uses only pinned text while new approvals are checked again', t => {
	const { store, dbPath, file, main, skill, approve, init } = fixture(t);
	approve(skill);
	const id = init();
	main('changed'); assert.throws(init, /skill_integrity/); rmSync(file);
	const reopened = new GraphStore({ dbPath });
	try {
		assert.deepEqual(reopened.autonomousWorkflow(id)?.skills[0]?.documents.map(d => d.text), ['秘密', 'approved\r\n']);
		assert.doesNotMatch(JSON.stringify(store.getState(id)), /approved|秘密/);
	} finally { reopened.close(); }
});

test('exact skill, document, Unicode and aggregate boundaries', t => {
	const { agent, skill, approve, init, main } = fixture(t);
	const text = 'x'.repeat(32768);
	const documents = [main(text)];
	for (let i = 1; i <= 8; i++) {
		const file = `references/ref${i}.md`;
		writeFileSync(join(agent, 'skills/testing', file), text);
		documents.push({ key: `ref${i}`, file, sha256: digest(text) });
	}
	const full = { ...skill, description: '🌱'.repeat(240), documents: documents.slice(0, 8) };
	approve(full); assert.ok(init());
	for (const bad of [{ ...full, documents }, { ...full, description: full.description + 'a' }]) {
		approve(bad); assert.throws(init, /skill_integrity/);
	}
	const many = Array.from({ length: 13 }, (_, i) => {
		const name = `s${i}`; const dir = join(agent, 'skills', name); mkdirSync(dir);
		writeFileSync(join(dir, 'SKILL.md'), 'a');
		return { ...skill, name, documents: [{ ...documents[0], sha256: digest('a') }] };
	});
	approve(full, many[0]); assert.throws(init, /skill_integrity/);
	approve(...many.slice(0, 12)); assert.ok(init());
	approve(...many); assert.throws(init, /skill_integrity/);
});
