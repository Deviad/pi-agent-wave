import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BUILD_GRAPH } from '../graph-core.ts';
import { GraphStore } from '../store.ts';
import { decisionBrief } from '../index.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';
import { classifyFailure } from '../retry.ts';
import { compileSpecifications } from '../lib/implementation-spec/compile.ts';
import { catalogObligations } from '../lib/implementation-spec/catalog-obligations.ts';
import { timerProof } from '../lib/adaptive/check-template-timer.ts';
import { materialize } from '../lib/adaptive/check-catalog.ts';
import type { PlanAuthority } from '../lib/adaptive/automatic-contract.ts';
import type { Obligation } from '../lib/implementation-spec/obligations.ts';

const locale = 'Set the default locale in settings.json to en-GB.';
const model = 'openai-codex/gpt-5.6-sol';
const policy = { input: { kind: 'model' as const, model, reason: 'offline' }, routes: BUILD_GRAPH.nodes.map(({ role }) => ({
	role, tier: 'exact' as const, chain: [model], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const,
	selectionSource: 'model' as const, promoted: false, promotionReason: null })) };

function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'spec-live-')));
	const old = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
	process.env.PI_WAVE_AUTOMATIC_BUILD = '1';
	process.env.PI_WAVE_ADAPTIVE_RECOVERY = '1';
	const repo = join(dir, 'repo');
	execFileSync('git', ['init', '-q', repo]);
	writeFileSync(join(repo, 'tasks.md'), `- [ ] ${locale}\n`);
	execFileSync('git', ['-C', repo, 'add', 'tasks.md']);
	execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init']);
	const dbPath = join(dir, 'graph.db');
	t.after(() => { process.env = old; rmSync(dir, { recursive: true, force: true }); });
	return { dir, repo, dbPath, open: (options: ConstructorParameters<typeof GraphStore>[0] = {}) => new GraphStore({ dbPath, ...options }) };
}

function runPlanner(store: GraphStore, runId: string, answer: unknown) {
	const op = store.next(runId).operations[0]!;
	assert.equal(op.node, 'thinker_plan');
	const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: 'thinker', modelAttempt: 0,
		transientAttempt: 0, selectedModel: model, agent: 'codex' });
	const { attemptKey, sessionName: sessionId } = identity;
	store.beginRuntimeAttempt({ identity, sessionId, requestId: null, policyDigest: store.policy(runId).digest });
	const content = store.retainRuntimeContent(Buffer.from(typeof answer === 'string' ? answer : JSON.stringify(answer)));
	store.settleRuntimeAttempt({ attemptKey, outcome: { kind: 'exited', exitCode: 0 },
		observation: { sessionId, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete', manifest: null },
		candidate: { kind: 'research', answer: content, sources: [] } });
	return { op, attemptKey };
}

function localeOrdinaryPlan(task: string) {
	const slices = [{ id: 'locale', name: 'Locale', task, ownedPaths: ['settings.json'] }];
	const recipe = { version: 1, unitId: 'locale', kind: 'configuration', obligations: ['locale'],
		artifacts: [{ path: 'settings.json', action: 'modify', symbol: 'default_locale' }], collaborators: [],
		cases: [{ id: 'c1', input: 'read settings.json', expect: 'en-GB' }], exclusions: ['other files'],
		decisions: [{ choice: 'Write JSON locale', basis: 'convention', strength: 'suggested' }],
		steps: [{ op: 'configure', target: 0, detail: 'Set default locale to en-GB' }],
		done: { proofRefs: [], predicate: 'existing-review-and-test-gates' } };
	const spans = [{ id: 'locale', start: 0, end: Buffer.byteLength(task), shared: false }];
	return { slices, design: { spans, recipes: [recipe] } };
}

