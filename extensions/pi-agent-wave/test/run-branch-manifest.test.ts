import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureAnswer } from './support/review-report.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';
import { commitBranchAcceptance, freezeBranchTree, openBuildTree } from '../lib/build-worktree.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};
const roleOf = (node: string) => BUILD_GRAPH.nodes.find(n => n.name === node)!.role;
type Git = (root: string, ...args: string[]) => string;

function fixture(ignore = '') {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-manifest-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git: Git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'seed'), 'seed');
	if (ignore) writeFileSync(join(repo, '.gitignore'), ignore);
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

function begin(store: GraphStore, runId: string, node: string) {
	const op = store.next(runId).operations.find(o => o.node === node)!;
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(node), modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
	store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
	return { op, attemptKey: identity.attemptKey, identity };
}

function settleResearch(store: GraphStore, runId: string, node: string, verdict?: string) {
	const { attemptKey, identity } = begin(store, runId, node);
	const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, verdict ? `fixture\nVERDICT: ${verdict}` : 'fixture')));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
	return attemptKey;
}

function plan(store: GraphStore, runId: string, ownedPaths: string[]) {
	const thinker = settleResearch(store, runId, 'thinker_plan');
	store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths }] } });
}

function implement(store: GraphStore, runId: string, tree: string, git: Git, edits: Record<string, string>, ownedPaths: string[]) {
	const { op, attemptKey, identity } = begin(store, runId, 'implement');
	const input = { baseDir: tree, baseRevision: git(tree, 'rev-parse', 'HEAD'), attemptKey, ownedPaths };
	const staged = stageVmDelta(input, { ...input, edits }, new RuntimeContentStore(store.dbPath));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision: input.baseRevision } });
	return { attemptKey, manifest: staged.manifest, candidateId: store.runtimeAttemptByOperation(op.id)!.candidateId! };
}

function accept(store: GraphStore, impl: ReturnType<typeof implement>) {
	store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply');
	store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' });
}

function gates(store: GraphStore, runId: string) {
	for (const [node, verdict] of [['review', 'PASS'], ['test', 'GREEN'], ['audit', 'PASS']] as const) {
		const key = settleResearch(store, runId, node, verdict);
		store.decideRuntimeCandidate({ attemptKey: key, decision: 'accepted', reason: 'gate', verdict });
	}
}

