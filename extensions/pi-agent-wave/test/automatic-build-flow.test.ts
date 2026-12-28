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
	const start = (task:string, adaptiveBuild?:unknown, implementationSpec?:boolean) => store.initRun('sample','build',task,policy,undefined,{...options,adaptiveBuild,...(implementationSpec !== undefined ? {implementationSpec} : {})});
	return {repo,store,dbPath,start,options};
}

for (const workspaceModel of ['projection','branch'] as const) test(`marked ordinary ${workspaceModel} requires exact retained design after reopen`, t => {
	const {dbPath,options} = fixture(t);
	const owner = new GraphStore({dbPath, prepareSpecifications: true});
	const {runId} = owner.initRun('sample','build',locale,policy,undefined,{...options,workspaceModel,adaptiveBuild:{version:2,mode:'off'}});
	owner.close();
	const store = new GraphStore({dbPath});
	t.after(() => store.close());
	store.buildWorkspace(runId);
	const op = store.next(runId).operations[0]!;
	const identity = createHeadlessAcpxAttemptIdentity({runId,operationId:op.id,role:'thinker',modelAttempt:0,transientAttempt:0,selectedModel:model,agent:'codex'});
	const {attemptKey, sessionName:sessionId} = identity;
	store.beginRuntimeAttempt({identity,sessionId,requestId:null,policyDigest:store.policy(runId).digest});
	const slices = [{id:'locale',name:'Locale',task:'Set locale',ownedPaths:['settings.json']}];
	const recipe = {version:1,unitId:'locale',kind:'configuration',obligations:['locale'],artifacts:[{path:'settings.json',action:'create',symbol:'locale'}],
		collaborators:[],cases:[{id:'locale',input:'read settings',expect:'en-GB'}],exclusions:['dependencies'],
		decisions:[{choice:'Use JSON',basis:'convention',strength:'suggested'}],steps:[{op:'configure',target:0,detail:'Set locale to en-GB'}],
		done:{proofRefs:[],predicate:'existing-review-and-test-gates'}};
	const answer = store.retainRuntimeContent(Buffer.from(JSON.stringify({slices,design:{spans:[{id:'locale',start:0,end:Buffer.byteLength(locale),shared:false}],recipes:[recipe]}})));
	store.settleRuntimeAttempt({attemptKey,outcome:{kind:'exited',exitCode:0},observation:{sessionId,requestId:'1',sessionOrigin:'created',captureStatus:'complete',manifest:null},candidate:{kind:'research',answer,sources:[]}});
	const accept = (payload:object) => store.decideRuntimeCandidate({attemptKey,decision:'accepted',reason:'one locale',payload:{...payload}});
	assert.throws(() => accept({slices}),/SPEC_BINDING_STALE/);
	const brief = decisionBrief(store,runId,op.id,store.runtimeAttempt(attemptKey));
	accept(Reflect.get(Object(brief.decide),'payload'));
	const implementation = store.next(runId).operations[0]!;
	assert.deepEqual(store.scopedOperation(implementation)?.recipe,recipe);
	assert.throws(() => store.scopedOperation({...implementation,task:'foreign'}),/SPEC_BINDING_STALE/);
});

