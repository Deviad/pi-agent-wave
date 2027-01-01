"""Offline read budget policy tests (PRD tasks/prd-vm-read-budget-policy.md). No VM, no network, no AgentFS."""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

PACKAGE = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(PACKAGE / 'scripts'), str(PACKAGE / 'lib')]

import delegate_core
import vm_broker
import vm_dispatch
from adaptive.control import Control
from capabilities.inspection import Inspection
from delegate_core import DelegateError


def budget_item(path, offset):
    return dict(read=path, offset=offset)


class ReadBudgetConfigTest(unittest.TestCase):
    def test_delegate_core_parse_vm_read_budget(self):
        self.assertIsNone(delegate_core.parse_vm_read_budget(None))
        self.assertEqual(delegate_core.parse_vm_read_budget('65536'), dict(version=1, repositoryBytes=65536))
        self.assertEqual(delegate_core.parse_vm_read_budget('131072'), dict(version=1, repositoryBytes=131072))
        for bad in ('', '0', '100', '16383', '4194305', 'abc', '-5'):
            with self.assertRaises(DelegateError, msg=bad):
                delegate_core.parse_vm_read_budget(bad)

    def test_no_host_env_fallback_for_budget(self):
        with patch.dict(os.environ, {'PI_WAVE_READ_BUDGET': '99999', 'VM_READ_BUDGET': '99999'}):
            self.assertIsNone(delegate_core.parse_vm_read_budget(None))
            self.assertIsNone(vm_dispatch.read_policy_from_config({}))
            self.assertEqual(delegate_core.parse_vm_read_budget('32768')['repositoryBytes'], 32768)

    def test_vm_dispatch_read_policy_spec_and_plan(self):
        policy = vm_dispatch.read_policy_from_config(dict(readPolicy=dict(version=1, repositoryBytes=32768)))
        self.assertEqual(policy, dict(version=1, repositoryBytes=32768))
        self.assertIsNone(vm_dispatch.read_policy_from_config({}))
        with self.assertRaises(ValueError):
            vm_dispatch.read_policy_from_config(dict(readPolicy=dict(version=1, repositoryBytes=5)))
        spec = dict(source={'a': 'x'}, adaptive=dict(plan=dict(maxProviderCalls=3)))
        vm_dispatch.apply_read_policy(spec, policy)
        self.assertEqual(spec['readPolicy'], dict(version=1, repositoryBytes=32768))
        self.assertEqual(spec['adaptive']['plan']['readBudgetBytes'], 32768)
        plain = dict(source={'a': 'x'})
        vm_dispatch.apply_read_policy(plain, None)
        self.assertNotIn('readPolicy', plain)


class InspectionReadBudgetTest(unittest.TestCase):
    def setUp(self):
        self.executions = []

    def make(self, repository_bytes=131072, repeat_limit=3):
        return Inspection({'doc': 'x' * 65536, 'other': 'y' * 65536}, self.executions.append,
                          time.monotonic() + 30, repository_bytes=repository_bytes, repeat_limit=repeat_limit)

    def read(self, session, i, offset=0, path='doc'):
        return session.invoke('readFiles', dict(version=2, id=str(i), reads=[budget_item(path, offset)]))

    def test_custom_repository_bytes_and_atomic_over_budget(self):
        session = self.make(repository_bytes=16384)
        first = session.invoke('readFiles', dict(version=2, id='b1', reads=[budget_item('doc', 0), budget_item('doc', 8192)]))
        self.assertEqual(first['kind'], 'ok')
        self.assertEqual(session.repository, 0)
        # Two-slice batch exceeds 0 remaining bytes: atomic refusal, no partial debit.
        over = session.invoke('readFiles', dict(version=2, id='b2', reads=[budget_item('doc', 16384), budget_item('doc', 24576)]))
        self.assertEqual(over['kind'], 'blocked')
        self.assertEqual(over['code'], 'budget_exhausted')
        self.assertEqual(over['remaining']['repositoryBytes'], 0)
        self.assertEqual(session.repository, 0)

    def test_exact_replay_zero_charge_and_justified_reread(self):
        session = self.make(repository_bytes=65536)
        first = self.read(session, 'r1', 0)
        self.assertEqual(first['kind'], 'ok')
        left_after_first = session.repository
        self.assertEqual(left_after_first, 65536 - 8192)
        again = self.read(session, 'r1', 0)
        self.assertEqual(again, first)
        self.assertEqual(session.repository, left_after_first, 'exact replay must not charge repository bytes')
        reread = self.read(session, 'r2', 0)
        self.assertEqual(reread['kind'], 'ok', 'justified reread with new id must succeed within byte budget')
        self.assertEqual(session.repository, left_after_first - 8192)

    def test_zero_novelty_repeat_surfaces_note_without_blocking_budgeted_reads(self):
        session = self.make(repository_bytes=131072, repeat_limit=3)
        self.assertEqual(self.read(session, 'p0', 0)['kind'], 'ok')
        r1 = self.read(session, 'p1', 0)
        r2 = self.read(session, 'p2', 0)
        self.assertEqual(r1['kind'], 'ok')
        self.assertEqual(r2['kind'], 'ok')
        self.assertIn('note', r1)
        self.assertIn('note', r2)
        r3 = self.read(session, 'p3', 0)
        self.assertEqual(r3['kind'], 'ok', 'v2 Inspection keeps rereads allowed within byte budget')
        self.assertIn('note', r3)
        self.assertNotIn('note', self.read(session, 'p4', 8192))


