import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BuildTree { source: string; revision: string; path: string }

function git(root: string, ...args: string[]): string {
	return execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
		cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 30000,
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
	}).trim();
}

export function freezeBuildTree(db: string, run: string, source: string): BuildTree {
	const path = join(realpathSync(dirname(db)), 'build-worktrees', run);
	if (!relative(source, path).startsWith('../')) throw new Error('build worktree must be outside the source checkout');
	if (!lstatSync(join(source, '.git')).isDirectory() || realpathSync(git(source, 'rev-parse', '--show-toplevel')) !== source) throw new Error('build requires a Git root');
	return { source, path, revision: git(source, 'rev-parse', '--verify', 'HEAD^{commit}') };
}

function inspect({ source, path, revision }: BuildTree): string {
	const admin = git(path, 'rev-parse', '--absolute-git-dir');
	if (realpathSync(path) !== path || dirname(admin) !== join(source, '.git', 'worktrees') || realpathSync(admin) !== admin ||
		readFileSync(join(admin, 'gitdir'), 'utf8').trim() !== join(path, '.git') || readFileSync(join(admin, 'HEAD'), 'utf8').trim() !== revision ||
		git(path, 'rev-parse', 'HEAD') !== revision) throw new Error('build worktree identity changed');
	return join(admin, 'wave-ready');
}

export function openBuildTree(tree: BuildTree): string {
	const { source, path, revision } = tree;
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	if (realpathSync(parent) !== parent || (lstatSync(parent).mode & 0o077)) throw new Error('unsafe build worktree directory');
	if (!existsSync(path)) {
		git(source, 'worktree', 'add', '--no-checkout', '--detach', path, revision);
		const marker = inspect(tree);
		try {
			git(path, 'read-tree', revision);
			// Checkout filters and hooks must never execute project code on the supervisor.
			execFileSync('python3', ['-I', '-B', fileURLToPath(new URL('../scripts/vm_snapshot.py', import.meta.url)), revision, '--materialize-build'], { cwd: path, timeout: 120000, stdio: 'pipe' });
			writeFileSync(marker, path, { flag: 'wx', mode: 0o600 });
		} catch (error) {
			if (inspect(tree) === marker && !existsSync(marker)) git(source, 'worktree', 'remove', '--force', '--', path);
			throw error;
		}
	}
	if (readFileSync(inspect(tree), 'utf8') !== path) throw new Error('incomplete build worktree');
	return path;
}

export function removeBuildTree(tree: BuildTree): void {
	if (!existsSync(tree.path)) return;
	if (resolve(tree.path) === tree.source || readFileSync(inspect(tree), 'utf8') !== tree.path) throw new Error('unrecognized build worktree');
	git(tree.source, 'worktree', 'remove', '--force', '--', tree.path);
}
