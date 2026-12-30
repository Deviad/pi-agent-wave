import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureAnswer } from './support/review-report.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';
import { commitBranchAcceptance, publishBranchTree } from '../lib/build-worktree.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};
const roleOf = (node: string) => BUILD_GRAPH.nodes.find(n => n.name === node)!.role;

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-publish-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'code'), 'original');
	writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

function begin(store: GraphStore, runId: string, node: string) {
	const op = store.next(runId).operations[0]!;
	assert.equal(op.node, node);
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

function runImplement(store: GraphStore, runId: string, baseDir: string, baseRevision: string, edits: Record<string, string>, ownedPaths: string[]) {
	const { op, attemptKey, identity } = begin(store, runId, 'implement');
	const input = { baseDir, baseRevision, attemptKey, ownedPaths };
	const staged = stageVmDelta(input, { ...input, edits }, new RuntimeContentStore(store.dbPath));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
	return { attemptKey, manifest: staged.manifest, candidateId: store.runtimeAttemptByOperation(op.id)!.candidateId! };
}

function planAndImplement(store: GraphStore, runId: string, tree: string, git: (root: string, ...args: string[]) => string, edits: Record<string, string>, ownedPaths: string[]) {
	const thinker = settleResearch(store, runId, 'thinker_plan');
	store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths }] } });
	const impl = runImplement(store, runId, tree, git(tree, 'rev-parse', 'HEAD'), edits, ownedPaths);
	store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply');
	store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' });
	return impl;
}

function gates(store: GraphStore, runId: string) {
	for (const [node, verdict] of [['review', 'PASS'], ['test', 'GREEN'], ['audit', 'PASS']] as const) {
		const key = settleResearch(store, runId, node, verdict);
		store.decideRuntimeCandidate({ attemptKey: key, decision: 'accepted', reason: 'gate', verdict });
	}
}