test('default-on ordinary projection marks at init, survives reopen, and binds scopedOperation without options', t => {
	const { repo, dbPath, open } = fixture(t);
	const store = open();
	const task = `Set the default locale in settings.json to en-GB.`;
	const preview = store.previewBuild('ordinary-live', task, policy, { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' } });
	assert.equal(preview.implementationSpec, 'ordinary');
	const { runId } = store.initRun('ordinary-live', 'build', task, policy, undefined, { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' } });
	assert.equal(store.ordinaryMarked(runId), true);
	store.buildWorkspace(runId);
	store.close();

	const reopened = open();
	t.after(() => reopened.close());
	const proposal = localeOrdinaryPlan(task);
	const { op, attemptKey } = runPlanner(reopened, runId, proposal);
	const brief = decisionBrief(reopened, runId, op.id, reopened.runtimeAttempt(attemptKey));
	assert.equal((brief.decide as { payload?: { digest?: string } }).payload?.digest, reopened.previewOrdinary(attemptKey).digest);
	reopened.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'accept marked ordinary plan',
		payload: (brief.decide as { payload: Record<string, unknown> }).payload });
	const implementation = reopened.next(runId).operations[0]!;
	assert.equal(implementation.node, 'implement');
	const scoped = reopened.scopedOperation(implementation);
	assert.equal(scoped?.recipe.unitId, 'locale');
	assert.equal(scoped?.context.length, 1);
	const direct = new DatabaseSync(dbPath, { readOnly: true });
	try { assert.ok(direct.prepare('SELECT 1 FROM graphs WHERE run_id=?').get(runId)); } finally { direct.close(); }
});

test('default-on ordinary branch build marks at init and opts out on implementationSpec:false', t => {
	const { repo, open } = fixture(t);
	const store = open();
	t.after(() => store.close());
	const branchTask = `Set the default locale in settings.json to en-GB.`;
	const { runId } = store.initRun('branch-ordinary', 'build', branchTask, policy, undefined,
		{ dispatchWorkspaceRoot: repo, workspaceModel: 'branch' });
	assert.equal(store.ordinaryMarked(runId), true);
	const off = store.initRun('opt-out', 'build', branchTask, policy, undefined,
		{ dispatchWorkspaceRoot: repo, implementationSpec: false });
	assert.equal(store.ordinaryMarked(off.runId), false);
});

test('explicit implementationSpec:true on unsupported mode throws SPEC_UNSUPPORTED_MODE and rolls back rows', t => {
	const { dbPath, open } = fixture(t);
	const store = open();
	const { runId: researchRun } = store.initRun('research-ok', 'research', 'Survey something', policy);
	store.close();
	assert.ok(researchRun);
	const before = (() => { const db = new DatabaseSync(dbPath, { readOnly: true }); const row = db.prepare('SELECT count(*) n FROM runs').get() as { n: number }; db.close(); return Number(row.n); })();
	const other = open();
	assert.throws(() => other.initRun('research-spec', 'research', 'Survey with spec', policy, undefined, { implementationSpec: true }), /SPEC_UNSUPPORTED_MODE/);
	other.close();
	const after = (() => { const db = new DatabaseSync(dbPath, { readOnly: true }); const row = db.prepare('SELECT count(*) n FROM runs').get() as { n: number }; db.close(); return Number(row.n); })();
	assert.equal(after, before);
});

test('default-on automatic v2 marks sealed catalog builds and compiles recipes without Mandatory prose', t => {
	const { repo, open } = fixture(t);
	const store = open();
	t.after(() => store.close());
	const task = `### US-001: Locale\n\n- [ ] ${locale}\n`;
	const { runId } = store.initRun('auto-live', 'build', task, policy, undefined, { dispatchWorkspaceRoot: repo });
	const proposal = store.automaticProposal(runId)! as {
		implementationSpecVersion?: number; sourceDigest: string; obligations?: Obligation[];
		units: Array<{ id: string; paths: string[]; after: string[]; checks: string[] }>;
	};
	assert.equal(proposal.implementationSpecVersion, 1);
	assert.ok(proposal.obligations?.length === proposal.units.length);
	const units = proposal.units.map((u, i) => {
		const o = proposal.obligations![i]!;
		const steps = o.kind === 'test'
			? [{ op: 'arrange', target: 0, detail: 'Arrange' }, { op: 'exercise', target: 0, detail: 'Exercise' }, { op: 'assert', target: 0, detail: 'Assert' }]
			: o.kind === 'configuration' ? [{ op: 'configure', target: 0, detail: 'Configure' }] : [{ op: 'define', target: 0, detail: 'Define' }];
		return { id: u.id, goal: `Implement ${u.paths.join(', ')}`, paths: u.paths, after: u.after, checks: u.checks,
			recipe: { version: 1, unitId: u.id, kind: o.kind, obligations: [o.id], artifacts: o.artifacts, collaborators: o.collaborators,
				decisions: o.required, steps, cases: o.cases, exclusions: o.exclusions,
				done: { proofRefs: u.checks, predicate: 'all-authorized-proofs-match' } } };
	});
	const answer = { sourceDigest: proposal.sourceDigest, units };
	const { attemptKey } = runPlanner(store, runId, answer);
	const plan = store.previewAutomaticPlan(attemptKey)!;
	assert.ok(plan.slices[0]!.steps.every(step => !step.goal.includes('Mandatory')));
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'accept recipes', payload: { digest: plan.digest } });
	const implementation = store.next(runId).operations[0]!;
	const automatic = store.automaticOperation(implementation);
	assert.ok(automatic?.plan.design);
	const ledger = store.automaticSpecificationLedger(runId);
	const verified = compileSpecifications(ledger, answer, store.adaptiveBuild(runId)!);
	assert.ok(verified.ok);
});

