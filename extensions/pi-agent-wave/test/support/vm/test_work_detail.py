"""US-003/US-004 producer: vm-work.json detail beside the base milestone.

Synthetic data only: temporary directories, scripted providers and local doubles.
No network, credentials, real workspace or production transcript. The emitted
detail is cross-checked against the landed TypeScript reader (lib/vm-work.ts)
and the golden fixture shape, and a private-canary session proves no source
text, path, argument, prompt, URL or credential reaches either progress file.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_progress as progress
import vm_broker as broker
from capabilities.inspection import Inspection

PACKAGE = Path(__file__).resolve().parents[3]
GOLDEN = PACKAGE / 'test/support/progress-golden'
TERMINAL = ('finished', 'failed')
WORK_KINDS = {'new_input_range', 'content_changed', 'check_observed', 'proposal_submitted', 'checkpoint_verified'}
REPEAT_KINDS = {'none', 'same_read', 'same_failure', 'same_refusal', 'unknown'}
BASE_KEYS = {'attempt', 'sequence', 'calls', 'snapshot', 'reads', 'repeats', 'reason', 'correction', 'phase', 'at'}


def _wait_for(predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.005)
    return predicate()


def _read_terminal(path):
    base_path = path.with_name('vm-progress.json')
    work_path = path.with_name('vm-work.json')
    if not _wait_for(lambda: base_path.exists() and json.loads(base_path.read_text())['phase'] in TERMINAL):
        raise AssertionError('terminal base snapshot never reached disk')
    base = json.loads(base_path.read_text())
    work = json.loads(work_path.read_text()) if work_path.exists() else None
    return base, work


class WorkDetail(unittest.TestCase):
    def test_detail_precedes_matching_base_and_shares_identity(self):
        calls = []
        original = progress._atomic_write

        def spy(path, state):
            calls.append((path.name, state.get('sequence')))
            original(path, state)

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_atomic_write', spy):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_offered(('readInput',))
                progress.work_begin('readInput', deadline_at=time.time_ns() // 1_000_000 + 5000)
                progress.work_complete('readInput', 'ok', dict(signal='range', key='a' * 64, detail=(0, 10)),
                                       dict(readBytes=100, repositoryBytes=200, checks=1, milliseconds=300))
            base, work = _read_terminal(path)
        self.assertIsNotNone(work)
        self.assertEqual(work['attempt'], base['attempt'])
        self.assertEqual(work['attempt'], hashlib.sha256(b'attempt-key').hexdigest())
        self.assertEqual(work['sequence'], base['sequence'])
        self.assertEqual(work['version'], 2)
        for index, (name, sequence) in enumerate(calls):
            if name == 'vm-progress.json':
                self.assertGreater(index, 0)
                self.assertEqual(calls[index - 1], ('vm-work.json', sequence))

    def test_coalesced_generations_still_pair_detail_before_base(self):
        calls = []
        original = progress._atomic_write

        def spy(path, state):
            calls.append((path.name, state.get('sequence')))
            original(path, state)

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_atomic_write', spy):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_offered(('readInput',))
                for index in range(60):
                    progress.work_begin('readInput')
                    progress.work_complete('readInput', 'ok', dict(signal='range', key=f'k{index}', detail=(0, 10)), {})
            base, work = _read_terminal(path)
        self.assertEqual(work['sequence'], base['sequence'])
        for index, (name, sequence) in enumerate(calls):
            if name == 'vm-progress.json':
                self.assertEqual(calls[index - 1], ('vm-work.json', sequence))

    def test_inspection_readfiles_counters_balances_replay_and_conflict(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_inspection('v2')
                progress.work_offered(('readFiles', 'runCheck'))
                session = Inspection({'doc': 'hello world'}, None, time.monotonic() + 30)
                args = dict(version=2, id='1', reads=[dict(read='doc', offset=0)])
                first = session.invoke('readFiles', args)
                self.assertEqual(first['kind'], 'ok')
                self.assertEqual(session.invoke('readFiles', args), first)
                conflict = session.invoke('readFiles', dict(args, reads=[dict(read='doc', offset=1)]))
                self.assertEqual(conflict['code'], 'request_conflict')
                repository = session.repository
            base, work = _read_terminal(path)
        self.assertEqual(work['inspection'], 'v2')
        self.assertEqual(work['tools']['readFiles'], dict(started=3, ok=1, blocked=1, failed=0, replayed=1))
        self.assertEqual(work['tools']['runCheck'], dict.fromkeys(('started', 'ok', 'blocked', 'failed', 'replayed'), 0))
        self.assertEqual(work['remaining']['repositoryBytes'], repository)
        self.assertEqual(work['remaining']['checks'], 0)
        self.assertIsNone(work['remaining']['readBytes'])
        self.assertIsNone(work['remaining']['providerCalls'])
        self.assertIsNone(work['remaining']['outputTokens'])
        self.assertIsInstance(work['remaining']['milliseconds'], int)
        self.assertEqual(work['lastWork']['kind'], 'new_input_range')
        self.assertEqual(work['repeat']['kind'], 'same_refusal')
        self.assertEqual(work['sequence'], base['sequence'])

    def test_workspace_signals_shared_check_balance_and_exit_classes(self):
        class Workspace:
            def __init__(self):
                self.files = {'a.txt': 'x'}
                self.digests = {'a.txt': hashlib.sha256(b'x').hexdigest()}
                self.status = 0
                self.runs = []

            def read(self, path, offset=0):
                return dict(text=self.files[path], digest=self.digests[path], nextOffset=None)

            def edit(self, path, expected, replacements):
                if self.digests.get(path) != expected:
                    raise ValueError('digest')
                self.files[path] += '-edit'
                self.digests[path] = hashlib.sha256(self.files[path].encode()).hexdigest()
                return self.digests[path]

            def run(self, argv, cwd, timeout_ms):
                self.runs.append(argv)
                return dict(status=self.status, streams={})

        def check(program):
            if program == 'boom':
                raise RuntimeError('check crashed')
            return dict(status=0)

        ws = Workspace()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_inspection('v2')
                progress.work_offered(('runCheck', 'workspaceRun', 'workspaceEdit', 'workspaceRead'))
                session = Inspection({}, check, time.monotonic() + 30, workspace=ws,
                                     retain=lambda observation: dict(status=observation['status']))
                run = dict(version=2, argv=['true'], cwd='.', timeoutMs=1000)
                self.assertEqual(session.invoke('runCheck', dict(version=2, id='1', check='zero'))['data']['status'], 0)
                self.assertEqual(session.invoke('workspaceRun', dict(run, id='2'))['data']['status'], 0)
                ws.status = 1
                self.assertEqual(session.invoke('workspaceRun', dict(run, id='3'))['data']['status'], 1)
                edit = dict(version=2, id='e', path='a.txt', expectedDigest=ws.digests['a.txt'],
                            replacements=[dict(old='x', new='x-edit')])
                self.assertEqual(session.invoke('workspaceEdit', edit)['kind'], 'ok')
                self.assertEqual(session.invoke('workspaceRun', dict(run, id='4'))['kind'], 'ok')
                with self.assertRaises(RuntimeError):
                    session.invoke('runCheck', dict(version=2, id='5', check='boom'))
                self.assertEqual(session.invoke('workspaceRun', dict(run, id='6'))['code'], 'budget_exhausted')
                self.assertEqual(session.invoke('workspaceRead', dict(version=2, id='7', path='a.txt', offset=0))['kind'], 'ok')
                checks_left = session.checks
            base, work = _read_terminal(path)
        self.assertEqual(checks_left, 0)
        self.assertEqual(work['remaining']['checks'], 0)
        self.assertEqual(work['tools']['runCheck'], dict(started=2, ok=1, blocked=0, failed=1, replayed=0))
        self.assertEqual(work['tools']['workspaceRun'], dict(started=4, ok=3, blocked=1, failed=0, replayed=0))
        self.assertEqual(work['tools']['workspaceEdit'], dict(started=1, ok=1, blocked=0, failed=0, replayed=0))
        self.assertEqual(work['tools']['workspaceRead'], dict(started=1, ok=1, blocked=0, failed=0, replayed=0))
        self.assertEqual(work['lastWork']['kind'], 'new_input_range')
        self.assertEqual(work['repeat'], dict(kind='none', consecutive=0, since=None, lastCompletedAt=None))
        self.assertEqual(work['sequence'], base['sequence'])
        self.assertEqual(len(ws.runs), 3)  # the denied and crashed checks never ran a command

    def test_readoutput_pagination_spends_no_check_and_empty_eof_never_advances(self):
        class Outputs:
            def resolved_range(self, args, count):
                return 0, 0 if args['cursor'] is None else 10, count

            def invoke(self, args):
                count = 10 if args['cursor'] is None else 0
                return dict(version=2, id=args['id'], kind='ok',
                            data=dict(handle=args['handle'], stream=args['stream'], returnedBytes=count, nextCursor=None))

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_inspection('v2')
                progress.work_offered(('readOutput', 'runCheck'))
                session = Inspection({}, lambda program: dict(status=0), time.monotonic() + 30, outputs=Outputs())
                page = dict(version=2, handle='h', stream='stdout')
                first = session.invoke('readOutput', dict(page, id='1', cursor=None))
                self.assertEqual(first['kind'], 'ok')
                session.invoke('readOutput', dict(page, id='2', cursor='c10'))
                self.assertEqual(session.invoke('readOutput', dict(page, id='1', cursor=None)), first)
                checks_left = session.checks
            base, work = _read_terminal(path)
        self.assertEqual(checks_left, 5)
        self.assertEqual(work['remaining']['checks'], 5)
        self.assertEqual(work['tools']['readOutput'], dict(started=3, ok=2, blocked=0, failed=0, replayed=1))
        self.assertEqual(work['lastWork']['kind'], 'new_input_range')
        self.assertEqual(work['repeat']['kind'], 'same_read')
        self.assertEqual(work['sequence'], base['sequence'])

    def test_broker_legacy_check_canaries_and_unchanged_base_shape(self):
        key_canary = '/Users/canary/host/INPUT_NAME_CANARY'
        program_canary = 'print("https://canary.example sk-CANARY argv-canary")'
        prompt_canary = 'prompt-canary password="QUOTE_CANARY'
        spec = dict(attempt='attempt', source={key_canary: 'x' * 48001}, readOnly=True, owned=[], interactive=[])
        replies = [dict(check=program_canary), dict(answer='done', program='')]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with patch.object(broker, 'ask', side_effect=replies):
                with progress.tracking(path, 'attempt-key'):
                    answer = broker.proposal(spec, prompt_canary, lambda program: dict(status=0))
            self.assertEqual(answer, replies[-1])
            base, work = _read_terminal(path)
            work_raw = path.with_name('vm-work.json').read_text()
            base_raw = path.with_name('vm-progress.json').read_text()
        for canary in (key_canary, program_canary, prompt_canary, 'canary.example', 'sk-CANARY', 'argv-canary',
                       'INPUT_NAME_CANARY', 'QUOTE_CANARY', 'prompt-canary'):
            self.assertNotIn(canary, work_raw)
            self.assertNotIn(canary, base_raw)
        self.assertEqual(set(base), BASE_KEYS)
        self.assertEqual(work['inspection'], 'legacy')
        self.assertEqual(work['tools'], {'runCheck': dict(started=1, ok=1, blocked=0, failed=0, replayed=0),
                                         'readFiles': dict(started=0, ok=0, blocked=0, failed=0, replayed=0)})
        self.assertEqual(work['remaining']['checks'], 2)
        self.assertIsNone(work['remaining']['readBytes'])
        self.assertIsNone(work['remaining']['repositoryBytes'])
        self.assertIsNone(work['remaining']['providerCalls'])
        self.assertIsNone(work['remaining']['outputTokens'])
        self.assertEqual(work['lastWork']['kind'], 'proposal_submitted')
        self.assertEqual(work['sequence'], base['sequence'])
        self.assertLessEqual(len(work_raw.encode()), 8192)

    def test_broker_context_denial_counts_blocked_without_dispatch(self):
        inspection = Mock(checks=5, repository=1000)
        inspection.delivery_bound.return_value = 100
        inspection.deadline_at.return_value = 1700000091000
        inspection.balances.return_value = dict(repositoryBytes=1000, checks=5, milliseconds=900, readBytes=4096)
        inputs = Mock(remaining_bytes=4096)
        inputs.inventory.return_value = []
        spec = dict(attempt='attempt', source={}, owned=[], readOnly=True, readableInputs=['data'],
                    inputs={'data': '/inputs/data'}, workflow=dict(inputBudget=10))
        request = dict(readInput=dict(version=2, id='1', key='data', cursor=None, maxBytes=100))
        replies = [request, dict(answer='done', program='')]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with patch.object(broker, 'ask', side_effect=replies), \
                    patch.object(broker, 'schema', return_value=[]), \
                    patch.object(broker, 'workflow_system', return_value='inspect'), \
                    patch('capabilities.inspection.Inspection', return_value=inspection), \
                    patch('capabilities.frozen_input_reader.FrozenInputReader', return_value=inputs), \
                    patch('capabilities.output_reader.OutputReader'):
                with progress.tracking(path, 'attempt-key'):
                    broker.proposal(spec, 'prompt')
            base, work = _read_terminal(path)
        inspection.invoke.assert_not_called()
        self.assertEqual(work['inspection'], 'v2')
        self.assertEqual(work['tools']['readInput'], dict(started=1, ok=0, blocked=1, failed=0, replayed=0))
        self.assertEqual(work['remaining']['checks'], 5)
        self.assertEqual(work['remaining']['readBytes'], 4096)
        # The accepted submission is verified advancement and resets the streak;
        # the blocked counter above proves the refusal itself was counted.
        self.assertEqual(work['repeat']['kind'], 'none')
        self.assertEqual(work['sequence'], base['sequence'])

    def test_broker_guard_denial_preserves_exception_and_counts_blocked(self):
        inspection = Mock(checks=5, repository=1000)
        inspection.delivery_bound.return_value = 100
        inspection.deadline_at.return_value = 1700000091000
        inspection.balances.return_value = dict(repositoryBytes=1000, checks=5, milliseconds=900, readBytes=4096)
        inputs = Mock(remaining_bytes=4096)
        inputs.inventory.return_value = []
        spec = dict(attempt='attempt', source={}, owned=[], readOnly=True, readableInputs=['data'],
                    inputs={'data': '/inputs/data'})
        request = dict(readInput=dict(version=2, id='1', key='data', cursor=None, maxBytes=100))

        def guard(method=None):
            if method is not None:
                raise ValueError('binding denied')

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with patch.object(broker, 'ask', return_value=request), \
                    patch('capabilities.inspection.Inspection', return_value=inspection), \
                    patch('capabilities.frozen_input_reader.FrozenInputReader', return_value=inputs), \
                    patch('capabilities.output_reader.OutputReader'):
                # The exception must escape the tracking body to mark the attempt failed.
                with self.assertRaisesRegex(ValueError, 'binding denied'):
                    with progress.tracking(path, 'attempt-key'):
                        broker.proposal(spec, 'prompt', guard=guard)
            base, work = _read_terminal(path)
        inspection.invoke.assert_not_called()
        self.assertEqual(base['phase'], 'failed')
        self.assertEqual(work['tools']['readInput'], dict(started=1, ok=0, blocked=1, failed=0, replayed=0))
        self.assertEqual(work['sequence'], base['sequence'])

    def test_detail_write_failure_is_nonfatal_and_relative_base_stays_silent(self):
        original = progress._atomic_write

        def failing(path, state):
            if path.name == 'vm-work.json':
                raise OSError('synthetic detail failure')
            original(path, state)

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_atomic_write', failing):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_offered(('readInput',))
                progress.work_begin('readInput')
                progress.work_complete('readInput', 'ok', dict(signal='range', key='a', detail=(0, 1)), {})
            base, work = _read_terminal(path)
        self.assertEqual(base['phase'], 'finished')
        self.assertIsNone(work)

        cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as tmp:
            try:
                os.chdir(tmp)
                with progress.tracking(Path('vm.json'), 'attempt-key'):
                    progress.work_offered(('readInput',))
                    progress.work_begin('readInput')
                    progress.work_complete('readInput', 'ok', None, {})
                self.assertTrue(_wait_for(lambda: Path('vm-progress.json').exists()
                                          and json.loads(Path('vm-progress.json').read_text())['phase'] == 'finished'))
                self.assertFalse(Path('vm-work.json').exists())
            finally:
                os.chdir(cwd)

    def test_oversized_detail_is_skipped_without_hiding_the_base(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            template = progress.ProgressAccumulator(hashlib.sha256(b'attempt-key').hexdigest())
            real_freeze = progress.ProgressAccumulator.freeze
            # Matching sequence, oversized body: the size gate itself must drop it,
            # through every generation including the terminal one.
            oversized = lambda sequence: dict(real_freeze(template, sequence), padding='x' * 9000)
            with patch.object(progress.ProgressAccumulator, 'freeze', side_effect=oversized):
                with progress.tracking(path, 'attempt-key'):
                    progress.mark('provider')
            base, work = _read_terminal(path)
        self.assertEqual(base['phase'], 'finished')
        self.assertIsNone(work)

    def test_adaptive_hook_keeps_detail_null_but_state_distinguishable(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                self.assertFalse(progress._work.get().adaptive_enabled)
                progress.work_adaptive('warning', dict(callsLeft=13))
                self.assertTrue(progress._work.get().adaptive_enabled)
            base, work = _read_terminal(path)
        self.assertIsNone(work['adaptive'])
        self.assertEqual(work['sequence'], base['sequence'])

    def test_adaptive_bridge_projects_bounded_detail_and_parses_under_the_reader(self):
        if shutil.which('node') is None:
            self.skipTest('node is not installed')
        detail = dict(step='step-1', ordinal=1, event='warning', verified=0, verifiedAt=None,
                      queued='warning', delivered=None, callsLeft=12, timeLeft=3300000,
                      thresholds=[70, 85, 95, 100], crossed=['warning'], stop=None, tokens=None)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_adaptive('warning', dict(detail, note='canary-text', prompt='canary-prompt'))
            base, work = _read_terminal(path)
            self.assertEqual(work['adaptive'], detail)
            self.assertNotIn('canary-text', json.dumps(work))
            self.assertNotIn('canary-prompt', json.dumps(work))
            self.assertEqual(work['sequence'], base['sequence'])
            script = (f"import {{readWork}} from {json.dumps(str(PACKAGE / 'lib/vm-work.ts'))};"
                      "const work = readWork(process.argv[1], process.argv[2], Number(process.argv[3]));"
                      "console.log(work ? 'parsed' : 'rejected');")
            result = subprocess.run(['node', '--experimental-strip-types', '--input-type=module', '-e', script,
                                     str(path.parent), 'attempt-key', str(base['sequence'])],
                                    capture_output=True, text=True, timeout=60, cwd=PACKAGE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'parsed')

    def test_adaptive_step_change_resets_step_state_but_totals_persist(self):
        first = dict(step='step-1', ordinal=1, event='warning', verified=0, verifiedAt=None,
                     queued='warning', delivered=None, callsLeft=12, timeLeft=250,
                     thresholds=[70, 85, 95, 100], crossed=['warning'], stop=None, tokens=None)
        second = dict(first, step='step-2', ordinal=2, event='step_started', verified=1,
                      verifiedAt=1700000000000, queued=None, crossed=[], timeLeft=1000)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_adaptive('warning', first)
                progress.work_adaptive('step_started', second)
            _, work = _read_terminal(path)
        self.assertEqual(work['adaptive'], second)
        self.assertEqual(work['adaptive']['verified'], 1)

    def test_emitted_detail_parses_under_the_landed_typescript_reader(self):
        if shutil.which('node') is None:
            self.skipTest('node is not installed')
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'attempt-key'):
                progress.work_inspection('v2')
                progress.work_offered(('readInput', 'workspaceEdit'))
                progress.work_begin('readInput')
                progress.work_complete('readInput', 'ok', dict(signal='range', key='a' * 64, detail=(0, 10)),
                                       dict(readBytes=42000, repositoryBytes=82000, checks=2, milliseconds=91000))
                progress.work_begin('workspaceEdit')
                progress.work_complete('workspaceEdit', 'ok',
                                       dict(signal='edit', key='b' * 64, digest='d1', expected='d0'), {})
            base, work = _read_terminal(path)
            golden = json.loads((GOLDEN / 'remediation.json').read_text())
            self.assertEqual(set(work), set(golden))
            self.assertEqual(set(work['remaining']), set(golden['remaining']))
            self.assertEqual(set(work['repeat']), set(golden['repeat']))
            self.assertIn(work['lastWork']['kind'], WORK_KINDS)
            self.assertIn(work['repeat']['kind'], REPEAT_KINDS)
            for counters in work['tools'].values():
                self.assertEqual(set(counters), set(golden['tools']['readInput']))
            script = (f"import {{readWork}} from {json.dumps(str(PACKAGE / 'lib/vm-work.ts'))};"
                      "const work = readWork(process.argv[1], process.argv[2], Number(process.argv[3]));"
                      "console.log(work ? 'parsed' : 'rejected');")
            result = subprocess.run(['node', '--experimental-strip-types', '--input-type=module', '-e', script,
                                     str(path.parent), 'attempt-key', str(base['sequence'])],
                                    capture_output=True, text=True, timeout=60, cwd=PACKAGE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'parsed')


if __name__ == '__main__':
    unittest.main()
