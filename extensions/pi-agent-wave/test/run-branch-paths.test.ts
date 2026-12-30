import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../sqlite.ts';
import { fixtureAnswer } from './support/review-report.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { guestPathSupported, stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};
const roleOf = (node: string) => BUILD_GRAPH.nodes.find(n => n.name === node)!.role;
type Git = (root: string, ...args: string[]) => string;

function fixture(files: Record<string, string> = {}) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-paths-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git: Git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'seed'), 'seed');
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(repo, path, '..'), { recursive: true });
		writeFileSync(join(repo, path), text);
	}
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

function beginOp(store: GraphStore, runId: string, op: { id: string; node: string }) {
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { attemptKey: identity.attemptKey, identity };
}

function settleAnswer(store: GraphStore, attemptKey: string, identity: { sessionName: string }, text: string) {
	const answer = store.retainRuntimeContent(Buffer.from(text));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
}

function plan(store: GraphStore, runId: string, ownedPaths: string[]) {
	const op = store.next(runId).operations.find(o => o.node === 'thinker_plan')!;
	const { attemptKey, identity } = beginOp(store, runId, op);
	settleAnswer(store, attemptKey, identity, 'fixture');
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths }] } });
}

function implement(store: GraphStore, runId: string, tree: string, git: Git, edits: Record<string, string>, ownedPaths: string[]) {
	const op = store.next(runId).operations.find(o => o.node === 'implement')!;
	const { attemptKey, identity } = beginOp(store, runId, op);
	const input = { baseDir: tree, baseRevision: git(tree, 'rev-parse', 'HEAD'), attemptKey, ownedPaths };
	const staged = stageVmDelta(input, { ...input, edits }, new RuntimeContentStore(store.dbPath));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision: input.baseRevision } });
	store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'verified' });
	return attemptKey;
}

function gate(store: GraphStore, runId: string, tree: string, git: Git, node: 'review' | 'test' | 'audit', verdict: string) {
	const op = store.next(runId).operations.find(o => o.node === node)!;
	const { attemptKey, identity } = beginOp(store, runId, op);
	store.recordExaminedRevision(attemptKey, git(tree, 'rev-parse', 'HEAD'));
	settleAnswer(store, attemptKey, identity, fixtureAnswer(store, attemptKey, `fixture\nVERDICT: ${verdict}`));
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'gate', verdict });
}

test('US-011: init refuses a tracked path outside the guest grammar and leaks no branch or worktree', () => {
	for (const unsupported of ['my notes.txt', 'docs/question?.md']) {
		const { dir, repo, dbPath, git } = fixture({ [unsupported]: 'operator\n' });
		const store = new GraphStore({ dbPath });
		try {
			const head = git(repo, 'rev-parse', 'HEAD');
			const before = git(repo, 'status', '--porcelain');
			assert.throws(
				() => store.initRun('unsupported-path', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false}),
				(error: unknown) => {
					const message = error instanceof Error ? error.message : String(error);
					assert.match(message, /unsupported|grammar|guest/i, 'the diagnostic names the unsupported condition');
					assert.ok(message.includes(JSON.stringify(unsupported).slice(1, -1)), `the diagnostic escapes the offending path: ${message}`);
					return true;
				},
			);
			assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'operator HEAD untouched');
			assert.equal(git(repo, 'status', '--porcelain'), before, 'operator checkout and index untouched');
			assert.equal(git(repo, 'branch', '--list', 'feature/*'), '', 'no run branch was created');
			assert.equal(existsSync(join(dir, 'build-worktrees')), false, 'no worktree was materialized');
			const db = new Database(dbPath, { readonly: true });
			assert.equal(db.query<{ total: number }, []>('SELECT count(*) AS total FROM runs').get()!.total, 0, 'no run row survives the refusal');
			db.close();
		} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
	}
});

test('branch adoption preserves Unicode Git names without relaxing path guards', () => {
	for (const name of ['Cáceres.json', '資料/頁２']) assert.ok(guestPathSupported(name));
	for (const name of ['e\u0301', 'a\u202eb', '../é', '.Git/é', 'é'.repeat(128), 'é/'.repeat(90) + 'x']) assert.ok(!guestPathSupported(name));
	const { dir, repo, dbPath } = fixture({ 'docs/Cáceres.json': '{}' });
	const store = new GraphStore({ dbPath });
	try {
		assert.ok(store.initRun('unicode', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false}).runId);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-011: unrelated operator files survive publication untouched', () => {
	const { dir, repo, dbPath, git } = fixture({ 'code': 'base\n' });
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('unrelated-files', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		// Unrelated operator work, added after init, with names the guest grammar does not accept.
		writeFileSync(join(repo, 'my notes.txt'), 'private notes\n');
		writeFileSync(join(repo, '\u30b9\u30af\u30ea\u30fc\u30f3\u30b7\u30e7\u30c3\u30c8.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		plan(store, runId, ['code']);
		implement(store, runId, tree, git, { code: 'done\n' }, ['code']);
		gate(store, runId, tree, git, 'review', 'PASS');
		gate(store, runId, tree, git, 'test', 'GREEN');
		gate(store, runId, tree, git, 'audit', 'PASS');
		const published = store.publishBuild(runId);
		assert.equal(published.state, 'applied', JSON.stringify(published));
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'done\n');
		assert.equal(readFileSync(join(repo, 'my notes.txt'), 'utf8'), 'private notes\n', 'the spaced operator file survives');
		assert.deepEqual(readFileSync(join(repo, '\u30b9\u30af\u30ea\u30fc\u30f3\u30b7\u30e7\u30c3\u30c8.png')), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'the Unicode screenshot survives byte-exactly');
		assert.equal(git(repo, 'ls-files', '--', 'my notes.txt'), '', 'unrelated operator files are not swept into the index');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-011: a staged rename of supported paths adopted at init publishes as the intended delete and add', () => {
	const { dir, repo, dbPath, git } = fixture({ 'old-name.txt': 'renamed content\n' });
	const store = new GraphStore({ dbPath });
	try {
		// The operator stages a rename before init; the baseline must adopt it.
		git(repo, 'mv', 'old-name.txt', 'new-name.txt');
		const { runId } = store.initRun('staged-rename', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		assert.equal(git(tree, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').includes('new-name.txt'), true, 'the baseline adopts the staged rename');
		assert.equal(git(tree, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').includes('old-name.txt'), false, 'the baseline drops the old name');
		plan(store, runId, ['new-name.txt']);
		implement(store, runId, tree, git, { 'new-name.txt': 'renamed content\nedited\n' }, ['new-name.txt']);
		gate(store, runId, tree, git, 'review', 'PASS');
		gate(store, runId, tree, git, 'test', 'GREEN');
		gate(store, runId, tree, git, 'audit', 'PASS');
		const published = store.publishBuild(runId);
		assert.equal(published.state, 'applied', JSON.stringify(published));
		assert.equal(readFileSync(join(repo, 'new-name.txt'), 'utf8'), 'renamed content\nedited\n');
		assert.equal(existsSync(join(repo, 'old-name.txt')), false, 'the intended delete is published');
		assert.equal(git(repo, 'ls-files', '--', 'old-name.txt'), '', 'the old name is gone from the published index');
		assert.equal(git(repo, 'status', '--porcelain'), '', 'HEAD, index and checkout agree after publication');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
