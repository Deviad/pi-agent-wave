import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphStore } from '../store.ts';
import { automaticView } from '../lib/adaptive/automatic-view.ts';
import { decisionBrief, previewPreparedRun, watchRun, renderWatch, renderFollow } from '../index.ts';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';

const locale = 'Set the default locale in settings.json to en-GB.';
const timer = 'Preserve command status and report private elapsed time in timer.py with a failing test in tests/test_timer.py.';
const model = 'openai-codex/gpt-5.6-sol';
const policy = { input: { kind: 'model' as const, model, reason: 'offline' }, routes: BUILD_GRAPH.nodes.map(({ role }) => ({
	role, tier: 'exact', chain: [model], thinking: 'high', session: true, capabilityFloor: 'planning', selectionSource: 'model', promoted: false, promotionReason: null })) };

function fixture(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'decompose-')));
	const old = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = join(dir,'agent');
	process.env.PI_WAVE_AUTOMATIC_BUILD = '1';
	process.env.PI_WAVE_ADAPTIVE_RECOVERY = '1';
	const repo = join(dir, 'source');
	execFileSync('git', ['init','-q',repo]);
	writeFileSync(join(repo,'contract.md'), `# US-001: Timer\n- [ ] ${timer}\n`);
	execFileSync('git',['-C',repo,'add','contract.md']);
	execFileSync('git',['-C',repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','init']);
	const dbPath = join(dir,'graph.db');
	const store = new GraphStore({dbPath});
	t.after(() => { store.close(); process.env = old; rmSync(dir,{recursive:true,force:true}); });
	const options = {dispatchWorkspaceRoot:repo};
	const start = (task:string, adaptiveBuild?:unknown) => store.initRun('sample','build',task,policy,undefined,{...options,adaptiveBuild});
	return {repo,store,dbPath,start,options};
}

test('A01/A28: omission selects automatic planning without an environment switch', t => {
	const {store,start} = fixture(t);
	delete process.env.PI_WAVE_AUTOMATIC_BUILD;
	assert.equal(store.automaticView(start(locale).runId)?.mode, 'auto');
	process.env.PI_WAVE_AUTOMATIC_BUILD = 'typo';
	assert.throws(() => start(locale), /PI_WAVE_AUTOMATIC_BUILD/);
});

test('A01/A14/A28 automatic init freezes the approved bytes; rollback affects new requests only', t => {
	const {store, dbPath, start} = fixture(t);
	assert.throws(() => start('Return the requested signed purchase order in invoice.py.'), /needs_approval|needs_clarification/);
	assert.throws(() => start('Implement absent.md'), /needs_clarification/);
	const {runId} = start(locale);
	assert.equal(store.automaticView(runId)?.mode,'auto');
	assert.equal(store.runInputs(runId).length,1);
	assert.equal(store.automaticView(start(locale,{version:2,mode:'off'}).runId)?.reason,'opt-out');
	process.env.PI_WAVE_AUTOMATIC_BUILD = '0';
	assert.equal(store.automaticView(start(locale).runId)?.reason,'rollout-disabled');
	const reopened = new GraphStore({dbPath});
	try {
		assert.equal(reopened.automaticView(runId)?.mode,'auto');
		assert.deepEqual(reopened.runInputs(runId),store.runInputs(runId));
	} finally { reopened.close(); }
});

test('A03/A04: committed document scope is explicit, never inferred from mentions', t => {
	const {repo, start, store} = fixture(t);
	writeFileSync(join(repo,'contract.md'), [1,2,3].map(n => `## US-00${n}: Locale\n- ${locale}`).join('\n'));
	execFileSync('git',['-C',repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qam','requirements']);
	for (const request of ['Implement US-001 from contract.md#US-002', 'Implement US-001 from contract.md, other.md',
		'Implement contract.md US-001, other.md US-002', 'Implement contract.md#US-001, other.md',
		'Implement all except US-002 from contract.md', 'Implement US-001 through US-003 from contract.md',
		'Implement contract.md US-001 but do not change the locale', 'Implement contract.md\nexcept US-002']) {
		assert.throws(() => start(request), /needs_clarification.*scope/i, request);
	}
	for (const request of ['Implement US-002 from contract.md', 'Implement contract.md US-002', 'Implement contract.md#US-002']) {
		assert.equal(store.automaticView(start(request).runId)?.storyId,'us-002');
	}
	writeFileSync(join(repo,'other.md'), `## US-001: Timer\n- ${timer}\n`);
	execFileSync('git',['-C',repo,'add','other.md']);
	execFileSync('git',['-C',repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','second contract']);
	const {runId} = start('Implement contract.md#US-001, other.md#US-001');
	assert.equal(store.runInputs(runId).length, 3);
});

test('A04: an unmatched title-equivalent description blocks initialization beside a known check', t => {
	const {repo,start} = fixture(t);
	writeFileSync(join(repo,'contract.md'), `## US-001: Automatic rejection of unsigned requests\nDescription: As a service I want automatic rejection of unsigned requests.\n- ${locale}`);
	execFileSync('git',['-C',repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qam','requirements']);
	assert.throws(() => start('Implement contract.md'), /needs_approval|needs_clarification/);
});

test('A07: trusted model and task profiles freeze at init; task limits never widen a narrow route', t => {
	const {store,start} = fixture(t);
	const prepare = () => store.adaptiveBuild(start(locale).runId)!;
	delete process.env.PI_WAVE_ADAPTIVE_PROFILES;
	const narrow = prepare();
	assert.equal(narrow.routes[model]!.profile, 'narrow');
	process.env.PI_WAVE_ADAPTIVE_PROFILES = JSON.stringify({byModel:{[model]:'cohesive'},byTask:{small:'narrow'}});
	const {runId} = start(locale);
	const frozen = store.adaptiveBuild(runId)!;
	assert.equal(frozen.routes[model]!.profile,'cohesive');
	assert.equal(frozen.taskRoutes.small![model]!.profile,'narrow');
	assert.notEqual(frozen.digest,narrow.digest);
	process.env.PI_WAVE_ADAPTIVE_PROFILES = JSON.stringify({byTask:{small:'cohesive'}});
	assert.equal(prepare().taskRoutes.small![model]!.profile, 'narrow');
	assert.deepEqual(store.adaptiveBuild(runId),frozen);
	for (const value of ['not json', '{"defaults":{"maxSteps":1000}}', '{"byModel":{"unknown":"fast"}}']) {
		process.env.PI_WAVE_ADAPTIVE_PROFILES = value;
		assert.throws(prepare,/adaptive_build/);
	}
});

test('read-only preparation matches initialized status without storing a request or a graph', t => {
	const {store,start,repo,dbPath} = fixture(t);
	const preview = (task:string,hostServices?:string[]) => previewPreparedRun(store,{story:'sample',graph:'build',task,hostServices},policy,repo);
	const first = preview(locale);
	assert.equal(first.status,'ready');
	assert.match(first.display!,/mode auto/);
	assert.match(preview(locale,['reader']).display!,/ordinary .*services/);
	assert.throws(() => preview('Return the requested signed purchase order in invoice.py.'), /needs_approval|needs_clarification/);
	assert.ok(!existsSync(join(dirname(dbPath),'agent','automatic-approvals')));
	assert.ok(!existsSync(join(dirname(dbPath),'runtime-content')));
	const {runId} = start(locale);
	assert.ok(renderWatch(watchRun(store,runId)).includes(first.display!));
	assert.ok(renderFollow(watchRun(store,runId)).join(' ').includes('mode auto'));
});

const grouped = `## US-001: Locale\n- ${locale}\n- ${locale}`;
for (const task of [locale, 'Implement contract.md', grouped]) test(`A05/A06/A25: ${task} — seal, compile, preview and atomically accept`, t => {
	const {store,start} = fixture(t);
	if (task === grouped) {
		process.env.PI_WAVE_ADAPTIVE_PROFILES = JSON.stringify({byModel:{[model]:'cohesive'}});
		// A split can consume all three checks, leaving no replay reserve.
		process.env.PI_WAVE_ADAPTIVE_RECOVERY = '0';
	}
	const {runId} = start(task);
	const op = store.next(runId).operations[0]!;
	const identity = createHeadlessAcpxAttemptIdentity({runId,operationId:op.id,role:'thinker',modelAttempt:0,transientAttempt:0,selectedModel:model,agent:'codex'});
	const {attemptKey, sessionName:sessionId} = identity;
	store.beginRuntimeAttempt({identity,sessionId,requestId:null,policyDigest:store.policy(runId).digest});
	const proposal = store.automaticProposal(runId)!;
	assert.equal(proposal.units.length,task === locale ? 1 : 2);
	const answer = store.retainRuntimeContent(Buffer.from(JSON.stringify(proposal)));
	store.settleRuntimeAttempt({attemptKey,outcome:{kind:'exited',exitCode:0},observation:{sessionId,requestId:'1',sessionOrigin:'created',captureStatus:'complete',manifest:null},candidate:{kind:'research',answer,sources:[]}});
	const compiled = store.previewAutomaticPlan(attemptKey)!;
	assert.equal(compiled.slices.length,1);
	const brief = decisionBrief(store,runId,op.id,store.runtimeAttempt(attemptKey));
	assert.deepEqual(Reflect.get(Object(brief.decide),'payload'),{digest:compiled.digest});
	assert.doesNotMatch(String(brief.note),/payload.slices/);
	assert.deepEqual(brief.proposal,compiled);
	assert.ok(String(brief.note).includes(compiled.slices[0]!.steps[0]!.id));
	const decide = (digest:string) => store.decideRuntimeCandidate({attemptKey,decision:'accepted',reason:'same files and sequential proof',payload:{digest}});
	assert.throws(() => decide('0'.repeat(64)),/digest/);
	assert.equal(store.getState(runId).currentNode,'thinker_plan');
	decide(compiled.digest);
	const implement = store.next(runId).operations[0]!;
	assert.equal(implement.node,'implement');
	assert.deepEqual(store.adaptivePlan(runId,implement.slice_id!)?.slice,compiled.slices[0]);
	const facts = store.automaticView(runId,implement.id)!;
	if (task === grouped) {
		const [parent] = compiled.slices[0]!.steps;
		assert.equal(parent!.fallback.length, 2);
		const view = (step: string, verified: number) => automaticView(facts, {
			sequence: 1, at: 1, calls: 1, phase: 'provider', snapshot: 'inline', reads: 0, repeats: 0, correction: false, reason: null,
			adaptive: { step, event: 'step_verified', verified, verifiedAt: 1, queued: null, callsLeft: 1, timeLeft: 1 },
		})!;
		assert.match(view(parent!.id, 2), /verified 2 · remaining 0/);
		const child = proposal.units[0]!.id;
		assert.ok(view(child, 1).includes(`story us-001 · step ${child} · verified 1 · remaining 1`));
	} else assert.equal(facts.steps.length,proposal.units.length);
	assert.throws(() => decide('0'.repeat(64)),/digest/);
});

for (const [name, mode, scenario] of [['timer', 'auto'], ['timer', 'off'], ['locale', 'auto'],
	['locale', 'off'], ['locale', 'auto', 'novel'], ['timer', 'auto', 'second']] as const) {
	const novel = scenario === 'novel';
	const second = scenario === 'second';
	test(second ? 'A25 earlier repair stays bound to its own findings after another accepted FAIL' :
		novel ? 'A22 novel repair is blocked before the graph creates an undispatchable implementation' :
		`A27 ${name} ${mode}: interrupted implementation, accepted projection repair and publication (simulated guest)`, t => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'graph-journey-')));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const result = execFileSync(process.execPath, ['--experimental-strip-types',
			new URL('./support/automatic-journey.ts', import.meta.url).pathname, name, mode, '--simulate-guest'], {
			cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: join(root, 'agent'),
				DELEGATE_GRAPH_DB: join(root, 'graph.db'), PI_WAVE_AUTOMATIC_BUILD: '1', PI_WAVE_ADAPTIVE_RECOVERY: '1',
				TEST_NOVEL_REPAIR: novel ? '1' : '0', TEST_SECOND_REPAIR: second ? '1' : '0' },
		});
		assert.deepEqual(JSON.parse(result), second ? { repairs: 2 } : novel ? { blocked: 'needs_approval' } : { graphOutcome: 'terminal', publication: 'applied',
			gates: ['review FAIL', 'review PASS', 'test GREEN', 'audit PASS'] });
	});
}
