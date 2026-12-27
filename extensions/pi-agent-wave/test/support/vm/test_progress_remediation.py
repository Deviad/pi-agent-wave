"""Offline producer contract: synchronous capture before mailbox coalescing."""
import base64
import hashlib
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_progress as progress
import vm_broker as broker
from capabilities.frozen_input_reader import FrozenInputReader
from capabilities.inspection import Inspection
from capabilities.output_reader import OutputReader
from progress_accumulator import ProgressAccumulator


class Producer(unittest.TestCase):
    def setUp(self):
        self.golden = json.loads((Path(__file__).resolve().parents[1] / 'progress-golden/remediation.json').read_text())
        self.acc = ProgressAccumulator(self.golden['attempt'], 'v2')
        self.state = dict(attempt=self.acc.attempt, calls=0, sequence=0)
        self.mail = Mock()
        self.addCleanup(progress._work.reset, progress._work.set(self.acc))
        self.addCleanup(progress._active.reset, progress._active.set((self.state, self.mail, None)))
        raw = 'éé1234'.encode()
        self.spec = dict(attempt='attempt', source={}, owned=[], readOnly=True, interactive=[],
                         readableInputs={'data': dict(bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest())},
                         inputs={'data': base64.b64encode(raw).decode()})

    def detail(self):
        return self.mail.offer.call_args.args[0]['_detail']

    def test_return_boundary_and_shared_wire(self):
        progress.mark('inline')
        self.assertNotIn('callStartedAt', self.state)
        progress.work_offered(['readInput', 'runCheck'])
        for i in range(2):
            progress.mark('provider')
            self.assertEqual(self.state['callStartedAt'], self.state['at'])
            start = self.state['at']
            progress.adaptive_progress(dict(self.golden['adaptive'], event='warning', verified=0, verifiedAt=None))
            self.assertEqual(self.state['callStartedAt'], start)
            self.assertEqual(self.detail()['completedCalls'], i)
            progress.mark('returned')
            progress.mark('rejected')
        progress.work_complete('readInput', 'ok', dict(signal='range', key='key', detail=(0, 4)),
                               dict(readBytes=42000, repositoryBytes=82000, checks=2, milliseconds=91000))
        for result in ('zero', 'nonzero'):
            progress.work_complete('runCheck', 'ok', {'signal': 'check', 'key': 'p', 'revision': 0, 'class': result}, {})
        progress.adaptive_progress(self.golden['adaptive'])
        self.assertEqual(self.acc.freeze(88), self.golden)
        progress.mark('provider')
        self.assertEqual(self.detail()['completedCalls'], 2)
        progress.mark('returned')
        self.assertEqual(self.detail()['completedCallsAtLastWork'], 2)
        self.assertEqual(self.detail()['completedCalls'], 3)

    def test_fresh_cursors_distinct_pages_and_completion_interval(self):
        session = Inspection({}, None, time.monotonic() + 30, FrozenInputReader(self.spec))
        page = dict(version=2, key='data', maxBytes=4, cursor=None)
        for i in range(2):
            first = session.invoke('readInput', dict(page, id=f'first-{i}'))
            cursor = first['data']['nextCursor']
            second = dict(page, id=f'second-{i}', cursor=cursor)
            session.invoke('readInput', second)
            self.assertEqual(self.detail()['repeat']['consecutive'], i)
        session.invoke('readInput', dict(page, id='reset'))
        for now in (1000, 2000, 3000):
            with patch('vm_progress.time.time_ns', return_value=now * 1_000_000):
                session.invoke('readInput', dict(second, id=str(now)))
            if now == 1000:
                self.assertEqual(self.detail()['repeat']['since'], now)
        self.assertEqual(self.acc.freeze(99)['repeat'], dict(kind='same_read', consecutive=3, since=1000, lastCompletedAt=3000))
        session.invoke('readInput', dict(page, id='first-0'))
        self.assertEqual(self.detail()['remaining']['readBytes'], session.inputs.remaining_bytes)
        self.assertNotIn(cursor, json.dumps(self.detail()))

    def test_distinct_refusals_and_exit_accounting(self):
        session = Inspection({}, lambda _: dict(status=3), time.monotonic() + 30)
        for i, key in enumerate(('a', 'a', 'b')):
            session.invoke('readFiles', dict(version=2, id=str(i), reads=[dict(read=key, offset=0)]))
            self.assertEqual(self.detail()['repeat']['consecutive'], (1, 2, 1)[i])
        for request in ('one', 'one', 'two'):
            session.invoke('runCheck', dict(version=2, id=request, check='canary'))
        self.assertEqual(self.detail()['exits']['runCheck'], dict(zero=0, nonzero=2, unknown=0))
        self.assertNotIn('canary', json.dumps(self.detail()))

    def test_effective_policy(self):
        with patch.object(broker, 'ask', return_value=dict(answer='done', program='')):
            broker.proposal(self.spec, 'prompt')
        self.assertEqual(self.detail()['offered'], ['readInput'])
        self.assertEqual(set(self.detail()['tools']), {'readInput'})
        progress.work_offered([])
        self.assertEqual(self.acc.freeze(88)['offered'], [])
        self.assertIn('readInput', self.acc.freeze(88)['tools'])

    def test_workspace_available_without_checks_and_unknown_output_range(self):
        policy = dict(workspace=True, inspectionV2=True, readOnly=False, check=False)
        self.assertEqual(broker.offered_tools(policy), ['workspaceRead', 'workspaceEdit'])
        outputs = Mock(spec=['invoke'])
        outputs.invoke.return_value = dict(kind='ok', data=dict(returnedBytes=1))
        session = Inspection({}, None, time.monotonic() + 30, outputs=outputs)
        session.invoke('readOutput', dict(id='one'))
        self.assertIsNone(self.detail()['lastWork'])

    def test_mismatch_and_reversed_deadline_suppress_invalid_sample(self):
        self.acc.begin('readFiles', 100, deadline_at=99)
        self.assertIsNone(self.acc.freeze(1))
        other = ProgressAccumulator('digest')
        other.begin('readInput', 100)
        other.complete('readFiles', 'ok', None, {}, 101)
        self.assertIsNone(other.freeze(2))

    def test_different_command_failures_do_not_share_a_streak(self):
        check = Mock(side_effect=[TimeoutError(), TimeoutError(), ValueError()])
        session = Inspection({}, check, time.monotonic() + 30)
        for i, expected in enumerate((1, 2, 1)):
            with self.assertRaises((TimeoutError, ValueError)):
                session.invoke('runCheck', dict(id=str(i), check='same'))
            self.assertEqual(self.detail()['repeat']['consecutive'], expected)

    def test_serial_overlap_and_overflow_suppress_optional_detail(self):
        self.acc.begin('readFiles', 1)
        self.acc.begin('readInput', 2)
        self.assertIsNone(self.acc.freeze(3))
        acc = ProgressAccumulator('digest')
        acc.offer(['runCheck'])
        acc._tools['runCheck']['started'] = 2**53 - 1
        acc._tools['runCheck']['ok'] = 2**53 - 1
        acc.begin('runCheck', 5)
        self.assertIsNone(acc.freeze(6))

    def test_legacy_rejected_batch_and_repeated_pages(self):
        spec = dict(attempt='attempt', source={'a': 'x' * 48001}, readOnly=True, owned=[], interactive=[])
        batch = [dict(read='a', offset=1)]
        replies = [[dict(read='missing', offset=0)], batch, batch, dict(answer='done', program='')]
        with patch.object(broker, 'ask', side_effect=replies):
            broker.proposal(spec, 'prompt')
        self.assertEqual(self.detail()['tools']['readFiles'], dict(started=3, ok=2, blocked=1, failed=0, replayed=0))
        before_submit = self.mail.offer.call_args_list[-2].args[0]['_detail']
        self.assertEqual(before_submit['repeat']['kind'], 'same_read')
        self.assertEqual(self.detail()['lastWork']['kind'], 'proposal_submitted')

    def test_descriptor_failure_does_not_change_reply_or_leave_active_tool(self):
        reader = FrozenInputReader(self.spec)
        session = Inspection({}, None, time.monotonic() + 30, reader)
        with patch.object(reader, 'resolved_range', side_effect=KeyError('private')):
            reply = session.invoke('readInput', dict(version=2, key='data', id='one', maxBytes=4, cursor=None))
        self.assertEqual(reply['kind'], 'ok')
        self.assertIsNone(self.detail()['active'])
        self.assertIsNone(self.detail()['lastWork'])

    def test_failed_launch_and_refusal_have_distinct_exit_evidence(self):
        session = Inspection({}, Mock(side_effect=TimeoutError), time.monotonic() + 30)
        with self.assertRaises(TimeoutError):
            session.invoke('runCheck', dict(id='one', check='program'))
        session.invoke('runCheck', dict(id='two', check=''))
        self.assertEqual(self.detail()['exits']['runCheck'], dict(zero=0, nonzero=0, unknown=1))
        self.assertEqual(self.detail()['remaining']['checks'], 4)

    def test_output_positions_and_partial_replay(self):
        deadline = time.monotonic() + 30
        reader = OutputReader('attempt', deadline, lambda value: value)
        session = Inspection({}, None, deadline, outputs=reader)
        streams = {name: dict(head='YQ==', tail='Yg==', omitted=2, binary=False) for name in ('stdout', 'stderr')}
        handle = reader.retain(streams)['handle']
        page = dict(version=2, id='one', handle=handle, stream='stdout', cursor=None)
        result = session.invoke('readOutput', page)
        self.assertEqual(result['kind'], 'partial')
        session.invoke('readOutput', dict(page, id='two', cursor=result['data']['nextCursor']))
        self.assertEqual(self.detail()['repeat']['consecutive'], 0)
        replay = session.invoke('readOutput', page)
        self.assertEqual(replay, reader.invoke(page))  # preserve the reader's partial reply
        self.assertEqual(self.detail()['tools']['readOutput']['replayed'], 1)
        reader._deadline = time.monotonic() - 1
        self.assertEqual(session.invoke('readOutput', page)['code'], 'output_expired')
        self.assertEqual(self.detail()['tools']['readOutput']['blocked'], 1)