test('default-on automatic v2 also marks timer and hook catalog families with exact symbols and compiles', t => {
	const cases = [
		{ name: 'timer', text: 'Preserve command status and report private elapsed time in timer.py with a failing test in tests/test_timer.py.',
			symbols: ['test_status', 'main'] },
		{ name: 'hook', text: 'Add stdlib test_hook_command_timer(tmp_path) in tests/architecture/test_hook_command_timer.py for success and exit 37, then implement scripts/time-hook-command.py --output PATH --lane base -- COMMAND preserving literal argv, cwd, environment, stdio and status with exclusive 0600 JSON (lane, elapsed_ns, exit_code); refuse existing and in-repository outputs before execution.',
			symbols: ['test_hook_command_timer', 'main'] },
	];
	for (const item of cases) {
		const { repo, open } = fixture(t);
		const store = open();
		t.after(() => store.close());
		const { runId } = store.initRun(`${item.name}-auto`, 'build', `### US-001\n\n- [ ] ${item.text}\n`, policy, undefined, { dispatchWorkspaceRoot: repo });
		const proposal = store.automaticProposal(runId)! as {
			implementationSpecVersion?: number; sourceDigest: string; obligations?: Obligation[];
			units: Array<{ id: string; paths: string[]; after: string[]; checks: string[]; goal: string }>;
		};
		assert.equal(proposal.implementationSpecVersion, 1, item.name);
		assert.equal(proposal.units.length, item.symbols.length, item.name);
		proposal.obligations?.forEach((o, i) => {
			assert.equal(o.artifacts[0]!.symbol, item.symbols[i], item.name);
		});
		const units = proposal.units.map((u, i) => {
			const o = proposal.obligations![i]!;
			const steps = o.kind === 'test'
				? [{ op: 'arrange', target: 0, detail: 'Arrange fixture' }, { op: 'exercise', target: 0, detail: 'Exercise target' }, { op: 'assert', target: 0, detail: 'Assert expected status' }]
				: [{ op: 'define', target: 0, detail: 'Implement required behavior' }, { op: 'validate', target: 0, detail: 'Validate against cases' }];
			return { id: u.id, goal: u.goal, paths: u.paths, after: u.after, checks: u.checks,
				recipe: { version: 1, unitId: u.id, kind: o.kind, obligations: [o.id], artifacts: o.artifacts, collaborators: o.collaborators,
					decisions: o.required, steps, cases: o.cases, exclusions: o.exclusions,
					done: { proofRefs: u.checks, predicate: 'all-authorized-proofs-match' } } };
		});
		const { attemptKey } = runPlanner(store, runId, { sourceDigest: proposal.sourceDigest, units });
		const plan = store.previewAutomaticPlan(attemptKey)!;
		assert.equal(plan.recipes.length, item.symbols.length);
		assert.ok(plan.slices.every((s, i) => !s.task.includes('Mandatory') && s.task.includes(item.symbols[i]!)));
		const ledger = store.automaticSpecificationLedger(runId);
		assert.ok(compileSpecifications(ledger, { sourceDigest: proposal.sourceDigest, units }, store.adaptiveBuild(runId)!).ok);
	}
});

