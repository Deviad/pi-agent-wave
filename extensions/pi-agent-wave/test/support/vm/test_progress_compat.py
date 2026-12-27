"""US-009 M17/M18: compatibility and rollback replay with the real producers.

Synthetic data only: temporary directories, the golden fixture binding, a scripted
provider double (patched broker.ask) and local Inspection doubles. No provider,
network, credentials, real workspace or VM boot. Diagnostics "off" uses the
existing producer switch: a relative base path has no identified private detail
destination, so vm-work.json is never written while every base milestone still
publishes (vm_progress.tracking). The long session crosses the historical
sequence-96 / call-16 ceilings in both modes.

Run directly:  python3 -I -B test/support/vm/test_progress_compat.py
Emit mode:     python3 -I -B test/support/vm/test_progress_compat.py --emit DIR on|off
"""
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_progress as progress
import vm_broker as broker
from capabilities.inspection import Inspection

PACKAGE = Path(__file__).resolve().parents[3]
GOLDEN = PACKAGE / 'test/support/progress-golden'
BINDING = json.loads((GOLDEN / 'binding.json').read_text())
TERMINAL = ('finished', 'failed')
BASE_KEYS = {'attempt', 'sequence', 'calls', 'snapshot', 'reads', 'repeats', 'reason', 'correction', 'phase', 'at'}
PROVIDER_ROUNDS = 120
CHECK_ROUNDS = 2


def _wait_for(predicate, timeout=10):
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


def _long_session(folder, *, diagnostics, key=BINDING['key']):
    """One long synthetic attempt: a provider loop past the old ceilings, then the
    real broker milestone path (proposal -> ask -> checks -> submitted) driven by a
    scripted provider double. Returns the work result, routing and terminal files."""
    executed = []
    consumed = []
    replies = [dict(check=f'print({i})') for i in range(CHECK_ROUNDS)] + [dict(answer='done', program='')]

    def check(program):
        executed.append(program)
        return dict(status=0)

    def fake_ask(spec, payload, system, deadline, *args, **kwargs):
        consumed.append(payload)
        return replies[len(consumed) - 1]

    spec = dict(attempt='attempt', source={'doc': 'x' * 48001}, readOnly=True, owned=[], interactive=[])
    balances = dict(readBytes=40000, repositoryBytes=80000, checks=3, milliseconds=300000)
    cwd = os.getcwd()
    try:
        if diagnostics:
            path = folder / 'vm.json'
        else:
            # The existing detail-off switch: a relative base path carries no work accumulator.
            os.chdir(folder)
            path = Path('vm.json')
        with progress.tracking(path, key):
            state, _, _ = progress._active.get()
            for index in range(PROVIDER_ROUNDS):
                progress.mark('provider')
                progress.mark('returned')
                progress.work_begin('readInput')
                progress.work_complete('readInput', 'ok', dict(signal='range', key=f'k{index}', detail=(0, 10)), balances)
                if index % 10 == 0:
                    progress.adaptive_progress(dict(step='s1', event='warning', verified=0, verifiedAt=None,
                                                    callsLeft=1, queued=None, timeLeft=60000))
            with patch.object(broker, 'ask', side_effect=fake_ask):
                answer = broker.proposal(spec, 'compat prompt', check)
            calls_at_end = progress.provider_call()
        base, work = _read_terminal(path)
    finally:
        os.chdir(cwd)
    return dict(answer=answer, executed=executed, consumed=consumed, base=base, work=work,
                calls_at_end=calls_at_end, state_calls=state['calls'])