test('publication fast-forwards main to the audited tip and reconciles the adopted dirty baseline', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		// The operator's in-progress state: a dirty tracked edit, an untracked file, an ignored file.
		writeFileSync(join(repo, 'code'), 'operator edit');
		writeFileSync(join(repo, 'local'), 'private');
		writeFileSync(join(repo, 'ignored.log'), 'never swept in');
		const operatorHead = git(repo, 'rev-parse', 'HEAD');
		const { runId } = store.initRun('publish-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		planAndImplement(store, runId, tree, git, { feature: 'done' }, ['feature']);
		gates(store, runId);
		const tip = git(tree, 'rev-parse', 'HEAD');
		assert.equal(store.buildPublication(runId)?.state, 'pending');
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), tip, 'main fast-forwarded to the audited tip');
		assert.equal(readFileSync(join(repo, 'feature'), 'utf8'), 'done');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'operator edit', 'the operator edit is committed, not lost');
		assert.equal(readFileSync(join(repo, 'local'), 'utf8'), 'private');
		assert.equal(git(repo, 'ls-files', 'local'), 'local', 'the adopted untracked file is tracked after publication');
		assert.equal(git(repo, 'status', '--porcelain'), '', 'the reconciled checkout is clean');
		assert.notEqual(git(repo, 'rev-parse', 'HEAD'), operatorHead);
		// Idempotent: a repeated publication is a no-op, never a second move.
		assert.equal(store.publishBuild(runId)!.state, 'applied');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), tip);
		assert.equal(store.buildPublication(runId)?.state, 'applied');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-001: a tracked file matched by an ignore rule survives init, the VM source and the published checkout', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		mkdirSync(join(repo, 'gen'));
		writeFileSync(join(repo, '.gitignore'), 'ignored.log\ngen/\n');
		writeFileSync(join(repo, 'gen/keep.txt'), 'tracked output');
		writeFileSync(join(repo, 'gen/unchanged.txt'), 'untouched output');
		git(repo, 'add', '-f', '--', 'gen/keep.txt', 'gen/unchanged.txt');
		git(repo, 'add', '--', '.gitignore');
		git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'force-track output');
		writeFileSync(join(repo, 'gen/keep.txt'), 'operator edit');
		writeFileSync(join(repo, 'gen/scratch.log'), 'ignored untracked');
		const { runId } = store.initRun('tracked-ignored-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		assert.equal(readFileSync(join(tree, 'gen/keep.txt'), 'utf8'), 'operator edit', 'the VM source carries the edited tracked output');
		assert.equal(readFileSync(join(tree, 'gen/unchanged.txt'), 'utf8'), 'untouched output', 'unchanged tracked output survives too');
		assert.equal(existsSync(join(tree, 'gen/scratch.log')), false, 'the ignored untracked sibling never enters the VM source');
		planAndImplement(store, runId, tree, git, { feature: 'done' }, ['feature']);
		gates(store, runId);
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(readFileSync(join(repo, 'gen/keep.txt'), 'utf8'), 'operator edit', 'publication preserves the operator edit');
		assert.equal(readFileSync(join(repo, 'gen/unchanged.txt'), 'utf8'), 'untouched output', 'publication does not delete tracked ignored output');
		assert.equal(git(repo, 'ls-files', '--', 'gen/keep.txt', 'gen/unchanged.txt'), 'gen/keep.txt\ngen/unchanged.txt', 'both stay tracked on the published branch');
		assert.equal(git(repo, 'show', 'HEAD:gen/keep.txt'), 'operator edit');
		assert.equal(existsSync(join(repo, 'gen/scratch.log')), true, 'the ignored untracked file is left alone on disk');
		assert.equal(git(repo, 'ls-files', '--', 'gen/scratch.log'), '', 'and never tracked');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-002: a personally ignored private file stays out of the worker input and the published history', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	const home = join(dir, 'home');
	mkdirSync(home, { recursive: true });
	const rules = join(home, 'personal-ignore');
	writeFileSync(rules, '.env.local\n');
	const previousHome = process.env.HOME;
	const previousXdg = process.env.XDG_CONFIG_HOME;
	process.env.HOME = home;
	delete process.env.XDG_CONFIG_HOME;
	try {
		execFileSync('git', ['config', '--global', 'core.excludesFile', rules], { env: { ...process.env, HOME: home }, stdio: 'pipe' });
		writeFileSync(join(repo, '.env.local'), 'SECRET-DO-NOT-LEAK');
		writeFileSync(join(repo, 'neighbor.txt'), 'public neighbor');
		assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all').includes('.env.local'), false, 'ordinary Git ignores it under this HOME');
		const { runId } = store.initRun('personal-excludes-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		assert.equal(existsSync(join(tree, '.env.local')), false, 'the worker input never holds the private file');
		planAndImplement(store, runId, tree, git, { feature: 'done' }, ['feature']);
		gates(store, runId);
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(git(repo, 'log', '--all', '--format=%H', '-S', 'SECRET-DO-NOT-LEAK'), '', 'no published commit carries the secret bytes');
		assert.equal(git(repo, 'ls-files', '--', '.env.local'), '', 'the private file is never tracked');
		assert.equal(readFileSync(join(repo, '.env.local'), 'utf8'), 'SECRET-DO-NOT-LEAK', 'and is left untouched on disk');
		assert.equal(readFileSync(join(repo, 'neighbor.txt'), 'utf8'), 'public neighbor');
		assert.equal(git(repo, 'show', 'HEAD:neighbor.txt'), 'public neighbor', 'the nonignored neighbor publishes');
		assert.equal(JSON.stringify(store.buildPublication(runId)).includes('SECRET-DO-NOT-LEAK'), false, 'no secret bytes in diagnostics');
	} finally {
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg;
		store.close(); rmSync(dir, { recursive: true, force: true });
	}
});

