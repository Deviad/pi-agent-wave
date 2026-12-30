import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixtureAnswer } from './support/review-report.ts';
import { GraphStore } from '../store.ts';
import { renderStatus } from '../commands.ts';
import { freezeBuildTree, openBuildTree } from '../lib/build-worktree.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { stageVmDelta } from '../lib/runtime-staging.ts';
import { RuntimeContentStore } from '../lib/runtime-content.ts';

test('unsupported committed path does not leave a half-created worktree', () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'build-tree-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
	try {
		git('init', '-q'); writeFileSync(join(repo, 'unsupported name'), 'original'); git('add', '.');
		git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
		const before = git('worktree', 'list', '--porcelain');
		const tree = freezeBuildTree(join(dir, 'graph.db'), 'run_fixture', repo);
		assert.throws(() => openBuildTree(tree), /materialize-build/);
		assert.equal(git('worktree', 'list', '--porcelain'), before);
		assert.equal(existsSync(tree.path), false);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const conflict of [false, true]) test(`detached build: terminal audit publishes only accepted files (conflict=${conflict})`, () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'build-tree-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	let store = new GraphStore({ dbPath });
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
	const file = join(repo, 'code');
	try {
		git('init', '-q'); writeFileSync(file, 'original'); git('add', '.');
		git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
		const baseRevision = git('rev-parse', 'HEAD');
		writeFileSync(join(repo, 'local'), 'private');
		const model = 'openai-codex/gpt-5.6-sol';
		const { runId } = store.initRun('tree', 'build', 'fixture', {
			input: { kind: 'model', model, reason: 'offline' },
			routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })),
		}, undefined, { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' }, implementationSpec: false });
		const tree = store.buildWorkspace(runId)!;
		assert.notEqual(tree, repo); assert.ok(git('worktree', 'list', '--porcelain').includes(`worktree ${tree}\nHEAD ${baseRevision}\ndetached`));
		assert.ok(!existsSync(join(tree, 'local')));
		const ownedPaths = ['code', 'new'];
		for (const { role, name } of BUILD_GRAPH.nodes) {
			const op = store.next(runId).operations[0]!; assert.equal(op.node, name);
			const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role, modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
			const { attemptKey } = identity;
			store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
			const outcome = { kind: 'exited' as const, exitCode: 0 };
			const verdict = name === 'test' ? 'GREEN' : name === 'review' || name === 'audit' ? 'PASS' : undefined;
			if (name === 'implement') {
				const input = { baseDir: tree, baseRevision, attemptKey, ownedPaths };
				const staged = stageVmDelta(input, { ...input, edits: { code: 'approved', new: 'added' } }, new RuntimeContentStore(dbPath));
				store.settleRuntimeAttempt({ attemptKey, outcome, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
				store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
				assert.equal(readFileSync(join(tree, 'code'), 'utf8'), 'approved');
			} else {
				const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, `fixture\nVERDICT: ${verdict}`)));
				store.settleRuntimeAttempt({ attemptKey, outcome, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
			}
			assert.equal(readFileSync(file, 'utf8'), 'original'); assert.throws(() => store.publishBuild(runId), /audit/);
			if (name === 'audit') {
				const id = store.runtimeAttempt(attemptKey).candidateId;
				assert.ok(id);
				assert.throws(() => store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'missing verdict' }),
					(error: unknown) => error instanceof Error && error.message.includes(`operationId=${op.id} candidateId=${id} decision=accepted`));
			}
			const payload = name === 'thinker_plan' ? { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths }] } : undefined;
			store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'verified', verdict, payload });
			if (name === 'implement') { store.close(); store = new GraphStore({ dbPath }); assert.equal(store.buildWorkspace(runId), tree); }
		}
		assert.equal(store.buildPublication(runId)?.state, 'pending');
		if (conflict) {
			writeFileSync(file, 'mine'); assert.throws(() => store.publishBuild(runId), /checkout conflict/);
			assert.equal(readFileSync(file, 'utf8'), 'mine'); assert.ok(!existsSync(join(repo, 'new')));
			store.close(); store = new GraphStore({ dbPath });
			const audit = store.buildPublication(runId)!;
			const id = store.runtimeAttemptByOperation(audit.operationId)?.candidateId;
			assert.ok(id);
			assert.ok(renderStatus(store, runId).includes(`checkout publication=pending | retry op=integrate runId=${runId} operationId=${audit.operationId} candidateId=${id}`));
			assert.equal(store.prune(0), 0); writeFileSync(file, 'original');
		}
		assert.equal(store.publishBuild(runId)?.state, 'applied');
		assert.equal(readFileSync(file, 'utf8'), 'approved'); assert.equal(readFileSync(join(repo, 'new'), 'utf8'), 'added');
		assert.equal(readFileSync(join(repo, 'local'), 'utf8'), 'private'); assert.equal(git('rev-parse', 'HEAD'), baseRevision);
		assert.equal(store.buildPublication(runId)?.state, 'applied');
		assert.ok(!existsSync(tree)); writeFileSync(file, 'later'); store.publishBuild(runId); assert.equal(readFileSync(file, 'utf8'), 'later');
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('detached build: publication dedups a second write of the same path to the latest image', () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'build-tree-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const dbPath = join(dir, 'graph.db');
	const store = new GraphStore({ dbPath });
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
	const file = join(repo, 'code');
	try {
		git('init', '-q'); writeFileSync(file, 'original'); git('add', '.');
		git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
		const baseRevision = git('rev-parse', 'HEAD');
		const model = 'openai-codex/gpt-5.6-sol';
		const { runId } = store.initRun('tree', 'build', 'fixture', {
			input: { kind: 'model', model, reason: 'offline' },
			routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })),
		}, undefined, { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' }, implementationSpec: false });
		const tree = store.buildWorkspace(runId)!;
		const ownedPaths = ['code'];
		const roleOf = (node: string) => BUILD_GRAPH.nodes.find(n => n.name === node)!.role;
		let implementCount = 0;
		for (let guard = 0; guard < 12; guard++) {
			const pending = store.next(runId).operations;
			if (!pending.length) break;
			const op = pending[0]!;
			const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: roleOf(op.node), modelAttempt: 0, transientAttempt: 0, selectedModel: model, agent: 'codex' });
			const { attemptKey } = identity;
			store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
			const outcome = { kind: 'exited' as const, exitCode: 0 };
			let verdict: string | undefined;
			let payload: { slices: { id: string; name: string; task: string; ownedPaths: string[] }[] } | undefined;
			if (op.node === 'thinker_plan') {
				verdict = 'READY'; payload = { slices: [{ id: 'one', name: 'edit', task: 'edit', ownedPaths }] };
				const answer = store.retainRuntimeContent(Buffer.from('fixture\nVERDICT: READY'));
				store.settleRuntimeAttempt({ attemptKey, outcome, candidate: { kind: 'research', answer, sources: [] } });
			} else if (op.node === 'implement') {
				const image = implementCount === 0 ? 'v1' : 'v2'; implementCount++;
				const input = { baseDir: tree, baseRevision, attemptKey, ownedPaths };
				const staged = stageVmDelta(input, { ...input, edits: { code: image } }, new RuntimeContentStore(dbPath));
				store.settleRuntimeAttempt({ attemptKey, outcome, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: staged.manifest }, candidate: { kind: 'coding', answer: null, artifacts: [staged.manifest, ...staged.files], baseRevision } });
				store.applyRuntimeIntegration(attemptKey, staged.manifest, 'apply');
				assert.equal(readFileSync(join(tree, 'code'), 'utf8'), image);
			} else if (op.node === 'review') {
				verdict = implementCount === 1 ? 'FAIL' : 'PASS';
				const answer = store.retainRuntimeContent(Buffer.from(fixtureAnswer(store, attemptKey, `fixture\nVERDICT: ${verdict}`)));
				store.settleRuntimeAttempt({ attemptKey, outcome, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
			} else if (op.node === 'test') {
				verdict = 'GREEN';
				const answer = store.retainRuntimeContent(Buffer.from('fixture\nVERDICT: GREEN'));
				store.settleRuntimeAttempt({ attemptKey, outcome, candidate: { kind: 'research', answer, sources: [] } });
			} else if (op.node === 'audit') {
				verdict = 'PASS';
				const answer = store.retainRuntimeContent(Buffer.from('fixture\nVERDICT: PASS'));
				store.settleRuntimeAttempt({ attemptKey, outcome, candidate: { kind: 'research', answer, sources: [] } });
			}
			store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'verified', verdict, payload });
		}
		assert.equal(implementCount, 2);
		assert.equal(store.getState(runId).status, 'terminal');
		assert.equal(store.buildPublication(runId)?.state, 'pending');
		// Two fix iterations both wrote 'code'; publication must keep only the latest image, not refuse overlapping entries.
		assert.equal(store.publishBuild(runId)?.state, 'applied');
		assert.equal(readFileSync(file, 'utf8'), 'v2');
		assert.equal(git('rev-parse', 'HEAD'), baseRevision);
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