test('default-on v1 marks named manifests at init from tool options and binds recipe envelopes', t => {
	const { repo, open } = fixture(t);
	const store = open();
	t.after(() => store.close());
	const input = { ...store.retainRuntimeContent(Buffer.from('pass')), name: 'check.py', sourcePath: join(repo, 'check.py') };
	const proof = { fixture: 'check.py', digest: input.sha256, expectedExit: 0, assertions: [{ key: 'status', equals: 'passed' }] };
	const manifests = { timer: { required: { ok: ['proof'] }, checks: { proof } } };
	const task = 'Build timer.py to report status';
	const { runId } = store.initRun('v1-live', 'build', task, policy, undefined,
		{ dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 1, enabled: true }, inputs: [input], v1Manifests: manifests });
	assert.deepEqual(store.v1Specifications(runId), manifests);
	const paths = ['timer.py'];
	const slices = [{ id: 'timer', name: 'Timer', task, ownedPaths: paths,
		steps: [{ id: 'one', goal: 'prove timer status', paths, criteria: ['ok'], checks: ['proof'], after: [], fallback: [] }] }];
	const recipes = [{ version: 1, unitId: 'ok', kind: 'implementation', obligations: ['ok'],
		artifacts: [{ path: 'timer.py', action: 'create', symbol: 'status' }], collaborators: [],
		cases: [{ id: 'status', input: 'read status', expect: 'passed' }], exclusions: ['dependencies'],
		decisions: [{ choice: 'Print status', basis: 'source', strength: 'required' }],
		steps: [{ op: 'define', target: 0, detail: 'Return status' }],
		done: { proofRefs: ['proof'], predicate: 'all-authorized-proofs-match' } }];
	const { op, attemptKey } = runPlanner(store, runId, { slices, recipes });
	const brief = decisionBrief(store, runId, op.id, store.runtimeAttempt(attemptKey));
	const payload = (brief.decide as { payload?: Record<string, unknown> }).payload;
	assert.ok(payload && 'digest' in payload);
	store.decideRuntimeCandidate({ attemptKey, decision: 'accepted', reason: 'accept v1 recipes', payload });
	const implementation = store.next(runId).operations[0]!;
	const envelope = store.v1Envelope(implementation, model);
	assert.ok(envelope);
	assert.equal(store.v1Binding(implementation)?.request.slice.id, 'timer');
	const reopened = open();
	t.after(() => reopened.close());
	assert.deepEqual(reopened.v1Specifications(runId), manifests);
});

test('specification blocks are permanent failures and map to bounded terminal codes', () => {
	assert.deepEqual(classifyFailure('VM execution failed: spec.correction-exhausted'), { kind: 'permanent', reason: 'specification-block' });
	assert.deepEqual(classifyFailure('VM execution failed: spec.authority-conflict'), { kind: 'permanent', reason: 'specification-block' });
	assert.notEqual(classifyFailure('VM provider invalid proposal (schema-policy)').kind, 'permanent');
	const script = `
import sys
sys.path.insert(0, ${JSON.stringify(join(import.meta.dirname, '../scripts'))})
import vm_diagnostic as d
codes = ['SPEC_FIELD_MISSING','SPEC_PHASE_MISMATCH','SPEC_CASE_MISSING','SPEC_REFERENCE_INVALID','SPEC_AUTHORITY_CONFLICT',
         'SPEC_SOURCE_AMBIGUOUS','SPEC_BINDING_STALE','SPEC_CAPACITY','SPEC_UNSUPPORTED_MODE','SPEC_CORRECTION_EXHAUSTED','SPEC_CORRECTION_UNCERTAIN']
for c in codes:
    assert d.broker_code(ValueError(c)).startswith('spec.'), (c, d.broker_code(ValueError(c)))
    assert d.settlement_code(ValueError(c)).startswith('spec.'), (c, d.settlement_code(ValueError(c)))
    msg = 'VM execution failed: ' + d.settlement_code(ValueError(c))
    assert d.TERMINAL_FAILURE.search(msg), msg
print('ok')
`;
	assert.equal(execFileSync('python3', ['-c', script], { encoding: 'utf8' }).trim(), 'ok');
});