test('a non-fast-forward publication parks for the operator and never forces', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('park-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		planAndImplement(store, runId, tree, git, { feature: 'done' }, ['feature']);
		gates(store, runId);
		// main moves under the run: the operator committed after the baseline.
		writeFileSync(join(repo, 'operator'), 'theirs');
		git(repo, 'add', 'operator');
		git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'operator moved main');
		const moved = git(repo, 'rev-parse', 'HEAD');
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'needs_reconciliation');
		assert.match(publication.error ?? '', /fast-forward/i);
		assert.equal(git(repo, 'rev-parse', 'HEAD'), moved, 'main is untouched');
		assert.equal(git(repo, 'status', '--porcelain'), '');
		assert.ok(existsSync(tree), 'the run branch survives a parked publication');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

/** A completed, gated run whose publication has not happened yet: the operator then moves their checkout. */
function gatedRun(store: GraphStore, repo: string, dbPath: string, git: (root: string, ...args: string[]) => string, story: string) {
	const { runId } = store.initRun(story, 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
	const tree = store.buildWorkspace(runId)!;
	planAndImplement(store, runId, tree, git, { feature: 'done' }, ['feature']);
	gates(store, runId);
	return { runId, tree, tip: git(tree, 'rev-parse', 'HEAD') };
}

for (const older of [false, true]) {
	test(`US-003: switching the checkout to another branch parks publication (release ${older ? 'at an older commit' : 'at the same commit'})`, () => {
		const { dir, repo, dbPath, git } = fixture();
		const store = new GraphStore({ dbPath });
		try {
			const start = git(repo, 'rev-parse', 'HEAD');
			if (older) {
				writeFileSync(join(repo, 'code'), 'second');
				git(repo, 'add', 'code');
				git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'second');
			}
			const { runId, tree, tip } = gatedRun(store, repo, dbPath, git, `switch-${older}`);
			const base = older ? start : git(repo, 'rev-parse', 'HEAD');
			git(repo, 'branch', 'release', base);
			git(repo, 'checkout', '-q', 'release');
			const releaseBefore = git(repo, 'rev-parse', 'release');
			const mainBefore = git(repo, 'rev-parse', 'main');
			const indexBefore = readFileSync(join(repo, '.git', 'index'));
			const publication = store.publishBuild(runId)!;
			assert.notEqual(publication.state, 'applied', 'a switched checkout must not publish');
			assert.match(publication.error ?? '', /refs\/heads\/main/, 'the expected ref is named');
			assert.match(publication.error ?? '', /release|detached/, 'the actual checkout is named');
			assert.equal(git(repo, 'rev-parse', 'release'), releaseBefore, 'the checked-out branch never moves');
			assert.equal(git(repo, 'rev-parse', 'main'), mainBefore, 'the frozen source ref is untouched while parked');
			assert.ok(readFileSync(join(repo, '.git', 'index')).equals(indexBefore), 'the operator index is untouched');
			assert.equal(git(repo, 'symbolic-ref', 'HEAD'), 'refs/heads/release', 'the checkout is untouched');
			assert.ok(existsSync(tree), 'the run branch survives');
			// Switching back to the unchanged source branch lets the retry publish exactly once.
			git(repo, 'checkout', '-q', 'main');
			const retried = store.publishBuild(runId)!;
			assert.equal(retried.state, 'applied', retried.error ?? '');
			assert.equal(git(repo, 'rev-parse', 'main'), tip);
			assert.equal(git(repo, 'rev-parse', 'release'), releaseBefore, 'the other branch is still untouched');
			assert.equal(store.publishBuild(runId)!.state, 'applied');
			assert.equal(git(repo, 'rev-parse', 'main'), tip, 'the retry adds no commit');
		} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
	});
}

