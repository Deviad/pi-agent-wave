"""Offline inventory and scheduler contracts. Boot is simulated, replay is real."""
import base64
import hashlib
from pathlib import Path
import sys
import sqlite3
import tempfile
import threading
import unittest
import json
import time
from unittest.mock import patch

PACKAGE = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(PACKAGE / 'scripts'), str(PACKAGE / 'lib')]
from adaptive.adaptive_session import AdaptiveSession, LocalStop
from adaptive.chain_verifier import ChainVerifier
from adaptive.checkpoint_store import CheckpointStore
from adaptive.step_executor import StepExecutor
from adaptive.step_scheduler import StepScheduler


def encoded(text):
    return base64.b64encode(text.encode()).decode()


def leaf(name):
    return dict(id=name, goal='Add ' + name, criteria=[name], paths=['a'], checks=['test'], fallback=[], after=[])


class Chain(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.existing_threads = set(threading.enumerate())
        self.addCleanup(self.drain_fixture_threads)
        self.root = Path(root.name)
        self.spec = dict(source={'a': '0', 'b': 'protected'}, owned=['a'], protected=['b'], inputs={'fixture': encoded('check')})
        self.check = dict(fixture='fixture', digest=hashlib.sha256(b'check').hexdigest(), expectedExit=0,
                          assertions=[dict(key='assertion', equals='expected')])
        self.calls = []
        self.output = '{"setup":"ok","assertion":"expected"}'
        self.executor = StepExecutor(self.spec, {'test': self.check}, self.boot, lambda *_: False)

    def boot(self, request):
        self.calls.append(request['source']['a'])
        tree = {k: encoded(v) for k, v in request['source'].items()}
        if request['kind'] == 'check':
            return dict(status=self.check['expectedExit'], output=self.output, tree=tree)
        tree[request['command']] = encoded(request['source']['a'] + '1')
        return tree

    def execute(self, name, base, program='a'):
        return self.executor.execute(self.root / name, leaf(name), base, dict(program=program, answer='observed'), lambda: None)

    def test_offline_checks_and_no_red_only_settlement(self):
        self.spec.update(network=True, resolver='example')
        request = self.executor._request(self.spec['source'], [], 'fixture', 'check')
        self.assertNotIn('network', request)
        self.assertNotIn('resolver', request)
        self.assertTrue(self.spec['network'])
        self.check['expectedExit'] = 1
        plan = dict(steps=[leaf('first')], maxDepth=1, maxSteps=1, maxProviderCalls=1)
        session = AdaptiveSession(self.root, self.spec, plan, self.executor)
        with self.assertRaisesRegex(ValueError, 'green'):
            session.run(lambda *_: dict(program='a', answer='red'), lambda _: True)

    def test_whole_queue_admission_before_first_proposal(self):
        plan = dict(steps=[leaf('first'), leaf('next')], maxDepth=1, maxSteps=2, maxProviderCalls=2)
        session = AdaptiveSession(self.root, self.spec, plan, self.executor)
        with self.assertRaisesRegex(ValueError, 'insufficient_capacity'):
            session.run(lambda *_: self.fail('unexpected proposal'), lambda pending: len(pending) < 2)

    def test_guest_deadline_respects_work_interval(self):
        from vm.transfer import work_timeout
        self.assertEqual(work_timeout(40, None), 40)
        with patch.object(time, 'monotonic_ns', return_value=100):
            self.assertEqual(work_timeout(40, 500000100), 0.5)
            with self.assertRaisesRegex(ValueError, 'adaptive_parent_time'):
                work_timeout(40, 100)

    def test_delayed_boot_is_terminated_before_cleanup(self):
        import subprocess
        from vm.transfer import launch
        (self.root / 'ram').mkdir()
        boot = self.root / 'boot'
        boot.write_text('#!/bin/sh\necho started >started\nexec /bin/sleep 10\n')
        boot.chmod(0o700)
        with self.assertRaises(subprocess.TimeoutExpired) as failure:
            launch(self.root, b'', {}, work_deadline=time.monotonic_ns() + 1_000_000_000)
        self.assertTrue((self.root / 'started').is_file())
        self.assertLessEqual(failure.exception.timeout, 1)

    def test_stalled_group_preserves_first_and_collects_without_launch(self):
        group = dict(leaf('both'), criteria=['two', 'three'], fallback=[leaf('two'), leaf('three')])
        plan = dict(steps=[leaf('one'), group], maxSteps=4, maxDepth=1, maxProviderCalls=4)
        seen = []

        def propose(step, source):
            seen.append((step['id'], source['a']))
            if step['id'] == 'both':
                return LocalStop.TIME
            return dict(program='a', answer=step['id'])

        session = AdaptiveSession(self.root, self.spec, plan, self.executor)
        result = session.run(propose, lambda pending: True)
        self.assertEqual(seen, [('one', '0'), ('both', '01'), ('two', '01'), ('three', '011')])
        self.assertEqual(result['delta']['owned'], {'a': '0111'})
        self.assertEqual(result['answers'], [('one', 'one'), ('two', 'two'), ('three', 'three')])
        verifier = ChainVerifier(self.root, self.spec, plan, self.executor)
        self.assertEqual(verifier.collect(), result)
        self.assertEqual(len(self.calls), 6)
        path = self.root / 'step-1' / 'step.execution'
        path.write_text(path.read_text().replace('"answer": "one"', '"answer": "fake"'))
        with self.assertRaises(ValueError):
            verifier.collect()

    def test_provider_failure_requires_bound_debit_and_no_guest(self):
        import vm_broker as broker
        import vm_dispatch as dispatch
        import delegate_core
        plan = dict(steps=[leaf('first')], maxDepth=1, maxSteps=2, maxProviderCalls=2,
                    thresholds=[70, 85, 95, 100], stepWallMs=5000, reserveMs=1000)
        envelope = dict(plan=plan, checks={'test': self.check}, run='run', operation='impl',
                        deadline=time.monotonic_ns() + 60_000_000_000)
        spec = dict(self.spec, attempt='one', graphNode='implement', revision='base', model='fixture/test',
                    readOnly=False, policy=dispatch.POLICY, workflow=dict(graph='build', inputBudget=48000),
                    images='unused', adaptive=envelope)
        path = self.root / 'vm.json'
        path.write_text(json.dumps(spec))
        resource = dict(vm_request=str(path), attempt_dir=str(self.root), acpx_attempt_key='one', base_revision='base',
                        read_only=False, run_id='run', operation_id='impl', vm_adaptive=dispatch.adaptive_binding(spec))
        message = 'VM provider HTTP 429 rate limited'
        with patch.object(broker, 'ask', side_effect=broker.ProviderFailure(message)), patch.object(broker, 'schema', return_value={}):
            with self.assertRaisesRegex(broker.ProviderFailure, '429'):
                broker.execute(path, spec, ['timer'])
        event = dict(jsonrpc='2.0', id=2, error=dict(code=-32603, message=message))
        (self.root / 'worker.stdout.ndjson').write_text(json.dumps(event) + '\n')
        output = dict(attemptKey='one', outcome=dict(kind='failed', exitCode=1, error='worker exited 1'))
        resource.update(agent='pi', node='implement', execution='acpx-vm',
                        worker_observation=dict(schemaVersion=2, resultContract='runtime-v1', attemptKey='one', output=output))
        with patch.object(delegate_core, 'wait_for_settled_agent'), patch.object(delegate_core, 'abort_acpx_attempt', return_value=[]):
            with self.assertRaisesRegex(delegate_core.DelegateError, '^VM provider HTTP 429 rate limited$'):
                delegate_core.settle_runtime_attempt(self.root, resource)
            self.assertEqual(resource['first_failure_reason'], message)
            self.assertFalse((self.root / 'runtime-settlement-pi.json').exists())
            for launched in (False, True):
                if launched:
                    (self.root / 'adaptive/step-1').mkdir()
                with self.assertRaises(ValueError) as failure:
                    dispatch.collect(resource)
                self.assertEqual(delegate_core.adaptive_provider_cause(resource, failure.exception), None if launched else message)

    def test_schema_delay_rechecks_capacity_before_provider(self):
        import vm_broker as broker
        import vm_dispatch as dispatch
        plan = dict(steps=[leaf('first')], maxDepth=1, maxSteps=2, maxProviderCalls=2,
                    thresholds=[70, 85, 95, 100], stepWallMs=5000, reserveMs=1000)
        now = time.monotonic_ns()
        envelope = dict(plan=plan, checks={'test': self.check}, run='run', operation='impl',
                        deadline=now + 7_000_000_000)
        spec = dict(self.spec, attempt='one', graphNode='implement', revision='base', model='fixture/test',
                    readOnly=False, policy=dispatch.POLICY, workflow=dict(graph='build', inputBudget=48000),
                    images='unused', adaptive=envelope)
        path = self.root / 'vm.json'
        path.write_text(json.dumps(spec))
        deadlines = []

        def delayed_schema(spec, deadline, **kwargs):
            deadlines.append(deadline)
            clock.return_value = now + 2_000_000_000
            return {}

        with patch.object(time, 'monotonic_ns', return_value=now) as clock, patch.object(broker, 'schema', delayed_schema), \
                patch.object(broker, 'ask', side_effect=AssertionError('late provider launch')):
            with self.assertRaisesRegex(ValueError, 'adaptive_insufficient_capacity'):
                broker.execute(path, spec, ['timer'])
        self.assertEqual(deadlines, [(now + 6_000_000_000) / 1e9])

    def drain_fixture_threads(self):
        for thread in set(threading.enumerate()) - self.existing_threads:
            thread.join(5)
            self.assertFalse(thread.is_alive(), thread.name)

    def test_broker_to_collection_and_binding(self):
        import vm_broker as broker
        import vm_dispatch as dispatch
        plan = dict(steps=[leaf('first'), leaf('next')], maxDepth=1, maxSteps=3, maxProviderCalls=4,
                    thresholds=[70, 85, 95, 100], stepWallMs=5000, reserveMs=1000)
        envelope = dict(plan=plan, checks={'test': self.check}, run='run', operation='impl',
                        deadline=time.monotonic_ns() + 60_000_000_000)
        spec = dict(self.spec, attempt='one', graphNode='implement', revision='base', model='fixture/test',
                    readOnly=False, policy=dispatch.POLICY, workflow=dict(graph='build', inputBudget=48000),
                    images='unused', adaptive=envelope)
        path = self.root / 'vm.json'
        path.write_text(json.dumps(spec))
        resource = dict(vm_request=str(path), acpx_attempt_key='one', base_revision='base', read_only=False,
                        run_id='run', operation_id='impl', vm_adaptive=dispatch.adaptive_binding(spec))
        seen = []

        def ask(spec, payload, instructions, *args, **kwargs):
            self.assertIn('Only the current step is authorized', instructions)
            self.assertIn('must change', instructions)
            data = json.loads(payload)
            self.assertEqual(data['currentStep']['id'], 'first' if not seen else 'next')
            self.assertEqual(data['verifiedCriteria'], [] if not seen else ['first'])
            self.assertEqual(data['task'], ['Add first'] if not seen else ['Add next'])
            self.assertEqual(data['parentContext'], ['timer'])
            self.assertEqual(data['deferredCriteria'], ['next'] if not seen else [])
            seen.append(data['source']['a'])
            return dict(program='a', answer='verified')

        def boot(root, **request):
            if request['kind'] == 'validate':
                return ['valid', 0, 0]
            result = self.boot(request)
            return (0, '', result) if request['kind'] == 'execute' else result

        with patch.object(broker, 'ask', ask), patch.object(broker, 'prepare'), patch.object(broker, 'boot', boot), patch.object(broker, 'schema', return_value={}):
            answer = broker.execute(path, spec, ['timer'])
        self.assertIn('first', answer)
        self.assertEqual(seen, ['0', '01'])
        self.assertEqual(dispatch.collect(resource)[1]['edits'], {'a': '011'})
        self.assertEqual(len(resource['vm_checks']), 2)
        self.assertEqual(resource['vm_adaptive_answer'], answer)
        self.assertEqual(dispatch.collect(resource)[1]['edits'], {'a': '011'})
        with self.assertRaises(ValueError):
            dispatch.collect(dict(resource, vm_adaptive='wrong'))
        import delegate_core
        # execute seals the mailbox without waiting for disk. Compare the archive
        # to a stable terminal publication, not an earlier in-flight generation.
        self.drain_fixture_threads()
        sample = path.with_name('vm-progress.json').read_bytes()
        self.assertEqual(json.loads(sample)['phase'], 'finished')
        with patch.object(delegate_core, 'graph_db_path', return_value=self.root / 'graph.db'):
            with patch.object(Path, 'rename', side_effect=OSError('interrupted')):
                self.assertTrue(delegate_core.retain_adaptive_chain(resource))
            self.assertTrue((self.root / 'adaptive/ledger/head').is_file())
            sync = delegate_core.os.fsync

            def fail_after_move(fd):
                if not (self.root / 'adaptive').exists():
                    raise OSError('no sync')
                sync(fd)

            with patch.object(delegate_core.os, 'fsync', side_effect=fail_after_move):
                self.assertTrue(delegate_core.retain_adaptive_chain(resource))
                self.assertFalse((self.root / 'adaptive').exists())
                self.assertTrue(delegate_core.retain_adaptive_chain(resource))
            self.assertTrue((self.root / 'adaptive-retaining').exists())
            self.assertEqual(delegate_core.retain_adaptive_chain(resource), [])
            self.assertFalse((self.root / 'adaptive-retaining').exists())
            self.assertEqual(delegate_core.retain_adaptive_chain(resource), [])
        archive, = (self.root / 'evidence/run').iterdir()
        self.assertTrue((archive / 'adaptive/ledger/head').is_file())
        self.assertEqual((archive / 'vm-progress.json').read_bytes(), sample)
        self.assertEqual(json.loads((archive / 'vm.json').read_bytes()), spec)

    def test_checkpoint_fencing_restart_and_tamper(self):
        root = self.root / 'ledger'
        store = CheckpointStore(root, self.spec)
        with self.assertRaisesRegex(ValueError, 'recovery_required'):
            CheckpointStore(root, self.spec, exclusive=True)
        head, records = store.load()
        self.assertEqual(records, [])
        debit = dict(kind='reserve', resource='calls', count=1)
        first = store.append(head, debit)
        other = CheckpointStore(root, self.spec)
        self.assertEqual(other.append(head, debit), first)
        with self.assertRaises(ValueError):
            other.append(head, dict(kind='verified'))
        self.assertEqual(other.load(), (first, [debit]))
        with self.assertRaises(ValueError):
            CheckpointStore(root, dict(self.spec, revision='changed')).load()
        (root / first).write_text('{}')
        with self.assertRaises(ValueError):
            store.load()

    def test_only_one_writer_advances_a_shared_head(self):
        from concurrent.futures import ThreadPoolExecutor
        store = CheckpointStore(self.root / 'ledger', self.spec)
        head, _ = store.load()
        ready = threading.Barrier(2)

        def commit(step):
            ready.wait(timeout=3)
            try:
                return store.append(head, dict(kind='verified', step=step))
            except ValueError as error:
                return str(error)

        with ThreadPoolExecutor(2) as writers:
            results = list(writers.map(commit, ['one', 'two']))
        self.assertCountEqual(results, [store.load()[0], 'adaptive_stale_writer'])
        with self.assertRaises(ValueError):
            store.committed(head)

    def test_crash_at_every_ledger_sync(self):
        import os
        sync = os.fsync
        for kind in ('activate', 'debit', 'check', 'split', 'verified'):
            for boundary in range(1, 6):
                with self.subTest(kind=kind, boundary=boundary):
                    root = self.root / f'{kind}-{boundary}'
                    store = CheckpointStore(root, self.spec)
                    before = dict(kind='verified', step='first')
                    head = store.append(store.load()[0], before)
                    record = dict(kind=kind, step='second')
                    calls = 0

                    def interrupt(fd):
                        nonlocal calls
                        sync(fd)
                        calls += 1
                        if calls == boundary:
                            raise InterruptedError('injected')

                    with patch.object(os, 'fsync', interrupt), self.assertRaises(InterruptedError):
                        store.append(head, record)
                    reopened = CheckpointStore(root, self.spec)
                    pinned = json.loads((root / 'head').read_text())
                    self.assertEqual(reopened.committed(pinned), [before] if boundary < 5 else [before, record])
                    if boundary < 5:
                        with self.assertRaisesRegex(ValueError, 'ambiguous_checkpoint'):
                            reopened.load()
                    else:
                        committed, records = reopened.load()
                        self.assertEqual(records, [before, record])
                        self.assertEqual(reopened.append(head, record), committed)

    def test_restart_at_guest_claim_and_stopped_transactions(self):
        connect = sqlite3.connect
        plan = dict(steps=[leaf('first'), leaf('next')], maxDepth=1, maxSteps=2, maxProviderCalls=2)

        class Crash(Exception):
            pass

        class Journal(sqlite3.Connection):
            def __exit__(db, *args):
                phase, = db.execute('SELECT phase FROM fixture').fetchone()
                if phase == target and not committed:
                    db.rollback()
                    raise Crash
                result = super().__exit__(*args)
                if phase == target:
                    raise Crash
                return result

        def open_db(path):
            if path.parent.name == 'step-2' and path.name == filename:
                return connect(path, factory=Journal)
            return connect(path)

        def propose(step, source):
            return dict(program='a', answer=step['id'])

        for filename in ('step.db', 'check-0.db'):
            for target in ('claimed', 'stopped'):
                for committed in (False, True):
                    with self.subTest(file=filename, phase=target, committed=committed):
                        root = self.root / f'{filename}-{target}-{committed}'
                        root.mkdir()
                        session = AdaptiveSession(root, self.spec, plan, self.executor)
                        with patch('vm.replay.sqlite3.connect', open_db), self.assertRaises(Crash):
                            session.run(propose, lambda _: True)
                        launches = list(self.calls)
                        ledger = CheckpointStore(root / 'ledger', dict(spec=self.spec, plan=plan))
                        head, records = ledger.load()
                        self.assertEqual([r['step'] for r in records if r['kind'] == 'verified'], ['first'])
                        with self.assertRaisesRegex(ValueError, 'recovery_required'):
                            session.run(propose, lambda _: True)
                        for _ in range(2):
                            with self.assertRaises(ValueError):
                                ChainVerifier(root, self.spec, plan, self.executor).collect()
                        self.assertEqual(ledger.load(), (head, records))
                        self.assertEqual(self.calls, launches)

    def test_checkpoint_orphan_never_refunds(self):
        root = self.root / 'ledger'
        store = CheckpointStore(root, self.spec)
        head, _ = store.load()
        previous = (root / 'head').read_bytes()
        store.append(head, dict(kind='reserve'))
        (root / 'head').write_bytes(previous)
        with self.assertRaises(ValueError):
            store.load()

    def test_serial_same_file_and_replay(self):
        first = self.execute('one', self.spec['source'])
        second = self.execute('two', first['source'])
        self.assertEqual(second['delta']['owned'], {'a': '011'})
        self.assertEqual(self.executor.verify_stopped(self.root / 'two', leaf('two'), first['source']), second)
        self.assertEqual(self.calls, ['0', '01', '01', '011'])
        with self.assertRaises(ValueError):
            self.executor.verify_stopped(self.root / 'two', leaf('two'), self.spec['source'])

    def test_no_false_red_or_protected_edit(self):
        self.output = 'ImportError'
        with self.assertRaises(ValueError):
            self.execute('bad', self.spec['source'])
        with self.assertRaisesRegex(ValueError, 'protected'):
            self.execute('bad2', self.spec['source'], 'b')

    def test_only_local_stop_splits_if_every_child_fits(self):
        group = dict(leaf('both'), criteria=['two', 'three'], fallback=[leaf('two'), leaf('three')])
        queue = StepScheduler([leaf('one'), group])
        queue.complete('one')
        capacity = dict(activations=2, calls=2, checks=2, depth=1, context=True, time=True)
        for reason, limits in [('parent_time', {}), ('http', {}), ('step_time', {'checks': 1}), ('length', {'calls': 1})]:
            with self.assertRaises(ValueError):
                queue.split_remaining('both', reason, {**capacity, **limits})
        queue.split_remaining('both', 'step_time', capacity)
        self.assertEqual(queue.next_ready()['id'], 'two')
        with self.assertRaises(ValueError):
            queue.split_remaining('two', 'step_time', capacity)
        queue.complete('two')
        queue.complete('three')
        self.assertTrue(queue.is_complete())


if __name__ == '__main__':
    unittest.main()