class LegacyBrokerReadBudgetTest(unittest.TestCase):
    def run_broker(self, batches, *, read_policy=None, input_budget=None, final_answer='done'):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = {'a.py': 'alpha content line.\n' * 5000, 'b.py': 'beta content line.\n' * 5000}
            # len(json.dumps(source)) > 48000 ensures indexed=True
            spec = dict(source=source, owned=['a.py'], readOnly=False, attempt='att-1',
                        graphNode='implement', workflow={'graph': 'build'})
            if read_policy is not None:
                spec['readPolicy'] = read_policy
            if input_budget is not None:
                spec['workflow']['inputBudget'] = input_budget
            seen_requests = []

            def fake_ask(spec_arg, request, system, deadline, policy=None, **kw):
                seen_requests.append(json.loads(request))
                if len(seen_requests) <= len(batches):
                    return batches[len(seen_requests) - 1]
                return dict(answer=final_answer, program='print(1)\n')

            with patch.object(vm_broker, 'ask', fake_ask):
                result = vm_broker.proposal(spec, 'task', None, None, evidence_path=root / 'progress.json')
            # Find progress record written by mark()
            progress_files = [p for p in root.rglob('*') if p.is_file()]
            progress_json = None
            for p in progress_files:
                try:
                    candidate = json.loads(p.read_text())
                except Exception:
                    continue
                if isinstance(candidate, dict) and 'reads' in candidate:
                    progress_json = candidate
            return result, seen_requests, progress_json

    def test_budget_mode_reads_more_than_eight_distinct_slices_and_free_duplicates(self):
        # 4 unique in batch 1; batch 2 = 4 new + 4 duplicates (8 items max per call).
        b1 = [budget_item('a.py', off) for off in (0, 8192, 16384, 24576)]
        b2 = [budget_item('a.py', off) for off in (32768, 40960, 49152, 57344)] + [budget_item('a.py', off) for off in (0, 8192, 16384, 24576)]
        b3 = [budget_item('a.py', off) for off in (65536, 73728, 81920, 90112, 98304)]  # 5 more -> 13 unique slices
        result, requests, progress = self.run_broker(
            [b1, b2, b3], read_policy=dict(version=1, repositoryBytes=131072))
        self.assertEqual(result['answer'], 'done')
        final_slices = requests[-1]['slices']
        self.assertEqual(len(final_slices), 13, 'budget mode must exceed legacy 8-slice cap')
        positions = [(s['path'], s['offset']) for s in final_slices]
        self.assertEqual(len(set(positions)), 13, 'duplicates must never be appended twice')
        # remainingBytes after batch1 = 131072 - 4*8192 = 98304; after batch2 (only 4 new) = 65536, NOT 32768.
        self.assertEqual(requests[1]['readBudget']['remainingBytes'], 131072 - 4 * 8192)
        self.assertEqual(requests[2]['readBudget']['remainingBytes'], 131072 - 8 * 8192)
        if progress is not None:
            self.assertIsInstance(progress['reads'], int)
            self.assertGreaterEqual(progress['reads'], 0)
            self.assertLessEqual(progress['reads'], 8)
            self.assertGreaterEqual(progress['repeats'], 0)
            self.assertLessEqual(progress['repeats'], progress['reads'])

    def test_budget_exhaustion_is_nonfatal_typed_with_balances(self):
        b1 = [budget_item('a.py', 0), budget_item('a.py', 8192)]  # 16384 bytes = full budget
        b2 = [budget_item('a.py', 16384)]
        result, requests, _ = self.run_broker(
            [b1, b2], read_policy=dict(version=1, repositoryBytes=16384))
        self.assertEqual(result['answer'], 'done')
        rb = requests[-1]['readBudget']
        self.assertEqual(rb['status'], 'budget_exhausted')
        self.assertEqual(rb['remainingBytes'], 0)
        self.assertEqual(rb['resource'], 'repositoryBytes')
        self.assertEqual(len(requests[-1]['slices']), 2)

    def test_context_headroom_exhaustion_nonfatal(self):
        b1 = [budget_item('a.py', 0)]
        # inputBudget far too small to add 8192-char slice to serialized request.
        result, requests, _ = self.run_broker(
            [b1, [budget_item('a.py', 8192)]],
            read_policy=dict(version=1, repositoryBytes=131072),
            input_budget=9000)
        self.assertEqual(result['answer'], 'done')
        rb = requests[-1]['readBudget']
        self.assertEqual(rb['status'], 'budget_exhausted')
        self.assertEqual(rb['resource'], 'providerContext')

    def test_repeat_streak_warns_then_nonfatal_repeat_limit_without_raising(self):
        same = [budget_item('a.py', 0)]
        result, requests, _ = self.run_broker(
            [same, same, same, same, [budget_item('a.py', 8192)]],
            read_policy=dict(version=1, repositoryBytes=65536))
        self.assertEqual(result['answer'], 'done')
        # requests indices: 0 initial prompt; 1 after batch1 (first novel read -> ok, streak 0);
        # 2 after batch2 (streak 1 warning); 3 after batch3 (streak 2 warning); 4 after batch4 (streak 3 repeat_limit);
        # 5 after batch5 new slice (ok, streak reset).
        self.assertEqual(requests[1]['readBudget']['status'], 'ok')
        self.assertEqual(requests[2]['readBudget']['status'], 'warning')
        self.assertEqual(requests[3]['readBudget']['status'], 'warning')
        self.assertEqual(requests[4]['readBudget']['status'], 'repeat_limit')
        self.assertEqual(requests[5]['readBudget']['status'], 'ok')
        self.assertEqual(len(requests[-1]['slices']), 2)

    def test_unmarked_legacy_still_enforces_eight_reads(self):
        batches = [[budget_item('a.py', off) for off in (0, 8192)] for _ in range(5)]
        # Each batch has new offsets so 8 distinct slices exhaust budget at batch 5.
        batches = [[budget_item('a.py', i * 8192), budget_item('a.py', (i + 5) * 8192)] for i in range(5)]
        with self.assertRaises(ValueError) as ctx:
            self.run_broker(batches, read_policy=None)
        self.assertIn('invalid or exhausted VM snapshot read', str(ctx.exception))