test('US-003: a detached checkout parks, and a moved source tip parks even when a fast-forward is possible', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId, tree, tip } = gatedRun(store, repo, dbPath, git, 'detached');
		git(repo, 'checkout', '-q', '--detach');
		const detached = store.publishBuild(runId)!;
		assert.notEqual(detached.state, 'applied');
		assert.match(detached.error ?? '', /detached/i);
		assert.equal(git(repo, 'rev-parse', 'main'), git(repo, 'rev-parse', 'HEAD'), 'nothing moved');
		git(repo, 'checkout', '-q', 'main');
		// The baseline is an ancestor of the audited tip, so a fast-forward would be possible: still refuse.
		const baseline = git(tree, 'rev-parse', 'HEAD~1');
		git(repo, 'update-ref', 'refs/heads/main', baseline);
		git(repo, 'reset', '-q', '--hard', baseline);
		const moved = store.publishBuild(runId)!;
		assert.notEqual(moved.state, 'applied', 'a moved source tip is not authority to publish');
		assert.equal(git(repo, 'rev-parse', 'main'), baseline);
		assert.notEqual(git(repo, 'rev-parse', 'main'), tip);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-003: a non-main source branch is the only publication target, and detached init is refused', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		git(repo, 'checkout', '-q', '-b', 'trunk');
		const { runId, tip } = gatedRun(store, repo, dbPath, git, 'trunk-story');
		const mainBefore = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(git(repo, 'rev-parse', 'trunk'), tip, 'the frozen source branch publishes');
		assert.equal(git(repo, 'rev-parse', 'main'), mainBefore, 'main is never touched');
		git(repo, 'checkout', '-q', '--detach');
		assert.throws(() => store.initRun('detached-init', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false}), /detached/i);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-003: a historical branch definition without a frozen source ref stays readable but cannot publish', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId, tree } = gatedRun(store, repo, dbPath, git, 'historical');
		const baseline = git(tree, 'rev-parse', 'HEAD~1');
		const historical = { source: repo, path: tree, revision: baseline, branch: git(tree, 'symbolic-ref', '--short', 'HEAD') };
		const result = publishBranchTree(historical, 'run_historical', []);
		assert.equal(result.state, 'parked');
		assert.match(result.state === 'parked' ? result.reason : '', /source ref|frozen/i);
		assert.equal(store.getRun(runId).story, 'historical', 'the run record stays readable');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an unaccepted candidate on the branch refuses publication', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const operatorHead = git(repo, 'rev-parse', 'HEAD');
		const { runId } = store.initRun('unaccepted-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const treePath = store.buildWorkspace(runId)!;
		const baseline = git(treePath, 'rev-parse', 'HEAD');
		const tree = { source: repo, path: treePath, revision: baseline, branch: git(treePath, 'symbolic-ref', '--short', 'HEAD'), sourceRef: git(repo, 'symbolic-ref', '-q', 'HEAD'), sourceRevision: git(repo, 'rev-parse', 'HEAD') };
		// An applied acceptance whose candidate was never accepted: its commit sits on the tip.
		writeFileSync(join(treePath, 'extra'), 'pending');
		commitBranchAcceptance(tree, runId, 'candidate-unaccepted', 'attempt-unaccepted',
			[{ path: 'extra', after: new RuntimeContentStore(dbPath).retain(Buffer.from('pending')), mode: 0o644 }]);
		const result = publishBranchTree(tree, runId, []);
		assert.equal(result.state, 'parked');
		assert.match(result.state === 'parked' ? result.reason : '', /unaccepted|acceptance/i);
		assert.equal(git(repo, 'rev-parse', 'HEAD'), operatorHead, 'nothing published');
		// Even with one genuine acceptance, the stray unaccepted commit still refuses publication.
		const mixed = publishBranchTree(tree, runId, [{ candidateId: 'some-other-candidate', attemptKey: 'attempt-other' }]);
		assert.equal(mixed.state, 'parked');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), operatorHead);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('rolling back an applied branch acceptance removes its commit from the tip', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId } = store.initRun('rollback-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		const baseline = git(tree, 'rev-parse', 'HEAD');
		const thinker = settleResearch(store, runId, 'thinker_plan');
		store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths: ['feature'] }] } });
		const impl = runImplement(store, runId, tree, baseline, { feature: 'done' }, ['feature']);
		store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply');
		assert.notEqual(git(tree, 'rev-parse', 'HEAD'), baseline, 'the acceptance committed');
		const rolled = store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'rollback');
		assert.equal(rolled.state, 'rolled_back');
		assert.equal(git(tree, 'rev-parse', 'HEAD'), baseline, 'the rejected acceptance left no commit on the tip');
		assert.equal(git(tree, 'status', '--porcelain'), '', 'the worktree is clean at the baseline');
		assert.equal(existsSync(join(tree, 'feature')), false);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