test('marked v1 binds frozen fixtures and retained recipe without adapting feedback', t => {
	const {store,dbPath,options} = fixture(t);
	const input = {...store.retainRuntimeContent(Buffer.from('pass')),name:'check.py',sourcePath:join(options.dispatchWorkspaceRoot,'check.py')};
	const proof = {fixture:input.name,digest:input.sha256,expectedExit:0,assertions:[{key:'status',equals:'passed'}]};
	const manifests = {timer:{required:{ok:['proof']},checks:{proof}}};
	const owner = new GraphStore({dbPath,v1Manifests:manifests});
	const {runId} = owner.initRun('sample','build','timer',policy,undefined,{...options,adaptiveBuild:{version:1,enabled:true},inputs:[input]});
	owner.close();
	const op = store.next(runId).operations[0]!;
	const identity = createHeadlessAcpxAttemptIdentity({runId,operationId:op.id,role:'thinker',modelAttempt:0,transientAttempt:0,selectedModel:model,agent:'codex'});
	const {attemptKey, sessionName:sessionId} = identity;
	store.beginRuntimeAttempt({identity,sessionId,requestId:null,policyDigest:store.policy(runId).digest});
	const paths = ['timer.py'];
	const steps = [{id:'one',goal:'prove',paths,criteria:['ok'],checks:['proof'],after:[],fallback:[]}];
	const slices = [{id:'timer',name:'Timer',task:'timer',ownedPaths:paths,steps}];
	const recipes = [{version:1,unitId:'ok',kind:'implementation',obligations:['ok'],artifacts:[{path:'timer.py',action:'create',symbol:'status'}],
		collaborators:[],cases:[{id:'status',input:'read status',expect:'passed'}],exclusions:['dependencies'],
		decisions:[{choice:'Use JSON',basis:'convention',strength:'suggested'}],steps:[{op:'define',target:0,detail:'Return status'}],
		done:{proofRefs:['proof'],predicate:'all-authorized-proofs-match'}}];
	const answer = store.retainRuntimeContent(Buffer.from(JSON.stringify({slices,recipes})));
	store.settleRuntimeAttempt({attemptKey,outcome:{kind:'exited',exitCode:0},observation:{sessionId,requestId:'1',sessionOrigin:'created',captureStatus:'complete',manifest:null},candidate:{kind:'research',answer,sources:[]}});
	const accept = (payload:Record<string,unknown>) => store.decideRuntimeCandidate({attemptKey,decision:'accepted',reason:'one timer',payload});
	assert.throws(() => accept({slices,manifests}),/SPEC_BINDING_STALE/);
	const brief = decisionBrief(store,runId,op.id,store.runtimeAttempt(attemptKey));
	accept(Reflect.get(Object(brief.decide),'payload'));
	const implementation = store.next(runId).operations[0]!;
	assert.deepEqual(store.v1Envelope(implementation,model)?.plan.specifications.one.recipes,recipes);
	assert.equal(store.v1Envelope({...implementation,fix_iteration:1},model),undefined);
});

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

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonical, runtimeDigest } from '../lib/runtime-results.ts';