class AdaptiveReadCeilingTest(unittest.TestCase):
    def make_control(self, read_budget=None):
        plan = dict(maxProviderCalls=50, reserveMs=0, stepWallMs=1000, thresholds=[70, 85, 95, 100])
        if read_budget is not None:
            plan['readBudgetBytes'] = read_budget
        envelope = dict(deadline=time.monotonic_ns() + 60_000_000_000, plan=plan)
        with tempfile.TemporaryDirectory() as td:
            c = Control(Path(td) / 'control.json', envelope, lambda event: None, lambda *_: True)
        c.step = dict(id='step-a')
        c.guard = lambda: None
        c.deadline = time.monotonic_ns() + 60_000_000_000
        records = []
        c.reserve = lambda record: records.append(record)
        return c, records

    def test_control_reads_ceiling_is_bytes_when_plan_has_read_budget(self):
        c, records = self.make_control(read_budget=32768)
        c.debit('reads', 8192)
        c.debit('reads', 8192)
        self.assertEqual(c.reads, 16384)
        c.debit('reads', 8192)
        self.assertEqual(c.reads, 24576, 'more than 8 read units allowed when budget is bytes')
        with self.assertRaisesRegex(ValueError, 'adaptive_exhausted_reads'):
            c.debit('reads', 8192 + 1)
        self.assertEqual([r['count'] for r in records if r['resource'] == 'reads'], [8192, 8192, 8192])

    def test_control_reads_ceiling_stays_legacy_without_budget_marker(self):
        c, _ = self.make_control(read_budget=None)
        c.debit('reads', 8)
        with self.assertRaisesRegex(ValueError, 'adaptive_exhausted_reads'):
            c.debit('reads', 1)

    def test_debit_ceilings_and_chain_verifier_constant(self):
        from adaptive.budget_controller import debit_ceilings
        from adaptive.chain_verifier import ChainVerifier
        self.assertEqual(debit_ceilings(dict(maxProviderCalls=5))['reads'], 8)
        self.assertEqual(debit_ceilings(dict(maxProviderCalls=5, readBudgetBytes=65536))['reads'], 65536)
        src = (PACKAGE / 'scripts/adaptive/chain_verifier.py').read_text()
        self.assertIn('debit_ceilings(self.plan)', src)
        self.assertTrue(ChainVerifier)

    def test_preview_repair_prices_utf8_bytes_in_budget_mode(self):
        report = 'r' * 8192 * 9  # 9 slices (73728 chars > 8 slice cap) needs budget limit
        spec = dict(workflow=dict(pagesDigest='d' * 64), adaptive=dict(automatic=dict(repair={})))
        source = {'@wave/report-repair': report}
        control = SimpleNamespace(reads=0, read_budget=131072, calls=0, plan=dict(maxProviderCalls=20))
        slices, seen = [], set()
        with patch.object(vm_broker, 'append_slice', wraps=vm_broker.append_slice):
            vm_broker._preview_repair(spec, source, slices, control)
        self.assertEqual(len(slices), 9)
        # Over-budget byte case raises without partial slices.
        tight = SimpleNamespace(reads=120000, read_budget=131072, calls=0, plan=dict(maxProviderCalls=20))
        with self.assertRaisesRegex(ValueError, 'adaptive_insufficient_repair_capacity'):
            vm_broker._preview_repair(spec, source, [], tight)


if __name__ == '__main__':
    unittest.main()
