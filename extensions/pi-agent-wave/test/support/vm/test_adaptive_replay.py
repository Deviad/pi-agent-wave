"""Real broker, journals, retention and collection with offline worker, guest and graph-row doubles."""
import base64
import copy
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import threading
import unittest
from unittest.mock import patch

PACKAGE = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(PACKAGE / 'scripts'), str(PACKAGE / 'lib')]
import delegate_core
import vm_broker as broker
import vm_dispatch as dispatch


def encoded(text):
    return base64.b64encode(text.encode()).decode()


def step(name, checks):
    return dict(id=name, goal='Add ' + name, criteria=[name], paths=['a'], checks=checks, fallback=[], after=[])


class Replay(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        plan = dict(steps=[step('red', ['missing']), step('green', ['works'])], maxSteps=6, maxDepth=1,
                    maxProviderCalls=4, stepWallMs=1000, thresholds=[70, 85, 95, 100], reserveMs=1000)
        checks = {key: dict(fixture=key, expectedExit=int(key == 'missing'), digest=hashlib.sha256(key.encode()).hexdigest(),
                            assertions=[dict(key='assertion', equals=key)]) for key in ('missing', 'works')}
        self.auto = dict(version=2, slice='slice', binding='a' * 64, recovery=True)
        self.env = dict(run='run', operation='impl', plan=plan, checks=checks, automatic=self.auto,
                        deadline=time.monotonic_ns() + 60_000_000_000)
        self.spec = dict(source={'a': '0'}, owned=['a'], protected=[], inputs={key: encoded(key) for key in checks},
                         attempt='first', revision='base', graphNode='implement', model='fixture/test', readOnly=False,
                         policy=dispatch.POLICY, workflow=dict(graph='build', inputBudget=48000), images='unused', adaptive=self.env)
        self.asked = []
        self.booted = []
        self.fail_check = False
        self.interrupt = broker.ProviderFailure('VM provider HTTP 429 rate limited')
        self.stop = None
        for mock in (patch.object(broker, 'ask', self.ask), patch.object(broker, 'prepare'),
                     patch.object(broker, 'boot', self.boot), patch.object(broker, 'schema', return_value={}),
                     patch.object(delegate_core, 'graph_db_path', return_value=self.root / 'graph.db')):
            mock.start()
            self.addCleanup(mock.stop)

    def ask(self, spec, payload, *args, **kwargs):
        data = json.loads(payload)
        self.asked.append((data['currentStep']['id'], data['verifiedCriteria'], data['remainingCalls']))
        if data['currentStep']['id'] == self.stop:
            raise broker.AdaptiveStop('length')
        if self.interrupt and data['currentStep']['id'] == 'green':
            raise self.interrupt
        return dict(program='edit', answer='observed')

    def boot(self, root, **request):
        if request['kind'] == 'validate':
            return ['valid', 0, 0]
        command = request['command']
        text = request['source']['a']
        self.booted.append((request['attempt'], command, text))
        if request['kind'] == 'execute':
            return 0, '', {'a': encoded(text + '1' if command == 'edit' else text)}
        return dict(status=int(command == 'missing'), output=json.dumps(dict(setup='ok', assertion='other' if self.fail_check else command)),
                    tree={'a': encoded(text)})

    def execute(self, directory=None, stream=None, pages=None):
        spec = self.spec
        path = (directory or self.root / spec['attempt']) / 'vm.json'
        path.parent.mkdir(mode=0o700)
        if pages is not None:
            spec['workflow']['pagesDigest'] = hashlib.sha256(pages).hexdigest()
            with path.with_name('workflow-pages.json').open('xb') as private:
                private.write(pages)
            path.with_name('workflow-pages.json').chmod(0o600)
        path.write_text(json.dumps(spec))
        self.resource = dict(vm_request=str(path), acpx_attempt_key=spec['attempt'], base_revision='base', read_only=False,
                             run_id='run', operation_id='impl', vm_adaptive=dispatch.adaptive_binding(spec))
        prior = set(threading.enumerate())
        try:
            if stream is not None:
                request = dict(id=2, method='session/prompt', params=dict(sessionId=spec['attempt'], prompt=[dict(text='timer')]))
                with patch.object(sys, 'stdin', io.StringIO(json.dumps(request))), patch.object(sys, 'stdout', stream):
                    return broker.serve(path)
            return broker.execute(path, spec, ['timer'])
        finally:
            for thread in set(threading.enumerate()) - prior:
                thread.join(5)
                self.assertFalse(thread.is_alive(), thread.name)

    def archive(self):
        with self.assertRaisesRegex(broker.ProviderFailure, '429'):
            self.execute()
        self.assertEqual(delegate_core.retain_adaptive_chain(self.resource), [])
        attempt = hashlib.sha256(self.spec['attempt'].encode()).hexdigest()
        self.archive_path = self.root / 'evidence/run' / ('adaptive-' + attempt)
        self.auto['replay'] = dict(directory=str(self.archive_path), attempt=attempt, elapsedMs=100,
                                   head=json.loads((self.archive_path / 'adaptive/ledger/head').read_text()))
        self.spec['attempt'] = 'replacement'
        self.interrupt = False
        self.asked.clear()
        self.booted.clear()

    def interrupted_worker(self):
        key = 'run:impl:implementer:0:0:fixture/test:pi'
        self.spec['attempt'] = key
        run = self.root / 'runs/delegate-graph-herdr-fixture'
        run.mkdir(mode=0o700, parents=True)
        attempt = run / 'pi'
        stream = io.StringIO()
        self.execute(attempt, stream)
        result = attempt / 'worker-result.json'
        output = attempt / 'runtime-output'
        output.mkdir()
        (output / 'worker.stdout.ndjson').write_text(stream.getvalue())
        observation = dict(attemptKey=key, outcome=dict(kind='failed', exitCode=1, error='worker exited 1'), capture={})
        result.write_text(json.dumps(dict(schemaVersion=2, resultContract='runtime-v1', attemptKey=key,
                                          outputDir=str(output), output=observation)))
        self.resource.update(agent='pi', tab=None, pane=None, node='implement', execution='acpx-vm', run_dir=str(run),
                             attempt_dir=str(attempt),
                             vm_request=str(attempt / 'vm.json'), worker_result=str(result), acpx_home=str(run / 'home'),
                             attempt_identity=dict(runId='run', operationId='impl', presentation=dict(kind='headless')))
        return run

    def settle_interruption(self, run, processes=''):
        closed = dict(processExitCode=0, closed=True, noSession=True)
        with patch.object(delegate_core, 'using_herdr', return_value=False), \
                patch.object(delegate_core, 'run_acpx_again', return_value=closed), \
                patch.object(delegate_core, 'run', return_value=subprocess.CompletedProcess([], 0, stdout=processes)), \
                patch.object(delegate_core, 'abort_acpx_attempt', return_value=[]) as abort:
            result = delegate_core.settle_runtime_attempt(run, self.resource)
        abort.assert_not_called()
        self.assertEqual(Path(result['diagnosticsPath']).parent.resolve(), run.resolve())
        return result

    def test_deadline_with_unfenced_worker_keeps_failure_but_no_cleanup_proof(self):
        self.interrupt = subprocess.TimeoutExpired('provider', 1)
        run = self.interrupted_worker()
        result = self.settle_interruption(run, f'123 worker {run / "pi"}')
        settlement = json.loads(Path(result['settlementEvidencePath']).read_bytes())
        self.assertEqual(settlement['outcome'], dict(kind='failed', exitCode=1, error='VM proposal deadline exceeded'))
        self.assertIsNone(settlement['candidate'])
        self.assertIsNone(result['cleanupEvidencePath'])
        self.assertIn('ownedProcessesAbsent', str(result['postSettlementFailures']))

    def test_provider_stop_settles_and_pins_real_archive(self):
        run = self.interrupted_worker()
        result = self.settle_interruption(run)
        self.assertEqual(result['postSettlementFailures'], [])
        self.assertFalse((run / 'pi').exists())
        settlement = json.loads(Path(result['settlementEvidencePath']).read_bytes())
        self.assertIsNone(settlement['candidate'])
        self.assertEqual(settlement['outcome'], dict(kind='failed', exitCode=1, error='VM provider HTTP 429 rate limited'))
        # Only the graph rows are synthetic. Read the actual published bytes, cleanup and retained head.
        grant = subprocess.check_output(['node', '--experimental-strip-types', '--input-type=module', '-e', '''
            import {captureReplayPin, replayGrant} from './lib/adaptive/replay-grant.ts';
            import {classifyFailure} from './retry.ts';
            import {readFileSync, copyFileSync} from 'node:fs';
            import {dirname} from 'node:path';
            const [run, dbPath] = process.argv.slice(1);
            const {attemptKey, outcome, observation} = JSON.parse(readFileSync(run+'/runtime-settlement-pi.json'));
            if (classifyFailure(outcome.error).reason !== 'http-429') throw Error('lost retry cause');
            const prior = {attemptKey, outcome, observation, agentId:'a', runId:'run', operationId:'impl',
                startedAt:'2026-01-01T00:00:00Z', finishedAt:'2026-01-01T00:00:01Z'};
            const agent = {id:'a', name:'pi', acpx_attempt_key:attemptKey, transport:'headless', run_directory:run,
                acpx_cancel_script:run+'/pi/cancel', acp_agent:'pi', selected_model:'fixture/test'};
            const op = {node:'implement', run_id:'run', id:'impl', slice_id:'slice', owned_paths_json:'["a"]'};
            Object.assign(op, {model_attempt:0, transient_attempts:0, round:1, fix_iteration:0, status:'pending'});
            const event = (id,type,data)=>({id,type,operation_id:op.id,ts:prior.startedAt,payload_json:JSON.stringify(data)});
            const history = [event(1,'dispatch_claimed',{modelAttempt:0,transientAttempt:0,services:[],allowReplacement:true})];
            const store = {dbPath, runtimeAttempt:()=>prior, getOperation:()=>op, agents:()=>[agent], events:()=>history,
                priorAutomaticAttempt:()=>prior, dispatchInfo:()=>({waiting:false,claimed:false}), review:()=>null,
                getRun:()=>({supervisor_session_id:'session',dispatch_workspace_root:run}),
                getState:()=>({status:'active',graph:'build',currentNode:'implement',round:1,fixIteration:0})};
            const replayPin = captureReplayPin(store, attemptKey);
            if (!replayPin) throw Error('missing replay pin');
            for (const file of ['runtime-settlement-pi.json','cleanup-pi.json'])
                copyFileSync(run+'/'+file,dirname(dbPath)+'/evidence/run/'+file);
            history.push(event(2,'runtime_attempt_settled',{attemptKey,replayPin}),
                event(3,'retry',{previousAttemptKey:attemptKey,modelAttempt:0,retryAttempt:1}));
            prior.supersededAt = prior.finishedAt;
            op.transient_attempts = 1;
            console.log(JSON.stringify(replayGrant(store,op,true)));
        ''', str(run), str(self.root / 'graph.db')], cwd=PACKAGE)
        self.auto['replay'] = json.loads(grant)
        self.spec['attempt'] = 'replacement'
        self.interrupt = False
        self.asked.clear()
        self.execute()
        self.assertEqual(self.asked, [('green', ['red'], 2)])
        self.assertEqual(dispatch.collect(self.resource)[1]['edits'], {'a': '011'})

    def test_bogus_debits_cannot_authenticate_a_provider_stop_or_prefix(self):
        from adaptive.chain_verifier import ChainVerifier
        from adaptive.checkpoint_store import CheckpointStore, digest
        plan = self.env['plan']
        for index, charges in enumerate(([('calls', 2)], [('calls', True)], [('unknown', 1)],
                                         [('reads', 1), ('calls', 1)], [('corrections', 1), ('calls', 1)])):
            with self.subTest(charges=charges):
                root = self.root / str(index)
                root.mkdir()
                store = CheckpointStore(root / 'ledger', dict(spec=self.spec, plan=plan))
                head = store.append(store.load()[0], dict(kind='activate', ordinal=1, step='red', base=digest(self.spec['source'])))
                for resource, count in charges:
                    head = store.append(head, dict(kind='debit', resource=resource, count=count, step='red'))
                verifier = ChainVerifier(root, self.spec, plan, None)
                with self.assertRaisesRegex(ValueError, 'adaptive_debit_mismatch'):
                    verifier.collect()
                with self.assertRaisesRegex(ValueError, 'adaptive_debit_mismatch'):
                    verifier.collect(dict(head=head))

    def test_typed_stop_without_matching_worker_does_not_publish(self):
        run = self.interrupted_worker()
        path = Path(self.resource['worker_result'])
        original = json.loads(path.read_bytes())
        for change in (dict(attemptKey='foreign'), dict(outputDir=str(run)),
                       dict(output=dict(original['output'], outcome=dict(kind='cancelled', signal=None)))):
            path.write_text(json.dumps(dict(original, **change)))
            with self.subTest(change=change), patch.object(delegate_core, 'using_herdr', return_value=False), \
                    patch.object(delegate_core, 'abort_acpx_attempt', return_value=[]), \
                    self.assertRaisesRegex(delegate_core.DelegateError, '429'):
                delegate_core.settle_runtime_attempt(run, self.resource)
            self.assertFalse((run / 'runtime-settlement-pi.json').exists())

    def test_ambiguous_interruption_does_not_publish(self):
        self.interrupt = ValueError('VM provider HTTP 429 rate limited')
        run = self.interrupted_worker()
        with patch.object(delegate_core, 'using_herdr', return_value=False), \
                patch.object(delegate_core, 'abort_acpx_attempt', return_value=[]), \
                self.assertRaisesRegex(delegate_core.DelegateError, 'VM settlement refused'):
            delegate_core.settle_runtime_attempt(run, self.resource)
        self.assertFalse((run / 'runtime-settlement-pi.json').exists())

    def test_split_is_preserved_and_exhausted_leaf_stops(self):
        self.env['checks'].pop('missing')
        self.env['plan']['steps'][0]['checks'] = ['works']
        group = step('group', ['works'])
        group.update(criteria=['red', 'green'], fallback=self.env['plan']['steps'])
        self.env['plan']['steps'] = [group]
        self.stop = 'group'
        self.archive()
        self.execute()
        self.assertEqual(self.asked, [('green', ['red'], 1)])
        self.assertEqual(dispatch.collect(self.resource)[1]['edits'], {'a': '011'})
        self.spec['attempt'] = 'another'
        self.stop = 'green'
        self.asked.clear()
        with self.assertRaisesRegex(ValueError, 'green.*smaller'):
            self.execute()
        self.assertEqual(len(self.asked), 1)
        self.spec['attempt'] = 'corrupt-split'
        (self.archive_path / 'adaptive/step-2/owned.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'step=red prefix=0'):
            self.execute()

    def test_untrusted_or_non_discriminating_check_is_rejected_before_provider(self):
        original = self.spec
        for index, change in enumerate((lambda e: e['checks']['missing'].update(assertions=[dict(key='setup', equals='ok')]),
                                        lambda e: e['plan']['steps'][-1].update(checks=['missing']),
                                        lambda e: e['checks']['works'].update(digest='b' * 64),
                                        lambda e: e['checks'].update(extra=e['checks']['works']))):
            self.spec = copy.deepcopy(original)
            self.spec['attempt'] += str(index)
            change(self.spec['adaptive'])
            with self.subTest(index=index), self.assertRaises(ValueError):
                self.execute()
            self.assertFalse(self.asked or self.booted)

    def test_unverified_partial_stage_is_not_a_prefix(self):
        self.fail_check = True
        with self.assertRaisesRegex(ValueError, 'assertion_failed'):
            self.execute()
        self.assertFalse((self.root / 'first/adaptive/step-1/owned.json').exists())
        self.assertEqual(delegate_core.retain_adaptive_chain(self.resource), [])
        archive, = (self.root / 'evidence/run').iterdir()
        self.auto['replay'] = dict(directory=str(archive), attempt=archive.name.split('-')[1], elapsedMs=50,
                                   head=json.loads((archive / 'adaptive/ledger/head').read_text()))
        self.spec['attempt'] = 'retry'
        self.asked.clear()
        self.booted.clear()
        with self.assertRaisesRegex(ValueError, 'prefix=0'):
            self.execute()
        self.assertFalse(self.asked or self.booted)

    def test_only_unfinished_work_and_new_stopped_receipts(self):
        self.archive()
        self.execute()
        self.assertEqual(self.asked, [('green', ['red'], 2)])
        self.assertEqual(self.booted, [('replacement', 'pass', '01'), ('replacement', 'missing', '01'),
                                       ('replacement', 'edit', '01'), ('replacement', 'works', '011')])
        self.assertEqual(dispatch.collect(self.resource)[1]['edits'], {'a': '011'})
        self.assertEqual(len(self.resource['vm_checks']), 2)
        next((self.root / 'replacement/adaptive').glob('step-*/check-0.db')).unlink()
        with self.assertRaises(ValueError):
            dispatch.collect(self.resource)

    def test_refusals_before_boot_or_provider(self):
        self.archive()
        original = self.spec
        for n, change in enumerate((lambda s, a: a.update(recovery=False), lambda s, a: a.update(binding='b'*64),
                                    lambda s, a: s['adaptive'].update(operation='other'), lambda s, a: s.update(source={'a': 'x'}),
                                    lambda s, a: a['replay'].update(head='0'*64), lambda s, a: a['replay'].update(elapsedMs=60000),
                                    lambda s, a: a['replay'].update(calls=0), lambda s, a: a.update(repair={'recheck': []}),
                                    lambda s, a: s['adaptive'].update(policyDigest='b' * 64),
                                    lambda s, a: s.update(network=True), lambda s, a: s['adaptive']['plan'].update(maxProviderCalls=2))):
            self.spec = copy.deepcopy(original)
            self.spec['attempt'] += str(n)
            change(self.spec, self.spec['adaptive']['automatic'])
            with self.subTest(n=n), self.assertRaises(ValueError):
                self.execute()
            self.assertFalse(self.asked or self.booted)

    def test_corrupt_edit_and_failed_reverification_do_not_restart(self):
        self.archive()
        self.fail_check = True
        with self.assertRaisesRegex(ValueError, 'red.*prefix=0'):
            self.execute()
        self.assertFalse(self.asked)
        self.spec['attempt'] = 'third'
        (self.archive_path / 'adaptive/step-1/owned.json').write_text('{}')
        self.booted.clear()
        with self.assertRaisesRegex(ValueError, 'red'):
            self.execute()
        self.assertFalse(self.asked or self.booted)

    def test_repair_preflights_combined_context_before_recheck_or_provider(self):
        self.auto['repair'] = dict(recheck=['works'])
        self.env['checks'].pop('missing')
        self.env['plan']['steps'] = [step('fix', ['works'])]
        key = '@wave/report-repair'
        self.env['plan']['steps'][0]['goal'] = 'Read ' + key
        pages = json.dumps({key: 'x' * 11000}).encode()
        self.spec['workflow']['inputBudget'] = 12000
        with self.assertRaisesRegex(ValueError, 'capacity.*repair|repair.*capacity'):
            self.execute(pages=pages)
        self.assertEqual((self.asked, self.booted), ([], []))
        self.spec['attempt'] = 'roomy'
        self.spec['workflow']['inputBudget'] = 48000
        self.execute(pages=pages)
        self.assertEqual(self.asked, [('fix', [], 4)])

    def test_configure_refuses_oversized_repair_before_writing_launcher(self):
        self.auto['repair'] = dict(recheck=[])
        self.env['checks'].pop('missing')
        self.env['plan']['steps'] = [step('fix', ['works'])]
        pages = json.dumps({'@wave/report-repair': 'x' * 11000}).encode()
        prompt = self.root / 'prompt'
        prompt.write_text('Read @wave/report-repair')
        (self.root / 'cancel-config.json').write_text('{}')
        config = dict(node='implement', agent='pi', acpxExecutable='acpx', noTerminal=False, selectedModel='fixture/test',
                      promptFile=str(prompt), timeoutSeconds=3600, workflowPages=pages,
                      workflow=dict(version=1, graph='build', inputBudget=12000, pagesDigest=hashlib.sha256(pages).hexdigest(),
                                    implementation=dict(self.env, owned=['a'])))
        resource = dict(attempt_dir=str(self.root), base_dir=str(self.root), base_revision='base',
                        worker_config=str(self.root / 'config'), worker_launcher=str(self.root / 'launcher'),
                        read_only=False, owned_paths=[str(self.root / 'a')], acpx_attempt_key='first',
                        run_id='run', operation_id='impl')
        with patch.object(dispatch, 'checked'), patch.object(dispatch, 'snapshot', return_value={'a': 'current'}), \
                patch.object(dispatch.shutil, 'which', return_value='pi'), \
                self.assertRaisesRegex(ValueError, 'capacity.*repair|repair.*capacity'):
            dispatch.configure(resource, config, str(self.root), 'off', 'node', inputs=self.spec['inputs'])
        self.assertFalse((self.root / 'vm.json').exists())
        self.assertEqual((self.asked, self.booted), ([], []))

    def test_repair_rechecks_current_base_before_proposal_and_collection(self):
        self.auto['repair'] = dict(recheck=['works'])
        self.env['checks'].pop('missing')
        self.env['plan']['steps'] = [step('fix', ['works'])]
        self.spec['source']['a'] = 'current'
        pages = json.dumps({'@wave/report-repair': 'Update a'}).encode()
        self.execute(pages=pages)
        self.assertEqual(self.booted[0], ('first', 'works', 'current'))
        self.assertEqual(dispatch.collect(self.resource)[1]['edits'], {'a': 'current1'})
        self.assertEqual(len(self.resource['vm_checks']), 2)
        self.spec['attempt'] = 'failed'
        self.fail_check = True
        self.asked.clear()
        with self.assertRaises(ValueError):
            self.execute(pages=pages)
        self.assertFalse(self.asked)