class CompatReplay(unittest.TestCase):
    def test_long_session_diagnostics_on_off_same_work_routing_and_budgets(self):
        with tempfile.TemporaryDirectory() as on_tmp, tempfile.TemporaryDirectory() as off_tmp:
            on = _long_session(Path(on_tmp), diagnostics=True)
            off = _long_session(Path(off_tmp), diagnostics=False)
        # Same work result and routing: identical answer, executed checks and provider payloads.
        self.assertEqual(on['answer'], dict(answer='done', program=''))
        self.assertEqual(on['answer'], off['answer'])
        self.assertEqual(on['executed'], off['executed'])
        self.assertEqual(len(on['executed']), CHECK_ROUNDS)
        self.assertEqual(on['consumed'], off['consumed'])
        self.assertEqual(len(on['consumed']), CHECK_ROUNDS + 1)
        for run in (on, off):
            base = run['base']
            # The only additive base key is the provider boundary, even with detail disabled.
            self.assertEqual(set(base), BASE_KEYS | {'adaptive', 'callStartedAt'})
            self.assertLessEqual(base['callStartedAt'], base['at'])
            self.assertEqual(base['phase'], 'finished')
            self.assertEqual(base['attempt'], BINDING['digest'])
            # The scripted provider double replaces broker.ask's own provider marks,
            # so the counted calls are exactly the PROVIDER_ROUNDS explicit marks.
            self.assertEqual(base['calls'], PROVIDER_ROUNDS)
            self.assertEqual(run['calls_at_end'], base['calls'])
            self.assertEqual(run['state_calls'], base['calls'])
            # The mechanical limit fix survives with diagnostics disabled.
            self.assertGreater(base['sequence'], 96)
            self.assertGreater(base['calls'], 16)
            self.assertLessEqual(len(json.dumps(base).encode()), 1024)
        self.assertEqual(on['base']['calls'], off['base']['calls'])
        self.assertEqual(on['base']['reads'], off['base']['reads'])
        self.assertEqual(on['base']['repeats'], off['base']['repeats'])
        self.assertEqual(on['base']['snapshot'], off['base']['snapshot'])
        self.assertEqual(on['base']['adaptive'], off['base']['adaptive'])
        # Detail production is the only difference.
        self.assertIsNone(off['work'])
        self.assertIsNotNone(on['work'])
        self.assertEqual(on['work']['sequence'], on['base']['sequence'])
        self.assertEqual(on['work']['attempt'], on['base']['attempt'])
        self.assertEqual(on['work']['inspection'], 'legacy')
        self.assertEqual(on['work']['version'], 2)
        self.assertEqual(on['work']['completedCalls'], PROVIDER_ROUNDS)
        self.assertEqual(on['work']['tools']['runCheck'],
                         dict(started=CHECK_ROUNDS, ok=CHECK_ROUNDS, blocked=0, failed=0, replayed=0))
        # Same check budget: three legacy checks minus the two executed.
        self.assertEqual(on['work']['remaining']['checks'], 1)
        self.assertEqual(on['work']['lastWork']['kind'], 'proposal_submitted')
        self.assertLessEqual(len(json.dumps(on['work']).encode()), 8192)

    def test_v2_inspection_ledger_parity_diagnostics_on_off(self):
        class Workspace:
            def __init__(self):
                self.files = {'a.txt': 'x'}
                self.digests = {'a.txt': __import__('hashlib').sha256(b'x').hexdigest()}
                self.status = 0

            def read(self, path, offset=0):
                return dict(text=self.files[path], digest=self.digests[path], nextOffset=None)

            def edit(self, path, expected, replacements):
                if self.digests.get(path) != expected:
                    raise ValueError('digest')
                self.files[path] += '-edit'
                self.digests[path] = __import__('hashlib').sha256(self.files[path].encode()).hexdigest()
                return self.digests[path]

            def run(self, argv, cwd, timeout_ms):
                return dict(status=self.status, streams={})

        def script(now):
            ws = Workspace()
            session = Inspection({'doc': 'hello world'}, lambda program: dict(status=0),
                                 now + 30, workspace=ws,
                                 retain=lambda observation: dict(status=observation['status']))
            progress.work_inspection('v2')
            progress.work_offered(('readFiles', 'runCheck', 'workspaceRun', 'workspaceEdit', 'workspaceRead'))
            results = []
            args = dict(version=2, id='1', reads=[dict(read='doc', offset=0)])
            results.append(session.invoke('readFiles', args))
            results.append(session.invoke('readFiles', args))  # replay
            results.append(session.invoke('readFiles', dict(args, reads=[dict(read='doc', offset=1)])))  # conflict
            results.append(session.invoke('runCheck', dict(version=2, id='2', check='zero')))
            run = dict(version=2, argv=['true'], cwd='.', timeoutMs=1000)
            results.append(session.invoke('workspaceRun', dict(run, id='3')))
            ws.status = 1
            results.append(session.invoke('workspaceRun', dict(run, id='4')))  # nonzero exit, ok transport
            edit = dict(version=2, id='e', path='a.txt', expectedDigest=ws.digests['a.txt'],
                        replacements=[dict(old='x', new='x-edit')])
            results.append(session.invoke('workspaceEdit', edit))
            results.append(session.invoke('workspaceRead', dict(version=2, id='5', path='a.txt', offset=0)))
            return results, session.checks, session.repository

        runs = {}
        for mode in (True, False):
            with tempfile.TemporaryDirectory() as tmp:
                cwd = os.getcwd()
                try:
                    if mode:
                        path = Path(tmp) / 'vm.json'
                    else:
                        os.chdir(tmp)
                        path = Path('vm.json')
                    # Compare exact replies at the same ledger instant without freezing the publisher clock.
                    with progress.tracking(path, BINDING['key']), patch('capabilities.inspection.time', wraps=time) as clock:
                        clock.monotonic.return_value = time.monotonic()
                        results, checks, repository = script(clock.monotonic())
                    base, work = _read_terminal(path)
                finally:
                    os.chdir(cwd)
            runs[mode] = dict(results=results, checks=checks, repository=repository, base=base, work=work)
        on, off = runs[True], runs[False]
        # Identical tool replies and identical authoritative ledger balances either way.
        self.assertEqual(on['results'], off['results'])
        self.assertEqual(on['checks'], off['checks'])
        self.assertEqual(on['repository'], off['repository'])
        self.assertEqual(on['base']['calls'], off['base']['calls'])
        self.assertIsNone(off['work'])
        self.assertEqual(on['work']['remaining']['checks'], on['checks'])
        self.assertEqual(on['work']['remaining']['repositoryBytes'], on['repository'])
        self.assertEqual(on['work']['tools']['readFiles'], dict(started=3, ok=1, blocked=1, failed=0, replayed=1))
        self.assertEqual(on['work']['tools']['runCheck'], dict(started=1, ok=1, blocked=0, failed=0, replayed=0))
        self.assertEqual(on['work']['tools']['workspaceRun'], dict(started=2, ok=2, blocked=0, failed=0, replayed=0))
        self.assertEqual(on['work']['exits']['workspaceRun'], dict(zero=1, nonzero=1, unknown=0))
        self.assertEqual(on['work']['tools']['workspaceEdit'], dict(started=1, ok=1, blocked=0, failed=0, replayed=0))
        self.assertEqual(on['work']['sequence'], on['base']['sequence'])

    def test_adaptive_marks_past_96_identical_base_both_modes(self):
        finals = {}
        for mode in (True, False):
            with tempfile.TemporaryDirectory() as tmp:
                cwd = os.getcwd()
                try:
                    if mode:
                        path = Path(tmp) / 'vm.json'
                    else:
                        os.chdir(tmp)
                        path = Path('vm.json')
                    with progress.tracking(path, BINDING['key']):
                        state, _, _ = progress._active.get()
                        for index in range(150):
                            progress.mark('provider')
                            progress.adaptive_progress(dict(step='s1', event='warning', verified=0, verifiedAt=None,
                                                            callsLeft=1, queued=None, timeLeft=60000))
                            progress.mark('returned')
                        self.assertGreater(state['sequence'], 96)
                        self.assertEqual(progress.provider_call(), 150)
                    base, work = _read_terminal(path)
                finally:
                    os.chdir(cwd)
            finals[mode] = (base, work)
        on_base, on_work = finals[True]
        off_base, off_work = finals[False]
        self.assertEqual(on_base['sequence'], off_base['sequence'])
        self.assertEqual(on_base['calls'], off_base['calls'])
        self.assertEqual(on_base['adaptive'], off_base['adaptive'])
        self.assertEqual(on_base['phase'], 'finished')
        self.assertIsNone(off_work)
        self.assertIsNotNone(on_work)


def emit(directory, mode, key=BINDING['key']):
    """Write one terminal long-session snapshot set for the TypeScript readers."""
    folder = Path(directory) / 'acpx' / BINDING['name']
    folder.mkdir(parents=True, exist_ok=True)
    run = _long_session(folder, diagnostics=(mode == 'on'), key=key)
    print(json.dumps(dict(phase=run['base']['phase'], calls=run['base']['calls'],
                          sequence=run['base']['sequence'], workPresent=run['work'] is not None)))


if __name__ == '__main__':
    if len(sys.argv) >= 4 and sys.argv[1] == '--emit':
        emit(sys.argv[2], sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else BINDING['key'])
    else:
        unittest.main()
