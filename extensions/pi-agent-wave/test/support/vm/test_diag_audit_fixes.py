import json
import os
import tempfile
import time
import resource
import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from pathlib import Path

import diag_cli
import diag_journal


def make_journal(droot, run_id='run-audit-1', attempt_id='att-audit-1', operation_id='op-1', wave_revision=None, extra_policy=None):
    cfg = {
        'diagnosticsDir': droot,
        'runId': run_id,
        'attemptId': attempt_id,
        'operationId': operation_id,
        'state': 'running',
    }
    if wave_revision is not None:
        cfg['waveRevision'] = wave_revision
    policy = dict(summary=True, privateTraces=False)
    if extra_policy:
        policy.update(extra_policy)
    return diag_journal.JournalWriter(cfg, policy)


class DiagAuditFixesTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.gh = str(self.root / 'gh')
        self.droot = os.path.join(self.gh, 'diagnostics')
        self.db = os.path.join(self.gh, 'graph.db')
        self._old_db = os.environ.get('DELEGATE_GRAPH_DB')
        os.environ['DELEGATE_GRAPH_DB'] = self.db

    def tearDown(self):
        if self._old_db is None:
            os.environ.pop('DELEGATE_GRAPH_DB', None)
        else:
            os.environ['DELEGATE_GRAPH_DB'] = self._old_db
        self.tmpdir.cleanup()

    def _bridge(self, req):
        return diag_cli.handle_bridge(dict(req, graphHome=self.gh, dbPath=self.db))

    def test_bridge_rejects_write_and_replay_actions_for_non_operator_cli(self):
        j = make_journal(self.droot)
        j.emit('lifecycle', summary='done', terminal_state='completed')
        for action in ('grant', 'revoke', 'delete', 'sweep', 'replay'):
            out = self._bridge({'bridgeAction': action, 'runId': 'run-audit-1', 'attemptId': 'att-audit-1', 'confirm': True})
            self.assertTrue(out.get('denied') or out.get('status') == 'denied', f'{action} must be denied without operatorCli: {out}')

    def test_bridge_event_lookup_and_operation_filter(self):
        j1 = make_journal(self.droot, attempt_id='att-op1', operation_id='op-A')
        ev1 = j1.emit('validator', summary='for op A', severity='error')
        j1.emit('lifecycle', summary='end 1', terminal_state='failed')
        j2 = make_journal(self.droot, attempt_id='att-op2', operation_id='op-B')
        ev2 = j2.emit('validator', summary='for op B', severity='error')
        j2.emit('lifecycle', summary='end 2', terminal_state='failed')

        ev_out = self._bridge({'bridgeAction': 'event', 'runId': 'run-audit-1', 'eventId': ev1['id'], 'operatorCli': True})
        self.assertEqual(ev_out.get('status'), 'ok', ev_out)
        self.assertEqual(ev_out['event']['id'], ev1['id'])
        self.assertEqual(ev_out['event']['summary'], 'for op A')

        miss = self._bridge({'bridgeAction': 'event', 'runId': 'run-audit-1', 'eventId': 'ev-99999999-nope', 'operatorCli': True})
        self.assertEqual(miss.get('status'), 'never-recorded')

        filt = self._bridge({'bridgeAction': 'events', 'runId': 'run-audit-1', 'operationId': 'op-B', 'operatorCli': True})
        ids = [e['id'] for e in filt['events']]
        self.assertIn(ev2['id'], ids)
        self.assertNotIn(ev1['id'], ids)

    def test_wave_revision_default_from_git_and_report_consistency(self):
        droot = self.droot
        cfg = {'diagnosticsDir': droot, 'runId': 'run-rev', 'attemptId': 'att-rev', 'operationId': 'op-r'}
        j = diag_journal.JournalWriter(cfg, {'summary': True, 'privateTraces': False})
        ev = j.emit('lifecycle', summary='x')
        j.emit('lifecycle', summary='end', terminal_state='completed')
        rm = diag_journal.read_meta(droot, 'run-rev', 'att-rev')
        meta = rm[1] if isinstance(rm, tuple) else rm
        self.assertNotEqual(meta.get('waveRevision'), 'unknown')
        self.assertTrue(meta.get('waveRevision'))
        self.assertTrue(ev.get('waveRevision') and ev['waveRevision'] != 'unknown')
        res = self._bridge({'bridgeAction': 'report', 'runId': 'run-rev', 'operatorCli': True})
        rep = res.get('report') or res
        self.assertTrue(rep['wave']['buildRevision'] != 'unknown', f"buildRevision was {rep['wave']['buildRevision']}")

    def test_trace_cap_enforced_under_lock_without_partial_file(self):
        cfg_policy = {'summary': True, 'privateTraces': True, 'maxAttemptTraceBytes': 32768}
        j = make_journal(self.droot, run_id='run-tcap', attempt_id='att-tcap', extra_policy=cfg_policy)
        t1 = j.put_trace('program', 'syntax', 'a' * 11000, 'f' * 64)
        self.assertIsNotNone(t1, 'first trace within 32768 cap must be retained')
        t2 = j.put_trace('program', 'syntax', 'b' * 11000, 'e' * 64)
        self.assertIsNotNone(t2, 'second trace within 32768 cap must be retained')
        t3 = j.put_trace('program', 'syntax', 'c' * 11000, 'd' * 64)
        self.assertIsNone(t3, 'third trace exceeding per-attempt trace byte cap must be refused')
        tdir = Path(j.attempt_dir) / 'trace'
        self.assertEqual(len(list(tdir.glob('*.json'))), 2, 'refused trace must not leave a partial or extra file')
        rm = diag_journal.read_meta(self.droot, 'run-tcap', 'att-tcap')
        meta = rm[1] if isinstance(rm, tuple) else rm
        self.assertLessEqual(int(meta.get('traceBytes') or 0), 32768)
        self.assertIsNone(j.put_trace('program', 'syntax', 'x' * 530000, 'c' * 64), 'single trace above 524288 bytes must be refused')

    def test_trace_policy_validation_range(self):
        with self.assertRaises(ValueError):
            diag_journal.validate_policy({'summary': True, 'privateTraces': True, 'maxAttemptTraceBytes': 100})
        ok = diag_journal.validate_policy({'summary': True, 'privateTraces': True, 'maxAttemptTraceBytes': 32768})
        self.assertIsNotNone(ok)
        self.assertEqual(ok['maxAttemptTraceBytes'], 32768)

    def test_benchmark_turn_emission_budget_under_5ms_mean(self):
        j = make_journal(self.droot, run_id='run-bench', attempt_id='att-bench')
        for _ in range(3):
            j.emit('tool', summary='warmup tool', actor='broker')
        times = []
        cpu_times = []
        user_times = []
        for turn in range(20):
            t0 = time.perf_counter()
            c0 = time.process_time()
            u0 = resource.getrusage(resource.RUSAGE_SELF).ru_utime
            j.emit('provider', summary=f'turn {turn} request', actor='broker')
            j.emit('tool', summary=f'turn {turn} call', actor='broker')
            j.emit('tool', summary=f'turn {turn} result', actor='broker')
            j.emit('tool', summary=f'turn {turn} result2', actor='broker')
            j.emit('validator', summary=f'turn {turn} validator', actor='validator')
            j.emit('tool', summary=f'turn {turn} call2', actor='broker')
            j.emit('check.result', summary=f'turn {turn} check', actor='guest', data={'ok': True})
            j.emit('lifecycle', summary=f'turn {turn} step', actor='lifecycle')
            times.append((time.perf_counter() - t0) * 1000.0)
            cpu_times.append((time.process_time() - c0) * 1000.0)
            user_times.append((resource.getrusage(resource.RUSAGE_SELF).ru_utime - u0) * 1000.0)
        mean_ms = sum(times) / len(times)
        mean_cpu_ms = sum(cpu_times) / len(cpu_times)
        mean_user_ms = sum(user_times) / len(user_times)
        j.emit('lifecycle', summary='end', terminal_state='completed')
        Path(self.droot, 'turn-budget-measured.json').write_text(json.dumps({
            'turns': len(times), 'meanTurnWallMs': mean_ms, 'meanTurnTotalCpuMs': mean_cpu_ms,
            'meanTurnUserCpuMs': mean_user_ms, 'maxTurnWallMs': max(times), 'budgetMeanUserCpuMs': 5.0,
        }, indent=2))
        self.assertLess(mean_user_ms, 5.0, f'mean turn user-space capture CPU time {mean_user_ms:.3f} ms exceeds 5 ms budget (wall {mean_ms:.3f} ms, totalCPU {mean_cpu_ms:.3f} ms)')


if __name__ == '__main__':
    unittest.main()