test('US-007: authorized ignored output and normal file commit together; unrelated scratch does not', () => {
	const { dir, repo, dbPath, git } = fixture('dist/\n');
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('ignored-output', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		plan(store, runId, ['ok', 'dist/out.js']);
		const impl = implement(store, runId, tree, git, { ok: 'ok', 'dist/out.js': 'built' }, ['ok', 'dist/out.js']);
		writeFileSync(join(tree, 'private-scratch.txt'), 'not authorized');
		accept(store, impl);
		const committed = git(tree, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();
		assert.deepEqual(committed, ['dist/out.js', 'ok'], 'exactly the approved manifest paths are committed');
		gates(store, runId);
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(readFileSync(join(repo, 'dist/out.js'), 'utf8'), 'built');
		assert.equal(readFileSync(join(repo, 'ok'), 'utf8'), 'ok');
		assert.ok(!existsSync(join(repo, 'private-scratch.txt')), 'unrelated scratch never publishes');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-007: an ignored authorized output alone reaches the tip and publication', () => {
	const { dir, repo, dbPath, git } = fixture('dist/\n');
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('ignored-only', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		plan(store, runId, ['dist/out.js']);
		accept(store, implement(store, runId, tree, git, { 'dist/out.js': 'only' }, ['dist/out.js']));
		assert.equal(git(tree, 'show', 'HEAD:dist/out.js'), 'only');
		gates(store, runId);
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(readFileSync(join(repo, 'dist/out.js'), 'utf8'), 'only');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-007: binary postimages commit byte-exactly', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('binary', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		plan(store, runId, ['blob.bin']);
		const bytes = Buffer.from([0, 1, 2, 255, 254, 0, 7]);
		accept(store, implement(store, runId, tree, git, { 'blob.bin': `\0${bytes.toString('base64')}` }, ['blob.bin']));
		assert.deepEqual(execFileSync('git', ['show', 'HEAD:blob.bin'], { cwd: tree }), bytes);
		gates(store, runId);
		assert.equal(store.publishBuild(runId)!.state, 'applied');
		assert.deepEqual(readFileSync(join(repo, 'blob.bin')), bytes);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-007: repository-local signing cannot make init or acceptance invoke a signer', () => {
	const { dir, repo, dbPath, git } = fixture();
	const sentinel = join(dir, 'sentinel');
	const marker = join(dir, 'signer-ran');
	writeFileSync(sentinel, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
	git(repo, 'config', 'commit.gpgsign', 'true');
	git(repo, 'config', 'gpg.program', sentinel);
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('signing', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		plan(store, runId, ['ok']);
		accept(store, implement(store, runId, tree, git, { ok: 'ok' }, ['ok']));
		assert.ok(!existsSync(marker), 'the sentinel signer was never invoked');
		assert.equal(git(repo, 'config', '--local', 'commit.gpgsign'), 'true', 'the operator setting is unchanged');
		assert.equal(git(repo, 'config', '--local', 'gpg.program'), sentinel);
		gates(store, runId);
		assert.equal(store.publishBuild(runId)!.state, 'applied');
		assert.ok(!existsSync(marker));
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

/** Lib-level acceptance with an explicit approved manifest: deletions, no-ops and refusals. */
function libTree(dbPath: string, repo: string) {
	const tree = freezeBranchTree(dbPath, 'run_deadbeef', repo, 'feature/manifest-deadbeef');
	const content = new RuntimeContentStore(dbPath);
	return { tree, content, path: openBuildTree(tree) };
}

test('US-007: an approved deletion commits the removal', () => {
	const { dir, repo, dbPath, git } = fixture();
	try {
		const { tree, path } = libTree(dbPath, repo);
		rmSync(join(path, 'seed'));
		const commit = commitBranchAcceptance(tree, 'run_deadbeef', 'cand-delete', 'attempt-delete', [{ path: 'seed', after: null, mode: 0o644 }]);
		assert.equal(git(path, 'show', '--name-only', '--format=', commit).trim(), 'seed');
		assert.ok(!existsSync(join(path, 'seed')));
		assert.throws(() => git(path, 'show', `${commit}:seed`), /exists on disk, but not in|does not exist|fatal/i);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('US-007: a verified no-op manifest keeps one provenance commit; an answer-only delta keeps none', () => {
	const { dir, repo, dbPath, git } = fixture();
	try {
		const { tree, content, path } = libTree(dbPath, repo);
		const before = git(path, 'rev-parse', 'HEAD');
		const same = content.retain(Buffer.from('seed'));
		const noop = commitBranchAcceptance(tree, 'run_deadbeef', 'cand-noop', 'attempt-noop', [{ path: 'seed', after: same, mode: 0o644 }]);
		assert.notEqual(noop, before, 'a verified nonempty manifest keeps its provenance commit');
		assert.equal(git(path, 'rev-parse', `${noop}^{tree}`), git(path, 'rev-parse', `${before}^{tree}`), 'the tree is unchanged');
		const answerOnly = commitBranchAcceptance(tree, 'run_deadbeef', 'cand-answer', 'attempt-answer', []);
		assert.equal(answerOnly, noop, 'an empty answer-only delta creates no commit');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('US-007: a missing or different approved output blocks the acceptance commit', () => {
	const { dir, repo, dbPath, git } = fixture();
	try {
		const { tree, content, path } = libTree(dbPath, repo);
		const before = git(path, 'rev-parse', 'HEAD');
		const expected = content.retain(Buffer.from('approved'));
		assert.throws(() => commitBranchAcceptance(tree, 'run_deadbeef', 'cand-missing', 'attempt-missing', [{ path: 'absent.txt', after: expected, mode: 0o644 }]), /absent\.txt/);
		writeFileSync(join(path, 'present.txt'), 'different');
		assert.throws(() => commitBranchAcceptance(tree, 'run_deadbeef', 'cand-different', 'attempt-different', [{ path: 'present.txt', after: expected, mode: 0o644 }]), /present\.txt/);
		assert.equal(git(path, 'rev-parse', 'HEAD'), before, 'no commit is created on refusal');
		assert.equal(git(path, 'status', '--porcelain').includes('present.txt'), true, 'the worktree is left as found');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