/**
 * The operator switches branches *during* publication, after the first validation has passed. A real
 * `git` on PATH performs the switch on the status call, so the race is injected into the actual
 * sequence rather than simulated: only the revalidation immediately before mutation can catch it.
 */
test('US-003: a branch switch injected after the first validation cannot authorize a write to the new HEAD', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	const originalPath = process.env.PATH!;
	const realGit = execFileSync('which', ['git'], { encoding: 'utf8', env: { PATH: originalPath } }).trim();
	try {
		const { runId, tree } = gatedRun(store, repo, dbPath, git, 'race');
		const base = git(repo, 'rev-parse', 'main');
		git(repo, 'branch', 'release', base);
		const shim = join(dir, 'shim'); mkdirSync(shim);
		const marker = join(dir, 'switched');
		writeFileSync(join(shim, 'git'), `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "--porcelain" ] && [ ! -f '${marker}' ]; then\n    : > '${marker}'\n    '${realGit}' -C '${repo}' checkout -q release\n  fi\ndone\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
		process.env.PATH = `${shim}:${originalPath}`;
		const publication = store.publishBuild(runId)!;
		process.env.PATH = originalPath;
		assert.ok(existsSync(marker), 'the injected switch really happened');
		assert.notEqual(publication.state, 'applied', 'a mid-publication switch must not publish');
		assert.match(publication.error ?? '', /refs\/heads\/main/);
		assert.match(publication.error ?? '', /release/);
		assert.equal(git(repo, 'rev-parse', 'main'), base, 'the frozen source ref never moved');
		assert.equal(git(repo, 'rev-parse', 'release'), base, 'the newly checked-out branch never moved');
		assert.equal(git(repo, 'symbolic-ref', 'HEAD'), 'refs/heads/release');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'original', 'the operator worktree keeps its bytes');
		assert.ok(!existsSync(join(repo, 'feature')), 'no accepted file was placed into the switched checkout');
		assert.ok(existsSync(tree), 'the run branch survives');
	} finally { process.env.PATH = originalPath; store.close(); rmSync(dir, { recursive: true, force: true }); }
});

/**
 * US-005 (H4): the operator's in-progress edit is adopted into the baseline B, and the worker builds
 * on it. The local bytes then equal B, not the audited tip T, and publication must still reconcile
 * them — while a *later* operator edit, a separately staged version or a mode change must park.
 */
function adoptedRun(repo: string, dbPath: string, git: (root: string, ...args: string[]) => string, edits: Record<string, string>, ownedPaths: string[], story: string) {
	const store = new GraphStore({ dbPath });
	const { runId } = store.initRun(story, 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
	const tree = store.buildWorkspace(runId)!;
	const thinker = settleResearch(store, runId, 'thinker_plan');
	store.decideRuntimeCandidate({ attemptKey: thinker, decision: 'accepted', reason: 'planned', payload: { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths }] } });
	const impl = runImplement(store, runId, tree, git(tree, 'rev-parse', 'HEAD'), edits, ownedPaths);
	store.applyRuntimeIntegration(impl.attemptKey, impl.manifest, 'apply');
	store.decideRuntimeCandidate({ attemptKey: impl.attemptKey, decision: 'accepted', reason: 'verified' });
	gates(store, runId);
	return { store, runId, tree };
}

test('US-005: an adopted unstaged edit the worker built on publishes without losing either version', () => {
	const { dir, repo, dbPath, git } = fixture();
	writeFileSync(join(repo, 'code'), 'draft');
	const { store, runId, tree } = adoptedRun(repo, dbPath, git, { code: 'draft+fix' }, ['code'], 'adopted-unstaged');
	try {
		const tip = git(tree, 'rev-parse', 'HEAD');
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'draft+fix');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), tip);
		assert.equal(git(repo, 'status', '--porcelain'), '', 'HEAD, index and file agree with the tip');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-005: an adopted staged edit the worker built on publishes', () => {
	const { dir, repo, dbPath, git } = fixture();
	writeFileSync(join(repo, 'code'), 'draft');
	git(repo, 'add', '--', 'code');
	const { store, runId, tree } = adoptedRun(repo, dbPath, git, { code: 'draft+fix' }, ['code'], 'adopted-staged');
	try {
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'draft+fix');
		assert.equal(git(repo, 'status', '--porcelain'), '');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), git(tree, 'rev-parse', 'HEAD'));
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-005: an adopted untracked file the worker built on publishes', () => {
	const { dir, repo, dbPath, git } = fixture();
	writeFileSync(join(repo, 'notes'), 'operator notes');
	const { store, runId, tree } = adoptedRun(repo, dbPath, git, { notes: 'operator notes+worker' }, ['notes'], 'adopted-untracked');
	try {
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.equal(readFileSync(join(repo, 'notes'), 'utf8'), 'operator notes+worker');
		assert.equal(git(repo, 'ls-files', 'notes'), 'notes');
		assert.equal(git(repo, 'status', '--porcelain'), '');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-005: an adopted deletion publishes with the file absent', () => {
	const { dir, repo, dbPath, git } = fixture();
	rmSync(join(repo, 'code'));
	const { store, runId, tree } = adoptedRun(repo, dbPath, git, { feature: 'done' }, ['feature'], 'adopted-deletion');
	try {
		const publication = store.publishBuild(runId)!;
		assert.equal(publication.state, 'applied', publication.error ?? '');
		assert.ok(!existsSync(join(repo, 'code')), 'the adopted deletion is preserved');
		assert.equal(readFileSync(join(repo, 'feature'), 'utf8'), 'done');
		assert.equal(git(repo, 'status', '--porcelain'), '');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), git(tree, 'rev-parse', 'HEAD'));
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-005: a later operator edit to the same file parks without overwriting any version', () => {
	const { dir, repo, dbPath, git } = fixture();
	writeFileSync(join(repo, 'code'), 'draft');
	const { store, runId, tree } = adoptedRun(repo, dbPath, git, { code: 'draft+fix' }, ['code'], 'later-edit');
	try {
		writeFileSync(join(repo, 'code'), 'new draft');
		writeFileSync(join(repo, 'unrelated'), 'keep me');
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', 'a later edit is not contained in the tip');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'new draft', 'the later edit survives');
		assert.equal(readFileSync(join(repo, 'unrelated'), 'utf8'), 'keep me', 'unrelated untracked work survives');
		assert.equal(git(repo, 'rev-parse', 'main'), before);
		assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-005: separately staged and unstaged versions park rather than losing one', () => {
	const { dir, repo, dbPath, git } = fixture();
	writeFileSync(join(repo, 'code'), 'draft');
	const { store, runId, tree } = adoptedRun(repo, dbPath, git, { code: 'draft+fix' }, ['code'], 'staged-divergence');
	try {
		writeFileSync(join(repo, 'code'), 'worktree version');
		git(repo, 'add', '--', 'code');
		writeFileSync(join(repo, 'code'), 'unstaged version');
		const staged = git(repo, 'show', ':code');
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', 'differing staged and unstaged versions need an operator decision');
		assert.equal(git(repo, 'show', ':code'), staged, 'the staged version is untouched');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'unstaged version');
		assert.equal(git(repo, 'rev-parse', 'main'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-005: a mode-only change after init parks', () => {
	const { dir, repo, dbPath, git } = fixture();
	writeFileSync(join(repo, 'code'), 'draft');
	const { store, runId } = adoptedRun(repo, dbPath, git, { code: 'draft+fix' }, ['code'], 'mode-change');
	try {
		chmodSync(join(repo, 'code'), 0o755);
		const before = git(repo, 'rev-parse', 'main');
		const publication = store.publishBuild(runId)!;
		assert.notEqual(publication.state, 'applied', 'a mode change is a local edit too');
		assert.equal(statSync(join(repo, 'code')).mode & 0o777, 0o755);
		assert.equal(git(repo, 'rev-parse', 'main'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

/** Runs `body` with a real `git` shim first on PATH that injects one operator-shaped event. */
function withGitShim<T>(dir: string, repo: string, inject: string, body: () => T): T {
	const originalPath = process.env.PATH!;
	const realGit = execFileSync('which', ['git'], { encoding: 'utf8', env: { PATH: originalPath } }).trim();
	const shim = join(dir, `shim-${Math.random().toString(36).slice(2, 8)}`); mkdirSync(shim);
	writeFileSync(join(shim, 'git'), `#!/bin/sh\n${inject}\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
	process.env.PATH = `${shim}:${originalPath}`;
	try { return body(); } finally { process.env.PATH = originalPath; }
}

test('US-005: a Git failure after preparation restores the ref and only Wave\'s own staging, and retry publishes once', () => {
	const { dir, repo, dbPath, git } = fixture();
	writeFileSync(join(repo, 'code'), 'draft'); // unstaged: the index still holds the original
	const { store, runId, tree } = adoptedRun(repo, dbPath, git, { code: 'draft+fix' }, ['code'], 'late-git-failure');
	try {
		const before = git(repo, 'rev-parse', 'main');
		const marker = join(dir, 'failed');
		const publication = withGitShim(dir, repo, `for a in "$@"; do\n  if [ "$a" = "read-tree" ] && [ ! -f '${marker}' ]; then\n    : > '${marker}'\n    echo 'injected read-tree failure' >&2\n    exit 7\n  fi\ndone`, () => store.publishBuild(runId)!);
		assert.ok(existsSync(marker), 'the injected Git failure really happened');
		assert.notEqual(publication.state, 'applied');
		assert.equal(git(repo, 'rev-parse', 'main'), before, 'Wave\'s own ref movement was undone');
		assert.equal(git(repo, 'show', ':code'), 'original', 'Wave\'s own staging was undone, not the operator\'s index');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'draft', 'the operator worktree is untouched');
		// Resolution is simply retrying: the same accepted history publishes exactly once.
		const retry = store.publishBuild(runId)!;
		assert.equal(retry.state, 'applied', retry.error ?? '');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'draft+fix');
		assert.equal(git(repo, 'rev-parse', 'main'), git(tree, 'rev-parse', 'HEAD'));
		assert.equal(git(repo, 'status', '--porcelain'), '');
		const published = git(repo, 'rev-list', '--count', `${before}..main`);
		assert.equal(store.publishBuild(runId)!.state, 'applied');
		assert.equal(git(repo, 'rev-list', '--count', `${before}..main`), published, 'a repeated publication creates no extra commit');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-005: a late local conflict after preparation parks and keeps the operator\'s newer bytes', () => {
	const { dir, repo, dbPath, git } = fixture();
	writeFileSync(join(repo, 'code'), 'draft');
	const { store, runId } = adoptedRun(repo, dbPath, git, { code: 'draft+fix' }, ['code'], 'late-conflict');
	try {
		const before = git(repo, 'rev-parse', 'main');
		const marker = join(dir, 'conflicted');
		const publication = withGitShim(dir, repo, `for a in "$@"; do\n  if [ "$a" = "add" ] && [ ! -f '${marker}' ]; then\n    : > '${marker}'\n    printf 'late edit' > '${repo}/code'\n  fi\ndone`, () => store.publishBuild(runId)!);
		assert.ok(existsSync(marker), 'the late conflict really happened');
		assert.notEqual(publication.state, 'applied', 'a conflict appearing after preflight must park');
		assert.equal(readFileSync(join(repo, 'code'), 'utf8'), 'late edit', 'the newer operator bytes survive');
		assert.equal(git(repo, 'rev-parse', 'main'), before, 'the source ref was restored');
		assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