// Seed the reader without exposing an initialization switch or touching a live graph.
test('marked graph: retained recipe survives digest approval and reopen; tampered design blocks dispatch', async t => {
	const {store,options,dbPath} = fixture(t);
	const owner = new GraphStore({dbPath, specificationCatalog: authority => authority.units.map(u => ({
		id:'locale',unitId:u.id,kind:'configuration',artifacts:[{path:'settings.json',action:'create',symbol:'locale'}],
		collaborators:[],cases:[{id:'locale',input:'read settings',expect:'en-GB'}],exclusions:['dependencies'],required:[],
	}))});
	const {runId} = owner.initRun('sample','build',locale,policy,undefined,options);
	owner.close();
	const db = new DatabaseSync(dbPath);
	t.after(() => db.close());
	const decision = JSON.parse(String(db.prepare('SELECT decision_json FROM automatic_runs WHERE run_id=?').get(runId)!.decision_json));
	const graph = JSON.parse(String(db.prepare('SELECT definition_json FROM graphs WHERE run_id=?').get(runId)!.definition_json));
	const unit = decision.sealed.authority.units[0];
	const facts = { unitId: unit.id, kind: 'configuration', artifacts: [{ path: 'settings.json', action: 'create', symbol: 'locale' }],
		collaborators: [], cases: [{ id: 'locale', input: 'read settings', expect: 'en-GB' }], exclusions: ['dependencies'] };
	assert.equal(decision.sealed.implementationSpecVersion, 1);
	assert.deepEqual(decision.sealed.obligations,[{ ...facts, id: 'locale', required: [] }]);
	const op = store.next(runId).operations[0]!;
	const identity = createHeadlessAcpxAttemptIdentity({runId,operationId:op.id,role:'thinker',modelAttempt:0,transientAttempt:0,selectedModel:model,agent:'codex'});
	const {attemptKey, sessionName:sessionId} = identity;
	store.beginRuntimeAttempt({identity,sessionId,requestId:null,policyDigest:store.policy(runId).digest});
	const proposal = store.automaticProposal(runId)!;
	assert.deepEqual(proposal.obligations, decision.sealed.obligations);
	const recipe = { ...facts, version: 1, obligations: ['locale'], decisions: [{choice:'Use JSON',basis:'convention',strength:'suggested'}],
		steps: [{op:'configure',target:0,detail:'Set locale to en-GB'}],done:{proofRefs:[unit.checkId],predicate:'all-authorized-proofs-match'} };
	const revised = {sourceDigest:proposal.sourceDigest,units:[{...proposal.units[0],recipe}]};
	const budget = {calls:1,tokens:200,requiredTokens:200,remainingMs:2000,requiredMs:1000};
	let sends = 0;
	const respond = async () => { sends++; return revised; };
	const concurrent = new GraphStore({dbPath});
	try {
		const results = await Promise.all([store,concurrent].map(s => s.rehearsePlannerCorrection(attemptKey,proposal,budget,respond)));
		assert.equal(sends,1);
		assert.deepEqual(results.map(r => r.ok),[true,false]);
		assert.equal(store.runtimeAttempt(attemptKey).candidate,null);
	} finally { concurrent.close(); }
	const answer = store.retainRuntimeContent(Buffer.from(JSON.stringify(revised)));
	store.settleRuntimeAttempt({attemptKey,outcome:{kind:'exited',exitCode:0},observation:{sessionId,requestId:'1',sessionOrigin:'created',captureStatus:'complete',manifest:null},candidate:{kind:'research',answer,sources:[]}});
	const plan = store.previewAutomaticPlan(attemptKey)!;
	assert.deepEqual(plan.recipes,[recipe]);
	assert.deepEqual(decisionBrief(store,runId,op.id,store.runtimeAttempt(attemptKey)).proposal,plan);
	store.decideRuntimeCandidate({attemptKey,decision:'accepted',reason:'one locale',payload:{digest:plan.digest}});
	const implementation = store.next(runId).operations[0]!;
	const reopened = new GraphStore({dbPath});
	try {
		assert.deepEqual(reopened.automaticOperation(implementation)?.plan.design,plan);
		assert.throws(() => db.prepare('UPDATE runtime_decisions SET payload_json=? WHERE attempt_key=?').run(canonical({...plan,recipes:[]}),attemptKey), /immutable/);
		decision.sealed.revision = '0'.repeat(40);
		decision.sealed.obligations[0].id = 'changed';
		graph.automaticDigest = runtimeDigest(decision);
		db.prepare('UPDATE automatic_runs SET decision_json=? WHERE run_id=?').run(canonical(decision),runId);
		db.prepare('UPDATE graphs SET definition_json=?,sha256=? WHERE run_id=?').run(JSON.stringify(graph),createHash('sha256').update(JSON.stringify(graph)).digest('hex'),runId);
		assert.throws(() => reopened.automaticOperation(implementation), /SPEC_REFERENCE_INVALID/);
	} finally { reopened.close(); }
});

const grouped = `## US-001: Locale\n- ${locale}\n- ${locale}`;
for (const task of [locale, 'Implement contract.md', grouped]) test(`A05/A06/A25: ${task} — seal, compile, preview and atomically accept`, t => {
	const {store,start} = fixture(t);
	if (task === grouped) {
		process.env.PI_WAVE_ADAPTIVE_PROFILES = JSON.stringify({byModel:{[model]:'cohesive'}});
		// A split can consume all three checks, leaving no replay reserve.
		process.env.PI_WAVE_ADAPTIVE_RECOVERY = '0';
	}
	const {runId} = start(task, undefined, false);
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
