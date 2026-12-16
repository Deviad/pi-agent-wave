import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { freezeBranchTree, openBuildTree, removeBuildTree, runBranchName, waveRunId, type BuildTree } from '../lib/build-worktree.ts';

function git(root: string, ...args: string[]): string {
	return execFileSync('git', ['-c', 'user.name=Operator', '-c', 'user.email=operator@example.test', '-c', 'commit.gpgsign=false', ...args], {
		cwd: root, encoding: 'utf8', stdio: 'pipe',
	}).trim();
}

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'wave-branch-test-')));
	const source = join(root, 'source');
	mkdirSync(source);
	git(source, 'init', '-q', '-b', 'main');
	writeFileSync(join(source, 'tracked.txt'), 'original\n');
	writeFileSync(join(source, '.gitignore'), 'ignored.log\n');
	git(source, 'add', '.');
	git(source, 'commit', '-qm', 'initial');
	return { root, source, db: join(root, 'graph.db') };
}

test('orphaned branch disposal: a vanished worktree still loses its registration and branch', () => {
	const { root, source, db } = fixture();
	try {
		const branch = runBranchName('run_abcdef123456', 'Orphan Story');
		const tree = freezeBranchTree(db, 'run_abcdef123456', source, branch);
		openBuildTree(tree);
		// A dead operator's machine: the worktree directory is gone, the branch and its registration remain.
		rmSync(tree.path, { recursive: true, force: true });
		assert.ok(git(source, 'branch', '--list', branch), 'branch survives the vanished worktree');
		removeBuildTree(tree);
		assert.equal(existsSync(tree.path), false);
		assert.equal(git(source, 'branch', '--list', branch), '', 'orphan branch must be disposable');
		assert.equal(git(source, 'worktree', 'list', '--porcelain').includes(tree.path), false, 'stale registration pruned');
		removeBuildTree(tree); // idempotent second disposal
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('branch baseline adopts dirty and untracked work, excludes ignored files, leaves the operator checkout untouched', () => {
	const { root, source, db } = fixture();
	try {
		writeFileSync(join(source, 'tracked.txt'), 'operator edit\n');
		writeFileSync(join(source, 'new-file.txt'), 'untracked work\n');
		writeFileSync(join(source, 'ignored.log'), 'must not be swept in\n');
		const operatorHead = git(source, 'rev-parse', 'HEAD');
		const branch = runBranchName('run_abcdef123456', 'My Feature Story');
		assert.equal(branch, 'feature/my-feature-story-abcdef12');
		const tree = freezeBranchTree(db, 'run_abcdef123456', source, branch);
		assert.equal(tree.branch, branch);
		assert.equal(git(source, 'rev-parse', 'HEAD'), operatorHead, 'operator HEAD must not move');
		assert.equal(git(source, 'status', '--porcelain').includes('ignored.log'), false);
		assert.ok(git(source, 'status', '--porcelain').includes('tracked.txt'), 'operator dirty state stays dirty in their checkout');
		const message = git(source, 'log', '-1', '--format=%B', branch);
		assert.equal(waveRunId(message), 'run_abcdef123456');
		assert.equal(git(source, 'rev-parse', `${branch}^`), operatorHead, 'baseline parent is the operator HEAD');
		assert.equal(git(source, 'show', `${branch}:tracked.txt`), 'operator edit');
		assert.equal(git(source, 'show', `${branch}:new-file.txt`), 'untracked work');
		assert.throws(() => git(source, 'show', `${branch}:ignored.log`));
		const path = openBuildTree(tree);
		assert.equal(readFileSync(join(path, 'tracked.txt'), 'utf8'), 'operator edit\n');
		assert.equal(readFileSync(join(path, 'new-file.txt'), 'utf8'), 'untracked work\n');
		assert.equal(existsSync(join(path, 'ignored.log')), false);
		assert.equal(git(path, 'status', '--porcelain'), '', 'VM source tree is clean');
		assert.equal(git(path, 'symbolic-ref', 'HEAD'), `refs/heads/${branch}`);
		removeBuildTree(tree);
		assert.equal(existsSync(path), false);
		assert.equal(git(source, 'branch', '--list', branch), '', 'run branch removed on disposal');
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('acceptance commits carry permanent trailers and recovery is idempotent on the candidate trailer', () => {
	const { root, source, db } = fixture();
	try {
		const run = 'run_999988887777';
		const branch = runBranchName(run, undefined);
		const tree = freezeBranchTree(db, run, source, branch);
		const path = openBuildTree(tree);
		const commitAcceptance = (candidate: string, attempt: string, file: string, text: string) => {
			// Recovery rule: a commit carrying the candidate's trailer exists -> applied.
			const existing = git(path, 'log', '--format=%H%x00%B%x00', '--grep', `Wave-Candidate: ${candidate}`, branch);
			for (const record of existing.split('\0\0')) {
				if (!record.trim()) continue;
				const [hash, body] = record.split('\0');
				if (body.includes(`Wave-Candidate: ${candidate}`)) return hash;
			}
			writeFileSync(join(path, file), text);
			git(path, 'add', '--', file);
			git(path, 'commit', '-qm', `accept ${candidate}`, '-m', `Wave-Run: ${run}`, '-m', `Wave-Candidate: ${candidate}`, '-m', `Wave-Attempt: ${attempt}`);
			return git(path, 'rev-parse', 'HEAD');
		};
		const first = commitAcceptance('cand-1', 'attempt-1', 'a.txt', 'one\n');
		const tipAfterFirst = git(path, 'rev-parse', branch);
		// A killed mid-commit run reconciles: the same candidate recovers to the same commit.
		assert.equal(commitAcceptance('cand-1', 'attempt-1', 'a.txt', 'one\n'), first);
		assert.equal(git(path, 'rev-parse', branch), tipAfterFirst, 'no duplicate commit on restart');
		const second = commitAcceptance('cand-2', 'attempt-2', 'b.txt', 'two\n');
		assert.notEqual(second, first);
		const body = git(path, 'log', '-1', '--format=%B', second);
		assert.ok(body.includes(`Wave-Run: ${run}`));
		assert.ok(body.includes('Wave-Candidate: cand-2'));
		assert.ok(body.includes('Wave-Attempt: attempt-2'));
		assert.equal(git(path, 'status', '--porcelain'), '', 'nothing left uncommitted after acceptance');
		// The frozen baseline stays an ancestor; inspect accepts the advanced tip.
		assert.equal(openBuildTree(tree), path);
		removeBuildTree(tree);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('US-001: tracked files survive an ignore rule; a real deletion stays deleted; an ignored untracked sibling stays out', () => {
	const { root, source, db } = fixture();
	try {
		// Force-tracked files under an ignored directory: an empty private index would drop them from B.
		mkdirSync(join(source, 'gen'));
		writeFileSync(join(source, '.gitignore'), 'ignored.log\ngen/\n');
		writeFileSync(join(source, 'gen/keep.txt'), 'generated but tracked\n');
		writeFileSync(join(source, 'gen/gone.txt'), 'will be deleted\n');
		git(source, 'add', '-f', '--', 'gen/keep.txt', 'gen/gone.txt');
		git(source, 'add', '--', '.gitignore');
		git(source, 'commit', '-qm', 'force-track generated output');
		writeFileSync(join(source, 'gen/keep.txt'), 'operator edit to tracked output\n');
		rmSync(join(source, 'gen/gone.txt'));
		writeFileSync(join(source, 'gen/scratch.log'), 'ignored untracked sibling\n');
		const branch = runBranchName('run_000011112222', 'tracked ignored');
		const tree = freezeBranchTree(db, 'run_000011112222', source, branch);
		assert.equal(git(source, 'show', `${branch}:gen/keep.txt`), 'operator edit to tracked output', 'edited tracked-ignored bytes are in B');
		assert.throws(() => git(source, 'show', `${branch}:gen/gone.txt`), 'a genuinely deleted tracked file stays deleted in B');
		assert.throws(() => git(source, 'show', `${branch}:gen/scratch.log`), 'an ignored untracked sibling stays out of B');
		assert.equal(git(source, 'show', `${branch}:tracked.txt`), 'original', 'an untouched tracked file keeps its bytes');
		const path = openBuildTree(tree);
		assert.equal(readFileSync(join(path, 'gen/keep.txt'), 'utf8'), 'operator edit to tracked output\n', 'VM source carries the tracked output');
		assert.equal(existsSync(join(path, 'gen/gone.txt')), false);
		assert.equal(existsSync(join(path, 'gen/scratch.log')), false);
		assert.equal(git(path, 'status', '--porcelain'), '', 'VM source tree is clean');
		removeBuildTree(tree);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('US-001: a sparse checkout is refused before any baseline, ref or registration exists', () => {
	const { root, source, db } = fixture();
	try {
		mkdirSync(join(source, 'docs'));
		writeFileSync(join(source, 'docs/a.md'), 'excluded by the cone\n');
		git(source, 'add', '.');
		git(source, 'commit', '-qm', 'docs');
		git(source, 'sparse-checkout', 'set', '--cone', 'src');
		assert.equal(existsSync(join(source, 'docs/a.md')), false, 'the fixture really is sparse');
		const branch = runBranchName('run_000033334444', 'sparse');
		const head = git(source, 'rev-parse', 'HEAD');
		const indexBefore = readFileSync(join(source, '.git/index'));
		assert.throws(() => freezeBranchTree(db, 'run_000033334444', source, branch), /sparse|skip-worktree/i, 'the unsupported condition is named');
		assert.equal(git(source, 'branch', '--list', branch), '', 'no run ref is left behind');
		assert.equal(git(source, 'worktree', 'list', '--porcelain').includes('build-worktrees'), false, 'no registered worktree is left behind');
		assert.equal(git(source, 'rev-parse', 'HEAD'), head);
		assert.ok(readFileSync(join(source, '.git/index')).equals(indexBefore), 'the operator index is untouched');
		assert.equal(existsSync(join(source, 'docs/a.md')), false, 'no source change remains');
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('US-001: init leaves HEAD, index bytes and both staged and unstaged working files untouched', () => {
	const { root, source, db } = fixture();
	try {
		writeFileSync(join(source, 'staged.txt'), 'staged content\n');
		git(source, 'add', '--', 'staged.txt');
		writeFileSync(join(source, 'staged.txt'), 'staged then edited\n');
		writeFileSync(join(source, 'tracked.txt'), 'unstaged edit\n');
		const head = git(source, 'rev-parse', 'HEAD');
		const indexBefore = readFileSync(join(source, '.git/index'));
		const statusBefore = git(source, 'status', '--porcelain', '--untracked-files=all');
		const tree = freezeBranchTree(db, 'run_000055556666', source, runBranchName('run_000055556666', 'untouched'));
		assert.equal(git(source, 'rev-parse', 'HEAD'), head);
		assert.ok(readFileSync(join(source, '.git/index')).equals(indexBefore), 'index bytes identical');
		assert.equal(git(source, 'status', '--porcelain', '--untracked-files=all'), statusBefore);
		assert.equal(readFileSync(join(source, 'staged.txt'), 'utf8'), 'staged then edited\n');
		assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'unstaged edit\n');
		assert.equal(git(source, 'show', `${tree.branch}:staged.txt`), 'staged then edited', 'B adopts the working copy, not the staged one');
		removeBuildTree(tree);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

/** A temporary HOME outside the repository, restored afterwards: personal Git rules are operator state. */
function withHome<T>(home: string, body: () => T): T {
	const previous = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
	process.env.HOME = home;
	delete process.env.XDG_CONFIG_HOME;
	try { return body(); } finally {
		if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME;
		if (previous.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous.XDG_CONFIG_HOME;
	}
}

function personalHome(root: string, rules: string, explicit: boolean): string {
	const home = join(root, 'home');
	mkdirSync(home, { recursive: true });
	const file = explicit ? join(home, 'personal-ignore') : join(home, '.config', 'git', 'ignore');
	mkdirSync(join(file, '..'), { recursive: true });
	writeFileSync(file, rules);
	if (explicit) execFileSync('git', ['config', '--global', 'core.excludesFile', file], { env: { ...process.env, HOME: home }, stdio: 'pipe' });
	return home;
}

for (const explicit of [true, false]) {
	test(`US-002: personal excludes (${explicit ? 'explicit core.excludesFile' : 'default XDG path'}) keep a private file out of B and the VM source`, () => {
		const { root, source, db } = fixture();
		try {
			const home = personalHome(root, '.env.local\n', explicit);
			writeFileSync(join(source, '.env.local'), 'SECRET-DO-NOT-LEAK\n');
			writeFileSync(join(source, 'neighbor.txt'), 'public neighbor\n');
			withHome(home, () => {
				assert.equal(git(source, 'status', '--porcelain', '--untracked-files=all').includes('.env.local'), false, 'ordinary Git ignores it under this HOME');
				const branch = runBranchName('run_000077778888', 'personal excludes');
				const tree = freezeBranchTree(db, 'run_000077778888', source, branch);
				assert.throws(() => git(source, 'show', `${branch}:.env.local`), 'the private file never enters the baseline');
				assert.equal(git(source, 'show', `${branch}:neighbor.txt`), 'public neighbor', 'a nonignored neighbor is present');
				assert.equal(git(source, 'log', '--all', '--format=%H', '-S', 'SECRET-DO-NOT-LEAK'), '', 'no commit anywhere carries the secret bytes');
				const path = openBuildTree(tree);
				assert.equal(existsSync(join(path, '.env.local')), false, 'the worker input never holds the private file');
				assert.equal(readFileSync(join(path, 'neighbor.txt'), 'utf8'), 'public neighbor\n');
				removeBuildTree(tree);
			});
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
}

test('US-002: an unreadable or missing configured excludes file fails closed; an absent default does not', () => {
	const { root, source, db } = fixture();
	try {
		const home = join(root, 'home');
		mkdirSync(home, { recursive: true });
		withHome(home, () => {
			const branch = runBranchName('run_000099990000', 'excludes errors');
			// A configured path that cannot be read is an error, not an empty rule set.
			execFileSync('git', ['config', '--global', 'core.excludesFile', join(home, 'absent-rules')], { env: { ...process.env, HOME: home }, stdio: 'pipe' });
			assert.throws(() => freezeBranchTree(db, 'run_000099990000', source, branch), /excludes/i, 'a failed lookup is named');
			assert.equal(git(source, 'branch', '--list', branch), '', 'no ref survives the refusal');
			// Unset optional default rules are not a failure.
			execFileSync('git', ['config', '--global', '--unset', 'core.excludesFile'], { env: { ...process.env, HOME: home }, stdio: 'pipe' });
			const tree = freezeBranchTree(db, 'run_000099990000', source, branch);
			removeBuildTree(tree);
		});
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('US-002: an active filter is refused by path and reason before any blob, ref or worktree exists', () => {
	const { root, source, db } = fixture();
	try {
		const sentinel = join(root, 'filter-ran');
		const program = join(root, 'sentinel-filter.sh');
		writeFileSync(program, `#!/bin/sh\nprintf ran > ${JSON.stringify(sentinel)}\ncat\n`, { mode: 0o755 });
		git(source, 'config', 'filter.sentinel.clean', program);
		git(source, 'config', 'filter.sentinel.smudge', program);
		writeFileSync(join(source, '.gitattributes'), '*.txt filter=sentinel\n');
		writeFileSync(join(source, 'hook-ran-marker'), '');
		const hook = join(source, '.git', 'hooks', 'post-checkout');
		writeFileSync(hook, `#!/bin/sh\nprintf ran > ${JSON.stringify(join(root, 'hook-ran'))}\n`, { mode: 0o755 });
		const branch = runBranchName('run_0000aaaabbbb', 'filter refusal');
		const head = git(source, 'rev-parse', 'HEAD');
		const indexBefore = readFileSync(join(source, '.git/index'));
		let message = '';
		assert.throws(() => freezeBranchTree(db, 'run_0000aaaabbbb', source, branch), (error: Error) => { message = error.message; return true; });
		assert.match(message, /filter/i);
		assert.match(message, /sentinel/);
		assert.match(message, /\.txt|tracked\.txt/);
		assert.equal(existsSync(sentinel), false, 'the sentinel filter program never ran');
		assert.equal(existsSync(join(root, 'hook-ran')), false, 'the sentinel hook never ran');
		assert.equal(git(source, 'branch', '--list', branch), '', 'no ref survives');
		assert.equal(git(source, 'worktree', 'list', '--porcelain').includes('build-worktrees'), false, 'no worktree survives');
		assert.equal(git(source, 'rev-parse', 'HEAD'), head);
		assert.ok(readFileSync(join(source, '.git/index')).equals(indexBefore), 'the operator index is untouched');
		assert.equal(git(source, 'status', '--porcelain', '--untracked-files=all').includes('hook-ran-marker'), true, 'the working tree is unchanged');
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('US-002: a dirty attribute change that activates a filter is refused', () => {
	const { root, source, db } = fixture();
	try {
		writeFileSync(join(source, '.gitattributes'), '# no filters yet\n');
		git(source, 'add', '.gitattributes');
		git(source, 'commit', '-qm', 'harmless attributes');
		const program = join(root, 'dirty-filter.sh');
		writeFileSync(program, '#!/bin/sh\ncat\n', { mode: 0o755 });
		git(source, 'config', 'filter.dirty.clean', program);
		writeFileSync(join(source, '.gitattributes'), '*.txt filter=dirty\n'); // uncommitted activation
		const branch = runBranchName('run_0000bbbbcccc', 'dirty attributes');
		assert.throws(() => freezeBranchTree(db, 'run_0000bbbbcccc', source, branch), /filter dirty/);
		assert.equal(git(source, 'branch', '--list', branch), '');
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('US-002: a filter defined only in the pinned tree is still refused', () => {
	const { root, source, db } = fixture();
	try {
		const program = join(root, 'pinned-filter.sh');
		writeFileSync(program, '#!/bin/sh\ncat\n', { mode: 0o755 });
		git(source, 'config', 'filter.pinned.clean', program);
		writeFileSync(join(source, '.gitattributes'), '*.txt filter=pinned\n');
		git(source, 'add', '.gitattributes');
		git(source, 'commit', '-qm', 'attributes in the pinned tree');
		rmSync(join(source, '.gitattributes')); // the working copy no longer declares it
		const branch = runBranchName('run_0000ccccdddd', 'pinned attributes');
		assert.throws(() => freezeBranchTree(db, 'run_0000ccccdddd', source, branch), /filter.*pinned|pinned.*filter/i);
		assert.equal(git(source, 'branch', '--list', branch), '');
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('US-002: a tracked file matching a personal ignore rule still reaches the baseline (US-001 interaction)', () => {
	const { root, source, db } = fixture();
	try {
		const home = personalHome(root, 'tracked.txt\n', true);
		writeFileSync(join(source, 'tracked.txt'), 'operator edit to a personally ignored tracked file\n');
		withHome(home, () => {
			const branch = runBranchName('run_0000eeeeffff', 'tracked personal');
			const tree = freezeBranchTree(db, 'run_0000eeeeffff', source, branch);
			assert.equal(git(source, 'show', `${branch}:tracked.txt`), 'operator edit to a personally ignored tracked file', 'personal rules never drop a tracked file');
			const path = openBuildTree(tree);
			assert.equal(readFileSync(join(path, 'tracked.txt'), 'utf8'), 'operator edit to a personally ignored tracked file\n');
			removeBuildTree(tree);
		});
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('branch-mode identity refuses a moved or renamed ref', () => {
	const { root, source, db } = fixture();
	try {
		const run = 'run_111122223333';
		const branch = runBranchName(run, 'guard');
		const tree = freezeBranchTree(db, run, source, branch);
		const path = openBuildTree(tree);
		git(path, 'checkout', '-q', '--detach');
		assert.throws(() => openBuildTree(tree), /build worktree identity changed/);
		git(path, 'checkout', '-q', branch);
		git(source, 'branch', '-m', branch, `${branch}-renamed`);
		assert.throws(() => openBuildTree(tree), /build worktree identity changed/);
		git(source, 'branch', '-m', `${branch}-renamed`, branch);
		assert.equal(openBuildTree(tree), path);
		// A tip that no longer contains the frozen baseline is refused.
		const orphan = git(source, 'commit-tree', git(source, 'rev-parse', `${branch}^{tree}`), '-m', 'orphan');
		git(source, 'update-ref', `refs/heads/${branch}`, orphan);
		assert.throws(() => openBuildTree(tree), /build worktree identity changed/);
		removeBuildTree({ ...tree, revision: orphan } as BuildTree);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
