import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { GraphStore } from '../store.ts';
import { resultAction, workflowInstructions } from '../contract.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

test('capsule and contract renderers cannot import the store, extension, launchers or web clients', async () => {
	// Force fresh linking so cached imports and erased type dependencies do not affect the check.
	const capsule = new URL('../lib/workflow-capsule.ts?boundary', import.meta.url).href;
	const contract = new URL('../contract.ts?boundary', import.meta.url).href;
	const imports: { parent: string | undefined; specifier: string }[] = [];
	const hooks = registerHooks({ resolve(specifier, context, next) {
		imports.push({ parent: context.parentURL, specifier });
		return next(specifier, context);
	} });
	try { await import(capsule); await import(contract); } finally { hooks.deregister(); }
	assert.deepEqual(imports.filter(i => i.parent === capsule), []);
	assert.deepEqual(imports.filter(i => i.parent === contract && !['node:fs', 'node:path'].includes(i.specifier)), []);
});

test('result guidance distinguishes writable candidates, evidence, and terminal audit failures', () => {
	for (const node of ['implement', 'source_search'] as const) {
		assert.match(resultAction(node), /integrate the exact retained candidate first.*same candidateId/);
	}
	assert.match(resultAction('audit'), /audit:FAIL parks/);
	for (const node of ['search', 'source_search'] as const) {
		assert.match(resultAction(node), /payload.coverage.*payload.conflicts/);
	}
	for (const node of ['search', 'thinker_synthesize'] as const) {
		assert.match(resultAction(node), /never infer success from exit status/);
		assert.doesNotMatch(resultAction(node), /delivered verdict/);
	}
});

test('ordinary runs freeze v1, independent review stays excluded and routing survives reopen', t => {
	const root = mkdtempSync(join(tmpdir(), 'workflow-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repo = join(root, 'repo'); mkdirSync(repo);
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
	git('init', '-q'); writeFileSync(join(repo, 'example'), 'base'); git('add', 'example');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
	const dbPath = join(root, 'graph.db');
	const store = new GraphStore({ dbPath });
	const options = { dispatchWorkspaceRoot: repo };
	const runs = [
		store.initRun('research', 'research', 'Read', undefined, undefined, options),
		store.initRun('ops', 'operations', 'Check', undefined, [{ id: 'one', name: 'Check', command: { executable: 'node', args: ['check.mjs'], cwd: repo }, ownedPaths: [join(repo, 'output')] }]),
		...(['projection', 'branch'] as const).map(workspaceModel => store.initRun(workspaceModel, 'build', 'Build', undefined, undefined, { ...options, workspaceModel })),
	];
	writeFileSync(join(repo, 'example'), 'changed');
	const review = store.initRun('independent', 'build', 'Review', undefined, undefined, { ...options, reviewPaths: ['example'], evidenceOnly: true });
	const digest = store.policy(review.runId).digest;
	store.close();
	const db = new DatabaseSync(dbPath); t.after(() => db.close());
	const rows = () => db.prepare('SELECT * FROM graphs ORDER BY run_id').all();
	const before = rows();
	const reopened = new GraphStore({ dbPath }); t.after(() => reopened.close());
	for (const { runId } of [...runs, review]) {
		const row = before.find(r => r.run_id === runId)!;
		const json = String(row.definition_json);
		assert.equal(hash(json), row.sha256);
		const expected = runId === review.runId ? undefined : { version: 1, windows: {}, skills: [] };
		assert.deepEqual(JSON.parse(json).autonomousWorkflow, expected);
		assert.deepEqual(reopened.autonomousWorkflow(runId), expected);
		assert.equal(reopened.policy(runId).digest, digest);
	}
	for (const { runId } of runs) {
		const run = reopened.getRun(runId);
		const instructions = workflowInstructions(run, reopened.policy(runId));
		assert.match(instructions, /wait for the join/);
		assert.ok(instructions.includes(`Graph: ${run.graph_name}`));
		if (run.graph_name === 'research') {
			assert.match(instructions, /read-only.*freshness/);
			assert.doesNotMatch(instructions, /op=integrate|\bDONE\b|\bPASS\b|delivered verdict/);
		}
		if (run.graph_name === 'operations') {
			assert.match(instructions, /frozen source commands/);
			assert.doesNotMatch(instructions, /payload.slices|worker count/);
			continue;
		}
		const planning = resultAction(run.graph_name === 'build' ? 'thinker_plan' : 'thinker_split');
		assert.ok(instructions.includes(planning));
		assert.match(planning, /one slice.*dependent/);
		assert.match(planning, /independent.*coordination cost/);
		assert.match(planning, /worker count.*decision reason/);
	}
	assert.deepEqual(rows(), before);
});

test('legacy definition remains byte-identical; malformed versions and hash mismatch block dispatch preparation', t => {
	const root = mkdtempSync(join(tmpdir(), 'workflow-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dbPath = join(root, 'graph.db');
	const store = new GraphStore({ dbPath });
	const { runId } = store.initRun('old', 'research', 'Read'); store.close();
	const db = new DatabaseSync(dbPath); t.after(() => db.close());
	const read = () => db.prepare('SELECT definition_json FROM graphs').get()!.definition_json;
	const original = JSON.parse(String(read())); delete original.autonomousWorkflow;
	const seed = (json: string, digest = hash(json)) => db.prepare('UPDATE graphs SET definition_json=?,sha256=?').run(json, digest);
	const legacy = JSON.stringify(original); seed(legacy);
	const reopened = new GraphStore({ dbPath }); t.after(() => reopened.close());
	assert.equal(reopened.autonomousWorkflow(runId), undefined);
	reopened.next(runId); assert.equal(read(), legacy);
	for (const autonomousWorkflow of [null, 1, {}, { version: 2, skills: [] }, { version: 1, skills: false }, { version: 1, skills: [{}] }, { version: 1, skills: [], extra: true }]) {
		seed(JSON.stringify({ ...original, autonomousWorkflow }));
		assert.throws(() => reopened.autonomousWorkflow(runId), /autonomousWorkflow/);
	}
	seed(legacy, 'bad');
	assert.throws(() => reopened.autonomousWorkflow(runId), /graph definition/);
});
