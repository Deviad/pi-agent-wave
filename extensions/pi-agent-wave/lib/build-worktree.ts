import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guestPathSupported } from './runtime-staging.ts';

/**
 * For branch runs `revision` is B, the baseline commit, and `sourceRevision` is S, the source commit
 * it was built on. `sourceRef` is R, the operator's full source branch ref frozen with it:
 * publication may only ever move R, never whatever is checked out later.
 * Historical branch definitions predate `sourceRef`; they stay readable and cannot publish.
 */
export interface BuildTree { source: string; revision: string; path: string; branch?: string; sourceRef?: string; sourceRevision?: string }

// Branch-model runs (tasks/handoff-feature-branch-workspaces.md): one
// feature/<slug> or hotfix/<slug> branch per run, journal-owned; guests never
// see it. The slug is a local convenience, disambiguated with the short run id
// on collision, not a global-uniqueness guarantee.
export function runBranchName(run: string, story: string | undefined, kind: 'feature' | 'hotfix' = 'feature'): string {
	const slug = (story ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
	return `${kind}/${slug || 'run'}-${run.replace(/^run_/, '').slice(0, 8)}`;
}

export function waveRunId(commitMessage: string): string | null {
	const match = /^Wave-Run: (.+)$/m.exec(commitMessage);
	return match ? match[1] : null;
}

/**
 * Git stores refs as a directory tree, so a branch named `feature` blocks every `feature/...`
 * descendant and vice versa. Name both refs and the remedy instead of surfacing a raw lock error,
 * and refuse before any ref, worktree or run exists (US-014).
 */
function assertRunBranchAvailable(source: string, branch: string): void {
	const wanted = `refs/heads/${branch}`;
	const refs = git(source, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').filter(Boolean);
	const remedy = 'rename or delete the blocking branch, or use the projection workspace model';
	if (refs.includes(wanted)) throw new Error(`run branch ${branch} already exists as ${wanted}; ${remedy}`);
	const parent = refs.find(ref => wanted.startsWith(`${ref}/`));
	if (parent) throw new Error(`cannot create run branch ${branch}: ${parent} exists, so Git cannot create ${wanted} beneath it; ${remedy}`);
	const child = refs.find(ref => ref.startsWith(`${wanted}/`));
	if (child) throw new Error(`cannot create run branch ${branch}: ${child} already exists beneath ${wanted}; ${remedy}`);
}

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

// Branch-model init (US-001): commit the operator's whole working state (HEAD +
// dirty + untracked-nonignored) as the baseline on the run branch. A temporary
// index keeps the operator's checkout, index and HEAD untouched; ignored files
// are not swept in. The baseline carries a permanent Wave-Run trailer and its
// parent is the source HEAD.
export function freezeBranchTree(db: string, run: string, source: string, branch: string): BuildTree {
	const frozen = freezeBuildTree(db, run, source);
	if (!/^(feature|hotfix)\/[a-z0-9][a-z0-9-]*$/.test(branch)) throw new Error('invalid run branch name');
	const sourceRef = symbolicSourceRef(source);
	refusePartialCheckout(source);
	refuseActiveFilters(source, frozen.revision);
	const excludes = personalExcludes(source);
	const staging = excludes === null ? [] : ['-c', `core.excludesFile=${excludes}`];
	const index = `${frozen.path}.baseline-index`;
	mkdirSync(dirname(index), { recursive: true, mode: 0o700 });
	const env = {
		GIT_INDEX_FILE: index, GIT_DIR: join(source, '.git'),
		GIT_AUTHOR_NAME: 'pi-agent-wave', GIT_AUTHOR_EMAIL: 'wave@localhost',
		GIT_COMMITTER_NAME: 'pi-agent-wave', GIT_COMMITTER_EMAIL: 'wave@localhost',
	};
	let frozenOk = false;
	try {
		// Seed the private index from the pinned source commit: a tracked file that an ignore rule
		// also matches must survive the baseline, and `add --all` alone would drop it (H2).
		gitEnv(source, env, staging, 'read-tree', frozen.revision);
		gitEnv(source, env, staging, 'add', '--all', '--', '.');
		const tree = gitEnv(source, env, staging, 'write-tree');
		// Refuse a tracked path the guest cannot represent before any branch exists (US-011). The
		// worktree is materialized lazily, so this refusal leaves no branch and no checkout behind.
		for (const path of git(source, 'ls-tree', '-r', '--name-only', '-z', tree).split('\0').filter(Boolean)) {
			if (!guestPathSupported(path)) throw new Error(`unsupported guest path ${JSON.stringify(path)}: the guest grammar accepts only [A-Za-z0-9_.-] path segments, so this tracked file cannot be adopted into a branch baseline; rename it or use the projection workspace model`);
		}
		assertRunBranchAvailable(source, branch);
		const commit = gitEnv(source, env, staging, 'commit-tree', tree, '-p', frozen.revision, '-m', `Wave baseline for run ${run}`, '-m', `Wave-Run: ${run}`);
		git(source, 'branch', '--', branch, commit);
		frozenOk = true;
		return { source, path: frozen.path, revision: commit, branch, sourceRef, sourceRevision: frozen.revision };
	} finally {
		if (existsSync(index)) rmSync(index);
		// A refusal must not leave the worktree parent behind (US-011). It is removed only while
		// empty, so a concurrent run's materialized worktree is never touched.
		if (!frozenOk) { try { rmdirSync(dirname(index)); } catch { /* another run owns this parent */ } }
	}
}

/** The operator's checked-out branch as a full ref; a detached source cannot be a publication target. */
function symbolicSourceRef(source: string): string {
	let ref = '';
	try { ref = git(source, 'symbolic-ref', '-q', 'HEAD'); } catch { ref = ''; }
	if (!ref.startsWith('refs/heads/')) throw new Error('branch baseline requires a checked-out source branch: a detached HEAD has no publication target');
	return ref;
}

/**
 * A partial checkout hides tracked entries from the working tree, so a whole-tree baseline would
 * record their absence as a deletion. Refuse before any ref, index or worktree exists (US-001).
 * Both reads are metadata only: neither runs a filter, hook or checkout.
 */
function refusePartialCheckout(source: string): void {
	for (const key of ['core.sparseCheckout', 'core.sparseCheckoutCone']) {
		let value = '';
		try { value = git(source, 'config', '--bool', key); } catch { value = ''; } // unset is not a failure
		if (value === 'true') throw new Error(`branch baseline refuses a sparse checkout (${key}=true): tracked files absent from the working tree cannot be baselined`);
	}
	const skip = git(source, 'ls-files', '-v', '-z').split('\0').filter(entry => entry.startsWith('S '));
	if (skip.length) throw new Error(`branch baseline refuses skip-worktree entries (for example ${skip[0].slice(2)}): their working state is unknown`);
}

/**
 * The operator's effective personal excludes file, resolved as data before the environment is
 * sanitized (US-002). Only this one setting is carried into staging: never the whole global config.
 * An unset optional default is not an error; a configured file that cannot be read is.
 */
function personalExcludes(source: string): string | null {
	let configured: string | null = null;
	try {
		configured = execFileSync('git', ['-C', source, 'config', '--path', '--get', 'core.excludesFile'], { encoding: 'utf8', stdio: 'pipe', timeout: 10_000 }).trim() || null;
	} catch (error) {
		// Git exits 1 for an unset key; any other status is a failed lookup and must fail closed.
		if ((error as { status?: number }).status !== 1) throw new Error(`personal excludes lookup failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (configured !== null) {
		try { accessSync(configured, constants.R_OK); } catch { throw new Error(`configured personal excludes file ${configured} cannot be read; refusing to snapshot without the operator's ignore rules`); }
		return configured;
	}
	const configHome = process.env.XDG_CONFIG_HOME || (process.env.HOME ? join(process.env.HOME, '.config') : null);
	if (configHome === null) return null;
	const fallback = join(configHome, 'git', 'ignore');
	if (!existsSync(fallback)) return null;
	try { accessSync(fallback, constants.R_OK); } catch { throw new Error(`personal excludes file ${fallback} cannot be read; refusing to snapshot without the operator's ignore rules`); }
	return fallback;
}

/** Filter drivers the operator has actually configured, read as data; `git config` runs no program. */
function configuredFilterDrivers(source: string): Set<string> {
	let listing = '';
	try {
		listing = execFileSync('git', ['-C', source, 'config', '--get-regexp', '^filter\\.'], { encoding: 'utf8', stdio: 'pipe', timeout: 10_000 });
	} catch (error) {
		if ((error as { status?: number }).status !== 1) throw new Error(`filter configuration lookup failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	const drivers = new Set<string>();
	for (const line of listing.split('\n')) {
		const match = /^filter\.(.+)\.(clean|smudge|process|required)\s/.exec(line);
		if (match) drivers.add(match[1]);
	}
	return drivers;
}

function filterNamesIn(attributes: string): string[] {
	const names: string[] = [];
	for (const line of attributes.split('\n')) {
		if (line.startsWith('#') || !line.trim()) continue;
		for (const token of line.trim().split(/\s+/).slice(1)) {
			if (token.startsWith('filter=')) names.push(token.slice('filter='.length));
			else if (token === 'filter') names.push('');
		}
	}
	return names;
}

/**
 * A clean/smudge/process filter would execute operator or project code while Wave snapshots, and
 * could replace a file's bytes with a pointer (LFS). Refuse before any blob, ref or worktree exists,
 * naming the path and the driver. Attributes are checked in the working tree (including dirty
 * changes) and in the pinned tree, so deleting `.gitattributes` cannot hide a declared filter.
 */
function refuseActiveFilters(source: string, revision: string): void {
	const drivers = configuredFilterDrivers(source);
	const active = (name: string): boolean => name !== '' && name !== 'unspecified' && name !== 'unset' && (drivers.has(name) || name === 'lfs');
	const paths = [...git(source, 'ls-files', '-z').split('\0'), ...git(source, 'ls-files', '--others', '--exclude-standard', '-z').split('\0')].filter(Boolean);
	if (paths.length) {
		const answer = execFileSync('git', ['-C', source, 'check-attr', 'filter', '-z', '--stdin'], { input: `${paths.join('\0')}\0`, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 }).split('\0');
		for (let index = 0; index + 2 < answer.length; index += 3) {
			const [path, , value] = answer.slice(index, index + 3);
			if (active(value)) throw new Error(`branch baseline refuses active Git filter ${value} on ${path}: snapshot creation must not run a filter program`);
		}
	}
	for (const file of git(source, 'ls-tree', '-r', '--name-only', '-z', revision).split('\0').filter(name => name === '.gitattributes' || name.endsWith('/.gitattributes'))) {
		for (const name of filterNamesIn(git(source, 'cat-file', 'blob', `${revision}:${file}`))) {
			if (active(name)) throw new Error(`branch baseline refuses active Git filter ${name} declared in pinned ${file}: snapshot creation must not run a filter program`);
		}
	}
}

function gitEnv(root: string, extra: NodeJS.ProcessEnv, config: readonly string[], ...args: string[]): string {
	return execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...config, ...args], {
		cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 120000,
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', ...extra },
	}).trim();
}

function inspect({ source, path, revision, branch }: BuildTree): string {
	const admin = git(path, 'rev-parse', '--absolute-git-dir');
	const headFile = readFileSync(join(admin, 'HEAD'), 'utf8').trim();
	// Projection mode pins the detached HEAD byte-exactly; branch mode pins the
	// ref and requires the frozen baseline to remain an ancestor of the tip,
	// because acceptance commits advance the tip after init.
	let headOk: boolean;
	if (branch === undefined) headOk = headFile === revision && git(path, 'rev-parse', 'HEAD') === revision;
	else {
		headOk = headFile === `ref: refs/heads/${branch}`;
		if (headOk) {
			try { git(path, 'merge-base', '--is-ancestor', revision, 'HEAD'); } catch { headOk = false; }
		}
	}
	if (realpathSync(path) !== path || dirname(admin) !== join(source, '.git', 'worktrees') || realpathSync(admin) !== admin ||
		readFileSync(join(admin, 'gitdir'), 'utf8').trim() !== join(path, '.git') || !headOk) throw new Error('build worktree identity changed');
	return join(admin, 'wave-ready');
}

export function openBuildTree(tree: BuildTree): string {
	const { source, path, revision, branch } = tree;
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	if (realpathSync(parent) !== parent || (lstatSync(parent).mode & 0o077)) throw new Error('unsafe build worktree directory');
	if (!existsSync(path)) {
		if (branch === undefined) git(source, 'worktree', 'add', '--no-checkout', '--detach', path, revision);
		else git(source, 'worktree', 'add', '--no-checkout', path, branch);
		const marker = inspect(tree);
		try {
			// Branch mode materializes the current tip (the baseline on first
			// creation, the latest accepted commit on recreation).
			const base = branch === undefined ? revision : git(path, 'rev-parse', 'HEAD');
			git(path, 'read-tree', base);
			// Checkout filters and hooks must never execute project code on the supervisor.
			execFileSync('python3', ['-I', '-B', fileURLToPath(new URL('../scripts/vm_snapshot.py', import.meta.url)), base, '--materialize-build'], { cwd: path, timeout: 120000, stdio: 'pipe' });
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
	if (existsSync(tree.path)) {
		if (resolve(tree.path) === tree.source || readFileSync(inspect(tree), 'utf8') !== tree.path) throw new Error('unrecognized build worktree');
		git(tree.source, 'worktree', 'remove', '--force', '--', tree.path);
	}
	if (tree.branch !== undefined) {
		// A vanished worktree (dead operator) still leaves a stale registration and the
		// run-owned branch; both are disposable by the frozen tree identity, and the
		// disposal is verified absent rather than assumed from the commands' exit codes.
		git(tree.source, 'worktree', 'prune');
		if (git(tree.source, 'branch', '--list', tree.branch)) git(tree.source, 'branch', '-D', '--', tree.branch);
		if (existsSync(tree.path) || git(tree.source, 'branch', '--list', tree.branch) || git(tree.source, 'worktree', 'list', '--porcelain').includes(tree.path)) throw new Error('build worktree disposal incomplete');
	}
}

// Branch-mode acceptance (US-001): the journal's applied delta becomes one
// commit with permanent provenance trailers. Recovery is idempotent on the
// candidate trailer: a commit carrying it exists -> applied; otherwise the
// applied delta is committed. Acceptance never rewrites an existing commit.
export function commitBranchAcceptance(tree: BuildTree, run: string, candidateId: string, attemptKey: string, changes: readonly ApprovedChange[]): string {
	if (tree.branch === undefined) throw new Error('acceptance commit requires a branch-model tree');
	const path = openBuildTree(tree);
	// One writer at a time owns the private index and the branch ref. VM dispatch is untouched: this
	// lock is taken only for the Git mutation, never around a worker (US-008).
	return withAcceptanceLock(path, () => proveOrCommitAcceptance(tree, path, run, candidateId, attemptKey, changes));
}

/** True when a proved acceptance commit is still reachable from the branch tip. */
/** The Git identity a branch publication was authorized by and actually fast-forwarded (US-012). */
export interface PublishedBranchProof { sourceRef: string; tip: string; branch: string }

/**
 * Re-derive a recorded publication from Git on every read: the run branch still names the published
 * tip, the frozen source ref still contains that tip (the operator may have moved on), and the tip
 * still descends from the frozen source revision. A failed lookup is never success, so a replaced
 * ref, a rewritten commit or an inaccessible repository revokes the proof instead of confirming it.
 */
export function publicationProofValid(tree: BuildTree, proof: PublishedBranchProof): boolean {
	if (tree.branch === undefined || tree.branch !== proof.branch || tree.sourceRef !== proof.sourceRef) return false;
	try {
		if (git(tree.source, 'rev-parse', '--verify', `refs/heads/${proof.branch}`).trim() !== proof.tip) return false;
		git(tree.source, 'merge-base', '--is-ancestor', proof.tip, proof.sourceRef);
		if (tree.sourceRevision !== undefined) git(tree.source, 'merge-base', '--is-ancestor', tree.sourceRevision, proof.tip);
		return true;
	} catch { return false; }
}

export function acceptanceCommitReachable(tree: BuildTree, commit: string): boolean {
	if (tree.branch === undefined) return false;
	try {
		git(tree.path, 'merge-base', '--is-ancestor', commit, `refs/heads/${tree.branch}`);
		return true;
	} catch { return false; }
}

const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const holderAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; } };

/**
 * Exclusive use of the branch's private acceptance state. A lock left by a dead process is reclaimed;
 * a live holder is waited for, and a holder that never releases is an error, never a silent takeover.
 */
function withAcceptanceLock<T>(path: string, run: () => T): T {
	const lock = join(git(path, 'rev-parse', '--absolute-git-dir'), 'wave-acceptance.lock');
	const deadline = Date.now() + 30_000;
	for (;;) {
		try {
			const fd = openSync(lock, 'wx');
			try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			let holder = 0;
			try { holder = Number(readFileSync(lock, 'utf8').trim()); } catch { continue; }
			if (Number.isInteger(holder) && holder > 0 && !holderAlive(holder)) { rmSync(lock, { force: true }); continue; }
			if (Date.now() > deadline) throw new Error(`branch acceptance is locked by another integration: ${lock}`);
			pause(25);
		}
	}
	try { return run(); } finally { rmSync(lock, { force: true }); }
}

function proveOrCommitAcceptance(tree: BuildTree, path: string, run: string, candidateId: string, attemptKey: string, changes: readonly ApprovedChange[]): string {
	// Recovery recognizes only a commit whose own trailer block names this run, candidate and attempt;
	// quoted text in a body is never authority (US-004). Its delta must also be the approved one, and
	// two commits claiming one identity prove nothing (US-008).
	const matches = acceptanceCommits(path, run, candidateId, attemptKey);
	if (matches.length > 1) throw new Error(`duplicate acceptance proof for candidate ${candidateId}: ${matches.length} commits claim its identity`);
	if (matches.length === 1) {
		verifyAcceptanceDelta(path, matches[0]!, changes);
		return matches[0]!;
	}
	const tip = git(path, 'rev-parse', 'HEAD');
	// An answer-only delta carries no approved output, so there is nothing to commit (US-007).
	if (!changes.length) return tip;
	// Every approved output is checked against the worktree before any Git write: a missing or
	// different file blocks the acceptance and leaves the worktree exactly as found.
	for (const change of changes) {
		if (change.path.startsWith('/') || change.path.split('/').includes('..')) throw new Error(`approved output escapes the branch worktree: ${change.path}`);
		const target = join(path, change.path);
		if (change.after === null) {
			if (existsSync(target)) throw new Error(`approved deletion is still present in the branch worktree: ${change.path}`);
			continue;
		}
		let bytes: Buffer;
		try { bytes = readFileSync(target); } catch { throw new Error(`approved output is missing from the branch worktree: ${change.path}`); }
		if (createHash('sha256').update(bytes).digest('hex') !== change.after.sha256) throw new Error(`approved output differs from the applied manifest: ${change.path}`);
	}
	// A private index seeded from the tip: only approved paths enter it, so unrelated worktree
	// state — scratch, another candidate's edits — can never ride along, and ignored outputs are
	// staged by explicit path rather than by `add --all`, which skips them (US-007).
	const index = join(git(path, 'rev-parse', '--absolute-git-dir'), 'wave-acceptance-index');
	const identity = {
		GIT_AUTHOR_NAME: 'pi-agent-wave', GIT_AUTHOR_EMAIL: 'wave@localhost',
		GIT_COMMITTER_NAME: 'pi-agent-wave', GIT_COMMITTER_EMAIL: 'wave@localhost',
	};
	try {
		gitEnv(path, { ...identity, GIT_INDEX_FILE: index }, [], 'read-tree', tip);
		for (const change of changes) {
			if (change.after === null) {
				gitEnv(path, { GIT_INDEX_FILE: index }, [], 'update-index', '--force-remove', '--', change.path);
				continue;
			}
			const oid = git(path, 'hash-object', '-w', '--no-filters', '--', join(path, change.path));
			const mode = change.mode & 0o111 ? '100755' : '100644';
			gitEnv(path, { GIT_INDEX_FILE: index }, [], 'update-index', '--add', '--cacheinfo', `${mode},${oid},${change.path}`);
		}
		const written = gitEnv(path, { GIT_INDEX_FILE: index }, [], 'write-tree');
		// commit-tree, never `commit`: no hooks, no signer, and no dependence on the worktree index.
		const commit = gitEnv(path, identity, ['-c', 'commit.gpgsign=false'], 'commit-tree', written, '-p', tip,
			'-m', `Wave acceptance ${candidateId}`,
			// One final paragraph: Git's trailer parser reads only the last paragraph, so splitting these
			// across -m flags would leave all but the last outside the trailer block.
			'-m', `Wave-Run: ${run}\nWave-Candidate: ${candidateId}\nWave-Attempt: ${attemptKey}`);
		gitEnv(path, {}, [], 'update-ref', `refs/heads/${tree.branch}`, commit, tip);
		// The worktree index follows the new tip so the accepted paths read as clean afterwards.
		git(path, 'read-tree', commit);
		return commit;
	} finally {
		rmSync(index, { force: true });
	}
}

/** One approved output of an applied manifest: its retained digest, or null for an approved deletion (US-007). */
export interface ApprovedChange { readonly path: string; readonly after: { readonly sha256: string; readonly bytes: number } | null; readonly mode: number }

/**
 * A recovered commit must carry exactly the approved delta against its own parent: the same paths,
 * bytes and modes, and nothing else. An earlier disjoint acceptance need not still be the tip.
 */
function verifyAcceptanceDelta(path: string, commit: string, changes: readonly ApprovedChange[]): void {
	const parent = git(path, 'rev-parse', `${commit}^`);
	const changed = gitRaw(path, 'diff-tree', '-r', '--no-commit-id', '--name-only', '-z', parent, commit).toString('utf8').split('\0').filter(Boolean);
	const approved = changes.map(change => change.path);
	const unexpected = changed.filter(name => !approved.includes(name));
	const missing = approved.filter(name => !changed.includes(name));
	if (unexpected.length || missing.length) throw new Error(`acceptance proof delta does not match the applied manifest: unexpected ${unexpected.join(', ') || 'none'}, missing ${missing.join(', ') || 'none'}`);
	for (const change of changes) {
		const entry = gitRaw(path, 'ls-tree', '-z', commit, '--', change.path).toString('utf8');
		if (change.after === null) {
			if (entry) throw new Error(`acceptance proof still contains the approved deletion: ${change.path}`);
			continue;
		}
		const mode = entry.split(/\s+/)[0];
		const expectedMode = change.mode & 0o111 ? '100755' : '100644';
		if (mode !== expectedMode) throw new Error(`acceptance proof mode differs from the applied manifest: ${change.path}`);
		const bytes = gitRaw(path, 'cat-file', 'blob', `${commit}:${change.path}`);
		if (createHash('sha256').update(bytes).digest('hex') !== change.after.sha256) throw new Error(`acceptance proof bytes differ from the applied manifest: ${change.path}`);
	}
}

// Branch-mode staging binding: the dispatch base must sit on the run branch
// between the frozen baseline and the current tip.
/** One accepted, applied, change-bearing candidate and the attempt that produced it (US-004). */
export interface AcceptanceRecord { readonly candidateId: string; readonly attemptKey: string }

interface AcceptanceTrailers { readonly run: string[]; readonly candidate: string[]; readonly attempt: string[] }

/**
 * Reads a commit's own trailer block through Git's trailer parser. Text elsewhere in the message —
 * a quoted candidate id, a review note — is prose and never authorizes anything.
 */
function acceptanceTrailers(path: string, oid: string): AcceptanceTrailers {
	const raw = gitRaw(path, 'show', '-s', '--format=%(trailers:key=Wave-Run,valueonly)%x00%(trailers:key=Wave-Candidate,valueonly)%x00%(trailers:key=Wave-Attempt,valueonly)', oid).toString('utf8');
	const fields = raw.split('\0');
	if (fields.length !== 3) throw new Error(`commit ${oid} has an unreadable trailer block`);
	const values = (field: string): string[] => field.split('\n').map(value => value.trim()).filter(Boolean);
	return { run: values(fields[0]!), candidate: values(fields[1]!), attempt: values(fields[2]!) };
}

export type BranchPublication =
	| { readonly state: 'published'; readonly tip: string }
	| { readonly state: 'parked'; readonly reason: string; readonly tip: string };

function gitRaw(root: string, ...args: string[]): Buffer {
	return execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
		cwd: root, stdio: 'pipe', timeout: 30000, maxBuffer: 64 * 1024 * 1024,
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
	});
}

/** Short commit label for a reflog message; never a shell fragment. */
function shortTip(tip: string): string {
	return tip.slice(0, 12);
}

/** A path's recorded mode and bytes in one pinned revision, or null when that revision does not track it. */
function treeEntry(source: string, revision: string, path: string): { mode: number; bytes: Buffer } | null {
	let line: string;
	try { line = gitRaw(source, 'ls-tree', revision, '--', path).toString('utf8').split('\n').filter(Boolean)[0] ?? ''; } catch { return null; }
	const match = /^(\d{6}) blob ([0-9a-f]{40})\t/.exec(line);
	if (!match) return null;
	try { return { mode: parseInt(match[1]!, 8) & 0o777, bytes: gitRaw(source, 'cat-file', 'blob', match[2]!) }; } catch { return null; }
}

/** The index's recorded mode and bytes for a path, or null when it is not staged. */
function indexEntry(source: string, path: string): { mode: number; bytes: Buffer } | null {
	let line: string;
	try { line = gitRaw(source, 'ls-files', '-s', '--', path).toString('utf8').split('\n').filter(Boolean)[0] ?? ''; } catch { return null; }
	const match = /^(\d{6}) ([0-9a-f]{40}) \d\t/.exec(line);
	if (!match) return null;
	try { return { mode: parseInt(match[1]!, 8) & 0o777, bytes: gitRaw(source, 'cat-file', 'blob', match[2]!) }; } catch { return null; }
}

/** Local state matches a recorded entry only when existence, bytes and mode all agree (US-005). */
function sameEntry(entry: { mode: number; bytes: Buffer } | null, bytes: Buffer | null, mode: number | null): boolean {
	return entry !== null && bytes !== null && mode !== null && bytes.equals(entry.bytes) && mode === entry.mode;
}

// Branch-model publication (US-003): fast-forward the operator's checkout to the audited tip.
// Every commit past the baseline must be exactly one accepted candidate's acceptance commit;
// every local edit must already be contained in the tip (the baseline adopted it), so the
// fast-forward reconciles the dirty state instead of losing it. Anything else parks for the
// operator: never force, never auto-resolve.
export function publishBranchTree(tree: BuildTree, run: string, accepted: readonly AcceptanceRecord[]): BranchPublication {
	if (tree.branch === undefined) throw new Error('branch publication requires a branch-model tree');
	const path = openBuildTree(tree);
	const tip = git(path, 'rev-parse', 'HEAD');
	const parked = (reason: string): BranchPublication => ({ state: 'parked', reason, tip });
	const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
	// Publication targets the frozen source ref R, never the currently checked-out branch (US-003).
	if (tree.sourceRef === undefined || tree.sourceRevision === undefined) return parked('this run predates the frozen source ref; publication refuses rather than guessing a target branch');
	// Every commit past the baseline must be exactly one accepted candidate's acceptance commit (US-004).
	// Pinned object IDs and an explicit parent chain replace formatted-log parsing: a merge, a divergent
	// history or an unexplained commit below a valid acceptance can no longer hide inside a record split.
	if (accepted.some((record, index) => accepted.findIndex(other => other.candidateId === record.candidateId) !== index)) {
		return parked('the accepted candidate list repeats a candidate; publication refuses');
	}
	const expectedAttempt = new Map(accepted.map(record => [record.candidateId, record.attemptKey]));
	let history: string[];
	try { history = gitRaw(path, 'rev-list', '--reverse', '--parents', `${tree.revision}..${tip}`).toString('utf8').split('\n').filter(Boolean); }
	catch (error) { return parked(`the run branch history cannot be read: ${reasonOf(error)}`); }
	const seen = new Set<string>();
	let parent = tree.revision;
	for (const line of history) {
		const [oid, ...parents] = line.split(' ');
		if (!oid || !/^[0-9a-f]{40}$/.test(oid)) return parked(`the run branch history names an unreadable commit ${line}`);
		if (parents.length !== 1) return parked(`commit ${oid} is a merge or a root commit; the run branch must be a linear acceptance chain`);
		if (parents[0] !== parent) return parked(`commit ${oid} does not descend from ${parent}; the run branch history diverged`);
		let trailers: AcceptanceTrailers;
		try { trailers = acceptanceTrailers(path, oid); }
		catch (error) { return parked(`commit ${oid} cannot be read: ${reasonOf(error)}`); }
		if (trailers.run.length !== 1 || trailers.run[0] !== run) return parked(`commit ${oid} is not an acceptance of run ${run}; unaccepted work cannot publish`);
		if (trailers.candidate.length !== 1 || trailers.attempt.length !== 1) return parked(`commit ${oid} has a malformed acceptance trailer block`);
		const candidate = trailers.candidate[0]!;
		const attemptKey = expectedAttempt.get(candidate);
		if (attemptKey === undefined) return parked(`commit ${oid} names candidate ${candidate}, which is not an accepted, applied, change-bearing candidate of this run`);
		if (trailers.attempt[0] !== attemptKey) return parked(`commit ${oid} names an attempt that did not produce candidate ${candidate}`);
		if (seen.has(candidate)) return parked(`candidate ${candidate} is committed twice; publication refuses`);
		seen.add(candidate);
		parent = oid;
	}
	if (history.length > 0 && parent !== tip) return parked('the acceptance chain does not end at the audited tip');
	if (seen.size !== accepted.length) return parked(`${accepted.length - seen.size} accepted candidate(s) have no acceptance commit on the run branch; publication refuses`);
	const sourceCommit = tree.sourceRevision;
	const expected = tree.sourceRef;
	let actual = '';
	try { actual = git(tree.source, 'symbolic-ref', '-q', 'HEAD'); } catch { actual = ''; }
	if (actual !== expected) return parked(`publication expects the frozen source ref ${expected} to be checked out, but the checkout is ${actual || 'detached'}; switch back to it and retry`);
	const sourceTip = git(tree.source, 'rev-parse', '--verify', expected);
	if (sourceTip === tip) return { state: 'published', tip };
	if (sourceTip !== sourceCommit) return parked(`the frozen source ref ${expected} moved from ${sourceCommit} to ${sourceTip}; publication refuses even when a fast-forward would be possible`);
	// Paths whose local content is verified byte-identical to the audited tip. They are staged so
	// the index matches both worktree and tip before the two-way read-tree: an entry differing from
	// the old tree would otherwise be treated as local work and refuse the update. Staging an
	// identical untracked copy also avoids ever deleting an operator file.
	// A local edit is reconcilable when it is contained in the audited tip T *or* in the adopted
	// baseline B: the operator's in-progress edit was committed into B and the worker built on it, so
	// the working file legitimately equals B rather than T (US-005). Anything else is a later edit and
	// parks. Every path is preflighted before any mutation.
	const reconcile: string[] = [];
	// The index entry each path had before Wave staged it, so a failure undoes only Wave's own staging
	// and never the operator's separately staged content (US-005).
	const indexPreimage = new Map<string, string | null>();
	const stage = (file: string): void => {
		if (reconcile.includes(file)) return;
		reconcile.push(file);
		indexPreimage.set(file, gitRaw(tree.source, 'ls-files', '-s', '--', file).toString('utf8').split('\n').filter(Boolean)[0] ?? null);
	};
	// `-z` gives unquoted paths, so an operator file with spaces or Unicode is reconciled by its real
	// name instead of being parked as unreadable (US-011). A rename or copy arrives as two NUL fields,
	// new path first; it is reconciled as the deletion and addition it actually is, so a rename adopted
	// into the baseline publishes as the intended delete and add rather than demanding a decision.
	const statusFields = gitRaw(tree.source, 'status', '--porcelain', '-z', '--untracked-files=all').toString('utf8').split('\0').filter(Boolean);
	const changes: { xy: string; file: string }[] = [];
	for (let i = 0; i < statusFields.length; i += 1) {
		const field = statusFields[i]!;
		const xy = field.slice(0, 2); const file = field.slice(3);
		if (xy[0] === 'R' || xy[0] === 'C') {
			const origin = statusFields[i + 1];
			if (origin === undefined) return parked(`rename ${file} has no recorded source path; operator decision required`);
			i += 1;
			changes.push({ xy: 'D ', file: origin }, { xy: 'A ', file });
			continue;
		}
		changes.push({ xy, file });
	}
	for (const { xy, file } of changes) {
		const inTip = treeEntry(tree.source, tip, file);
		const inBaseline = treeEntry(tree.source, tree.revision, file);
		let localBytes: Buffer | null = null; let localMode: number | null = null;
		try { const stat = lstatSync(join(tree.source, file)); localMode = stat.mode & 0o777; localBytes = readFileSync(join(tree.source, file)); }
		catch (error) {
			const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
			if (!missing) return parked(`path ${file} cannot be read: ${reasonOf(error)}`);
		}
		const contained = sameEntry(inTip, localBytes, localMode) || sameEntry(inBaseline, localBytes, localMode);
		if (xy === '??') {
			if (inTip === null && inBaseline === null) continue; // neither revision tracks it: survives untouched
			if (!contained) return parked(`untracked ${file} differs from the audited tip and the adopted baseline; publishing would lose the operator's edit`);
			stage(file);
			continue;
		}
		if (xy[0] === 'D' || xy[1] === 'D') {
			if (inTip !== null) return parked(`local deletion of ${file} conflicts with the audited tip; operator decision required`);
			stage(file); // stage the deletion so the index matches the baseline that adopted it
			continue;
		}
		if (xy[1] !== ' ' && xy[1] !== '?') {
			if (!contained) return parked(`local edit to ${file} is not contained in the audited tip or the adopted baseline; publishing would lose it`);
			stage(file);
		}
		if (xy[0] !== ' ' && xy[0] !== '?') {
			const staged = indexEntry(tree.source, file);
			if (staged === null) return parked(`staged path ${file} cannot be read; operator decision required`);
			if (!sameEntry(inTip, staged.bytes, staged.mode) && !sameEntry(inBaseline, staged.bytes, staged.mode)) {
				return parked(`staged edit to ${file} is not contained in the audited tip or the adopted baseline; publishing would lose it`);
			}
			if (localBytes !== null && (!staged.bytes.equals(localBytes) || staged.mode !== localMode)) {
				return parked(`staged and unstaged versions of ${file} differ; operator decision required`);
			}
			stage(file);
		}
	}
	// Every reconcile path is already verified byte-identical to the audited tip, so forcing cannot
	// widen what publishes: it only lets Git stage a tracked file whose parent directory an ignore
	// rule excludes (H2). Discovery never forces; only these named, verified paths do.
	// A path already absent from both the index and the worktree has nothing to stage: the operator's
	// staged rename already removed it, and naming it would fail the pathspec (US-011).
	const stageable = reconcile.filter(file => existsSync(join(tree.source, file)) || indexEntry(tree.source, file) !== null);
	if (stageable.length) git(tree.source, 'add', '-f', '--', ...stageable);
	const reason = reasonOf;
	// Revalidate immediately before mutating, then advance R with an expected-old-value guard: a
	// checkout that switched after the preflight can never be merged into, because the write names R
	// and its pinned old value rather than HEAD (US-003).
	const revalidate = (): string | null => {
		let now = '';
		try { now = git(tree.source, 'symbolic-ref', '-q', 'HEAD'); } catch { now = ''; }
		if (now !== expected) return `the checkout changed to ${now || 'detached'} during preparation; publication expects ${expected}`;
		const moved = git(tree.source, 'rev-parse', '--verify', expected);
		return moved === sourceCommit ? null : `the frozen source ref ${expected} moved to ${moved} during preparation`;
	};
	const late = revalidate();
	if (late !== null) return parked(late);
	try { git(tree.source, 'update-ref', '-m', `wave publication ${shortTip(tip)}`, expected, tip, sourceCommit); }
	catch (error) { return parked(`the frozen source ref ${expected} could not be advanced from ${sourceCommit}: ${reason(error)}`); }
	// R is at T. Bring the index and working tree along with a two-way read that refuses to clobber
	// local work; on refusal undo only Wave's own ref movement and park.
	// R is already at T, so only the checked-out ref can still be revalidated here.
	const checkedOut = (): string | null => {
		let now = '';
		try { now = git(tree.source, 'symbolic-ref', '-q', 'HEAD'); } catch { now = ''; }
		return now === expected ? null : `the checkout changed to ${now || 'detached'} during publication; ${expected} is published at the audited tip and the checkout was left untouched`;
	};
	const undoStaging = (): string | null => {
		for (const [file, line] of indexPreimage) {
			try {
				if (line === null) {
					if (indexEntry(tree.source, file) !== null) git(tree.source, 'rm', '--cached', '-q', '--', file);
					continue;
				}
				const [mode, sha, rest] = line.split(/\s+/);
				if (!mode || !sha || rest?.split('\t')[0] !== '0') return `the index entry for ${file} is unmerged and was left as found`;
				git(tree.source, 'update-index', '--cacheinfo', `${mode},${sha},${file}`);
			} catch (error) { return `the index entry for ${file} could not be restored: ${reasonOf(error)}`; }
		}
		return null;
	};
	const beforeCheckout = checkedOut();
	if (beforeCheckout !== null) {
		const staging = undoStaging();
		return parked(staging ? `${beforeCheckout}; ${staging}` : beforeCheckout);
	}
	{
		// The old tree is the adopted baseline B, not the source commit S: B already contains the
		// operator's adopted edits, so a working file equal to B is not local work to clobber (US-005).
		try { git(tree.source, 'read-tree', '-m', '-u', tree.revision, tip); }
		catch (error) {
			const staging = undoStaging();
			const journal = staging ? `; ${staging}; Wave staged ${reconcile.join(', ')}` : '';
			try { git(tree.source, 'update-ref', '-m', 'wave publication recovery', expected, sourceCommit, tip); }
			catch (restore) { return parked(`the checkout could not be reconciled and the source ref could not be restored: ${reason(error)}; ${reason(restore)}${journal}`); }
			return parked(`the checkout could not be reconciled to the audited tip: ${reason(error)}${journal}`);
		}
	}
	if (git(tree.source, 'rev-parse', '--verify', expected) !== tip) return parked('publication did not land on the audited tip');
	if (beforeCheckout !== null) return parked(beforeCheckout);
	if (git(tree.source, 'rev-parse', 'HEAD') !== tip) return parked('the checked-out branch did not land on the audited tip');
	return { state: 'published', tip };
}

// Branch-model rollback: an applied acceptance is a commit on the private run branch, so undoing
// the integration also removes that commit. Only the tip commit can be undone; later acceptances
// must be rolled back first. This resets the run-owned branch, never the operator's checkout.
/** The identified ref transition a rollback intends: remove `commit`, landing on `parent`. */
export interface BranchRollbackPlan { readonly commit: string; readonly parent: string }

/**
 * Validate a rollback without mutating anything: the acceptance must be the branch tip and carry
 * exactly the approved delta. An earlier acceptance is refused here, before any journal or checkout
 * change, so a refusal leaves no half-undone placement (US-009). Null means there is nothing to undo.
 */
export function planBranchRollback(tree: BuildTree, run: string, candidateId: string, attemptKey: string, changes: readonly ApprovedChange[]): BranchRollbackPlan | null {
	if (tree.branch === undefined) return null;
	const path = openBuildTree(tree);
	return withAcceptanceLock(path, () => locateRollback(path, run, candidateId, attemptKey, changes));
}

function locateRollback(path: string, run: string, candidateId: string, attemptKey: string, changes: readonly ApprovedChange[]): BranchRollbackPlan | null {
	const matches = acceptanceCommits(path, run, candidateId, attemptKey);
	if (matches.length > 1) throw new Error(`duplicate acceptance proof for candidate ${candidateId}: ${matches.length} commits claim its identity`);
	if (!matches.length) {
		if (!changes.length) return null;
		throw new Error(`acceptance commit for candidate ${candidateId} is missing from the run branch`);
	}
	const commit = matches[0]!;
	verifyAcceptanceDelta(path, commit, changes);
	if (git(path, 'rev-parse', 'HEAD') !== commit) throw new Error(`acceptance ${candidateId} is not the branch tip; roll back later acceptances first`);
	return { commit, parent: git(path, 'rev-parse', `${commit}^`) };
}

/** Commits whose own trailer block names this run, candidate and attempt; quoted body text is never authority. */
function acceptanceCommits(path: string, run: string, candidateId: string, attemptKey: string): string[] {
	return git(path, 'rev-list', 'HEAD').split('\n').filter(Boolean).filter(oid => {
		const trailers = acceptanceTrailers(path, oid);
		return trailers.run.length === 1 && trailers.run[0] === run
			&& trailers.candidate.length === 1 && trailers.candidate[0] === candidateId
			&& trailers.attempt.length === 1 && trailers.attempt[0] === attemptKey;
	});
}

/**
 * Remove one proved acceptance from the branch under the same serialization as acceptance. The ref
 * moves by compare-and-swap and the worktree index follows; no `reset --hard`, so unrelated operator
 * work is never touched. Re-running a completed transition is a no-op (US-009).
 */
export function undoBranchAcceptance(tree: BuildTree, run: string, candidateId: string, attemptKey: string, changes: readonly ApprovedChange[], plan?: BranchRollbackPlan): void {
	if (tree.branch === undefined) return;
	const path = openBuildTree(tree);
	withAcceptanceLock(path, () => {
		const tip = git(path, 'rev-parse', 'HEAD');
		if (plan && tip === plan.parent) {
			// The ref already moved before the journal recorded completion: finish the index only.
			verifyAcceptanceDelta(path, plan.commit, changes);
			git(path, 'read-tree', plan.parent);
			return;
		}
		const located = locateRollback(path, run, candidateId, attemptKey, changes);
		if (!located) return;
		if (plan && located.commit !== plan.commit) throw new Error(`acceptance ${candidateId} moved since the rollback was planned: expected ${plan.commit}, found ${located.commit}`);
		gitEnv(path, {}, [], 'update-ref', `refs/heads/${tree.branch}`, located.parent, located.commit);
		git(path, 'read-tree', located.parent);
	});
}

export function isBranchDescendant(tree: BuildTree, revision: string): boolean {
	if (tree.branch === undefined) return false;
	try {
		git(tree.source, 'merge-base', '--is-ancestor', tree.revision, revision);
		git(tree.source, 'merge-base', '--is-ancestor', revision, `refs/heads/${tree.branch}`);
		return true;
	} catch { return false; }
}