test('broker gives one durable correction claim across attempts and never corrects permanent issues', () => {
	const driver = join(import.meta.dirname, 'support/spec-correction-wire.py');
	const run = (scenario: string) => JSON.parse(execFileSync('python3', [driver, scenario], { encoding: 'utf8', timeout: 60_000 })) as Record<string, unknown>;
	const recovered = run('correction-recovers');
	assert.equal(recovered.error, null, JSON.stringify(recovered));
	assert.equal(recovered.calls, 2);
	assert.equal(recovered.claims, 1);
	assert.deepEqual(recovered.modes, ['0o600']);
	assert.equal(recovered.replayError, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(recovered.firstHintHasCode, true);
	assert.equal(recovered.replayCalls, 1);

	const permanent = run('uncorrectable');
	assert.equal(permanent.error, 'SPEC_AUTHORITY_CONFLICT');
	assert.equal(permanent.calls, 1);
	assert.equal(permanent.claims, 0);

	const twice = run('second-invalid');
	assert.equal(twice.error, 'SPEC_CORRECTION_EXHAUSTED');
	assert.equal(twice.calls, 2);
	assert.equal(twice.claims, 1);

	const uncertain = run('uncertain-no-context');
	assert.equal(uncertain.error, 'SPEC_CORRECTION_UNCERTAIN');
	assert.equal(uncertain.calls, 1);
});

test('catalog obligations state exact fixture AST and argv contract for timer proofs', () => {
	const red = timerProof('timer-red'), green = timerProof('timer-green');
	// Fixture source must equal the exported timerTestSource constant byte-for-byte inside proof source.
	assert.ok(red.fixture.includes(`expected = ${JSON.stringify(extractExpected(red.fixture))}`));
	assert.equal(extractExpected(red.fixture).trim(), redSource(), 'exported timerTestSource matches timer-red fixture expected string');
	const script = execFileSync('python3', ['-c',
		'import ast, sys; print(ast.dump(ast.parse(sys.argv[1])) == ast.dump(ast.parse(sys.argv[2])))', redSource(), ambiguousVariant()],
		{ encoding: 'utf8' }).trim();
	assert.equal(script, 'False', 'proof AST comparison rejects __file__/pathlib variant — exact AST obligation is load-bearing');

	const mk = (unitId: string, proof: typeof red, criterion: string) => ({
		id: unitId, storyId: 's', criterionId: unitId, after: [] as string[], paths: proof.paths, kind: proof.kind,
		checkId: `check-${unitId}`, check: { fixture: `check-${unitId}.py`, digest: (materialize(proof.templateId, {}) as typeof proof).fixture && shaFixture(proof), expectedExit: proof.expectedExit, assertions: proof.assertions },
		text: criterion,
	});
	const u0 = mk('u0', red, 'timer-red'), u1 = mk('u1', green, 'timer-green');
	u1.after = ['u0'];
	const authority = { sourceDigest: 'a'.repeat(64), recovery: true, criteria: [{ id: 'u0', text: u0.text }, { id: 'u1', text: u1.text }], units: [u0, u1] } as unknown as PlanAuthority;
	const obligations = catalogObligations(authority)!;
	assert.ok(obligations && obligations.length === 2);
	const redFacts = obligations[0]!, greenFacts = obligations[1]!;
	assert.ok(redFacts.required[0]!.choice.includes(redSource().replace(/\n/g, '\\n')), 'timer-red required decision embeds exact canonical test source (\\n-escaped single line)');
	assert.ok(redFacts.required[0]!.choice.includes('AST') && redFacts.required[0]!.choice.includes('__file__'), 'timer-red forbids __file__ drift');
	assert.ok(greenFacts.required[0]!.choice.includes('sys.argv[1]') && greenFacts.required[0]!.choice.includes('sys.argv[2:]'), 'timer-green names exact argv positions');
	for (const c of greenFacts.cases) assert.ok(!c.input.includes('<out>'), 'no <out> placeholder that misreads report as subcommand');
	void ambiguousVariant;
});

import { createHash } from 'node:crypto';
import { timerTestSource } from '../lib/adaptive/check-template-timer.ts';
function redSource() { return timerTestSource.trim(); }
function ambiguousVariant() {
	return redSource().replace("'timer.py'", "'os.path.join(os.path.dirname(__file__), \"timer.py\")'").replace('import sys', 'import sys, os');
}
function extractExpected(fixture: string) {
	const m = /^expected = (.*)$/m.exec(fixture);
	assert.ok(m);
	return JSON.parse(m![1]!);
}
function shaFixture(proof: { fixture: string }) {
	return createHash('sha256').update(proof.fixture).digest('hex');
}
