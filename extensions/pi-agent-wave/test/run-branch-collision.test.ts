import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../sqlite.ts';
import { GraphStore } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { runBranchName } from '../lib/build-worktree.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-branch-collision-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(repo, 'init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'seed'), 'seed');
	git(repo, 'add', '.');
	git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath, git };
}

function runCount(dbPath: string): number {
	const db = new Database(dbPath, { readonly: true });
	const total = db.query<{ total: number }, []>('SELECT count(*) AS total FROM runs').get()!.total;
	db.close();
	return total;
}

test('US-014: a colliding parent ref names both refs and the remedy, and creates nothing', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		// A local branch named `feature` blocks every `feature/<story>-<run8>` descendant.
		git(repo, 'branch', 'feature');
		const operatorHead = git(repo, 'rev-parse', 'HEAD');
		const operatorRefs = git(repo, 'for-each-ref', '--format=%(refname)');
		assert.throws(
			() => store.initRun('collision-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false}),
			(error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				assert.match(message, /refs\/heads\/feature/, 'names the colliding ref');
				assert.match(message, /feature\/collision-story-/, 'names the requested run branch');
				assert.match(message, /rename or delete/i, 'names the remedy');
				assert.match(message, /projection/, 'names the alternative workspace model');
				return true;
			},
		);
		assert.equal(git(repo, 'rev-parse', 'HEAD'), operatorHead, 'the operator checkout is untouched');
		assert.equal(git(repo, 'for-each-ref', '--format=%(refname)'), operatorRefs, 'no ref was created or renamed');
		assert.equal(git(repo, 'status', '--porcelain'), '', 'the operator index and worktree are untouched');
		assert.equal(existsSync(join(dir, 'build-worktrees')), false, 'no worktree parent was left behind');
		assert.equal(runCount(dbPath), 0, 'no run row survives the refusal');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-014: a collision on the exact run ref is also named, and a renamed parent lets init succeed', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const story = 'exact-collision';
		const branch = runBranchName('run_00000000', story);
		// The exact run ref cannot be created by the caller (the run id is minted inside init), so the
		// parent form is the realistic collision; verify the helper's naming and then the clean path.
		assert.match(branch, /^feature\/exact-collision-[0-9a-f]{8}$/);
		git(repo, 'branch', 'feature');
		assert.throws(() => store.initRun(story, 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false}), /refs\/heads\/feature/);
		assert.equal(runCount(dbPath), 0);
		// The operator applies the named remedy: rename the blocking ref.
		git(repo, 'branch', '-m', 'feature', 'feature-archive');
		const { runId } = store.initRun(story, 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		assert.equal(git(tree, 'symbolic-ref', '--short', 'HEAD'), runBranchName(runId, story), 'ordinary init succeeds without the collision');
		assert.equal(git(repo, 'branch', '--list', 'feature-archive').length > 0, true, 'the renamed operator branch is preserved');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('US-014: a branch whose name is a prefix of the run branch does not collide', () => {
	const { dir, repo, dbPath, git } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		// `feature-x` is a sibling, not a parent directory of `feature/...`, so it must not block.
		git(repo, 'branch', 'feature-x');
		const { runId } = store.initRun('sibling-story', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, workspaceModel: 'branch' , implementationSpec: false});
		const tree = store.buildWorkspace(runId)!;
		assert.equal(git(tree, 'symbolic-ref', '--short', 'HEAD'), runBranchName(runId, 'sibling-story'));
		assert.equal(git(repo, 'branch', '--list', 'feature-x').length > 0, true);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
