"""RED/GREEN coverage for remaining US-001/US-002/US-003/US-004 diagnostic field boxes."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = str(Path(__file__).resolve().parents[3] / 'scripts')
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import diag_cli
import diag_emit
import diag_journal
import diag_summary


class TestDiagFinalBoxes(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='diag-final-')
        self.root = Path(self.tmp.name)
        self.diag_root = self.root / 'diagnostics'
        self.run_id = 'run_final_boxes'
        self.aid = 'att-final-1'
        self.policy = {
            'version': 1, 'summary': True, 'privateTraces': True,
            'summaryRetentionDays': 7, 'traceRetentionDays': 7,
            'maxTotalBytes': 100_000_000, 'maxAttemptSummaryBytes': 10_000_000,
        }

    def tearDown(self):
        self.tmp.cleanup()

    def _writer(self, aid=None):
        aid = aid or self.aid
        return diag_journal.JournalWriter({
            'diagnosticsDir': str(self.diag_root), 'runId': self.run_id,
            'operationId': 'op-final', 'attemptId': aid, 'graphNode': 'implement',
        }, policy=self.policy)

    def test_overview_provenance_labels_all_five_categories(self):
        w = self._writer()
        w.emit('assignment', actor='broker', summary='Assigned task.', data={}, provenance='observed')
        w.emit('worker.note', stage='work', actor='worker', summary='Worker states it is checking.', data={}, provenance='worker-reported')
        w.emit('tool.response', stage='read', actor='broker', summary='Broker confirmed slice read.', data={'tool': 'slice', 'outcome': 'ok'}, provenance='observed')
        w.emit('operator.report', stage='operator', actor='operator', summary='Operator note attached.', data={}, provenance='observed')
        w.emit('hypothesis', stage='summary', actor='broker', summary='Possible cause inferred.', data={}, provenance='inferred')
        w.emit('lifecycle.terminal', actor='broker', summary='done', terminal_state='failed')
        s = diag_summary.build_attempt_summary(str(self.diag_root), self.run_id, self.aid)
        self.assertEqual(s['status'], 'recorded')
        provs = {o.get('provenance') for o in s['incidentOverview']}
        for expected in ('worker-reported', 'broker-confirmed', 'operator', 'inferred'):
            self.assertIn(expected, provs, f'missing provenance label {expected} in {provs}')
        for o in s['incidentOverview']:
            self.assertIn(o.get('provenance'), ('observed', 'worker-reported', 'broker-confirmed', 'operator', 'inferred'))
        legend = s.get('provenanceLegend') or {}
        for key in ('observed', 'worker-reported', 'broker-confirmed', 'operator', 'inferred'):
            self.assertIn(key, legend)

    def test_repetitive_events_collapsed_with_counts_and_links_failures_kept(self):
        w = self._writer()
        for _ in range(8):
            w.emit('tool.action', stage='read', actor='broker', summary='Repeated slice of pkg/a.py.', data={'tool': 'slice'})
        w.emit('tool.action', stage='check', actor='broker', summary='Ran distinct build command.', data={'tool': 'run'})
        w.emit('lifecycle.error', stage='terminal', actor='broker', summary='Distinct fatal error.', data={}, severity='error')
        w.emit('lifecycle.terminal', actor='broker', summary='done', terminal_state='failed')
        s = diag_summary.build_attempt_summary(str(self.diag_root), self.run_id, self.aid)
        collapsed = s.get('collapsed') or []
        self.assertTrue(any(c.get('count') == 8 for c in collapsed), f'expected count=8 in {collapsed}')
        grp = next(c for c in collapsed if c['count'] == 8)
        self.assertEqual(len(grp['eventIds']), 8)
        self.assertTrue(grp.get('firstEventId') and grp.get('lastEventId'))
        self.assertEqual(grp['eventIds'][0], grp['firstEventId'])
        self.assertEqual(grp['eventIds'][-1], grp['lastEventId'])
        ct = s.get('collapsedTurns') or []
        self.assertTrue(any(t.get('summary') == 'Ran distinct build command.' and t.get('eventId') for t in ct), f'distinct non-collapsed missing: {ct}')
        self.assertTrue(any(t.get('summary') == 'Distinct fatal error.' and t.get('eventId') for t in ct), f'failure event missing from collapsedTurns: {ct}')
        self.assertEqual(len(s['turns']), 10)
        evs_all = diag_summary.read_attempt_events(str(self.diag_root), self.run_id, self.aid, {'limit': 1000})['events']
        self.assertEqual(sum(t.get('count', 1) for t in ct), len(evs_all))

    def test_root_confusion_names_requested_path_feedback_and_logical_roots(self):
        w = self._writer()
        a1 = w.emit('tool.action', stage='read', actor='broker', summary='Slice requested.', data={
            'tool': 'slice', 'requestedPath': {'rootKind': 'absolute-other', 'path': 'src/lib/thing.py'},
            'selectedRootMode': 'snapshot', 'availableRootModes': ['workspace', 'snapshot', 'inputs'],
        })
        w.emit('tool.response', stage='read', actor='broker', summary='Slice missing.', severity='warn', data={
            'tool': 'slice', 'outcome': 'missing', 'reason': 'snapshot.unknown-key',
        }, links={'requestEventId': a1['id']})
        a2 = w.emit('tool.action', stage='read', actor='broker', summary='Retry slice.', data={
            'tool': 'slice', 'requestedPath': {'rootKind': 'workspace', 'path': 'src/lib/thing.py'},
            'selectedRootMode': 'workspace', 'availableRootModes': ['workspace', 'snapshot', 'inputs'],
        })
        w.emit('lifecycle.terminal', actor='broker', summary='done', terminal_state='completed')
        s = diag_summary.build_attempt_summary(str(self.diag_root), self.run_id, self.aid)
        rc = s['rootConfusion'][0]
        self.assertEqual(rc.get('requestedPath'), 'src/lib/thing.py')
        self.assertTrue(rc.get('feedback'), f'feedback missing: {rc}')
        self.assertEqual(rc.get('nextActionEventId'), a2['id'])
        roots = rc.get('availableLogicalRoots') or {}
        for key in ('repositoryCheckout', 'vmWorkspace', 'snapshotKeys', 'mountedInputs'):
            self.assertIn(key, roots, f'missing logical root {key} in {roots}')

    def test_boundary_validator_correction_and_check_fields(self):
        bd = diag_emit.BrokerDiag({
            'diagnosticsDir': str(self.diag_root), 'runId': self.run_id,
            'operationId': 'op-final', 'attemptId': self.aid,
            'adapter': 'claude-code', 'model': 'test-model',
            'policy': self.policy,
        }, policy=self.policy)
        text_bad = 'def f(:\n    return "literal\\n"\n'
        lid, sha, tref, bid = bd.boundary('program', text_bad)
        bd.validation('program', text_bad, 'SyntaxError: invalid syntax (line 1, col 7)', will_correct=True)
        text_good = 'def f():\n    return "literal\\n"\n'
        bd.validation('program', text_good, None, will_correct=True)
        bd.writer.emit('lifecycle.terminal', actor='broker', summary='done', terminal_state='completed')

        bd2 = diag_emit.BrokerDiag({
            'diagnosticsDir': str(self.diag_root), 'runId': self.run_id,
            'operationId': 'op-final', 'attemptId': self.aid + '-stop',
            'adapter': 'claude-code', 'model': 'test-model',
            'policy': self.policy,
        }, policy=self.policy)
        bd2.validation('program', 'def broken(:\n', 'SyntaxError: invalid syntax (line 1, col 12)', will_correct=False, stop_class='exhausted')
        bd2.writer.emit('lifecycle.terminal', actor='broker', summary='failed', terminal_state='failed')

        bd.check_result('x = 1', 0, {'ok': True})
        evs = diag_summary.read_attempt_events(str(self.diag_root), self.run_id, self.aid, {'limit': 1000})['events']
        b0 = next(e for e in evs if e['kind'] == 'boundary')
        self.assertEqual(b0['data'].get('bytes'), len(text_bad.encode('utf-8')))
        self.assertEqual(b0['data'].get('physicalNewlines'), text_bad.count(chr(10)))
        self.assertEqual(b0['data'].get('physicalNewlines'), 2)
        self.assertEqual(b0['data'].get('literalNewlines'), 1)
        self.assertEqual(b0['data'].get('adapter'), 'claude-code')
        self.assertEqual(b0['data'].get('model'), 'test-model')
        vals = [e for e in evs if e['kind'] == 'validator']
        self.assertGreaterEqual(len(vals), 2)
        self.assertEqual(vals[0]['data'].get('field'), 'program')
        self.assertEqual(vals[0]['data'].get('targetLanguage'), 'python')
        self.assertTrue(vals[0]['data'].get('checkerVersion'))
        self.assertEqual(vals[0]['data'].get('submissionRole'), 'original')
        self.assertEqual(vals[1]['data'].get('submissionRole'), 'replacement')
        cr = next(e for e in evs if e['kind'] == 'check.result')
        self.assertEqual(cr['data'].get('submissionRole'), 'previously-executed')
        corr_del = next(c for c in evs if c['kind'] == 'correction' and c['data'].get('phase') == 'delivered')
        self.assertIn('budgetBefore', corr_del['data'])
        self.assertIn('budgetAfter', corr_del['data'])
        self.assertIs(corr_del['data'].get('feedbackDelivered'), True)
        corr_out = next(c for c in evs if c['kind'] == 'correction' and c['data'].get('phase') == 'outcome')
        self.assertIs(corr_out['data'].get('responseReceived'), True)
        self.assertEqual(corr_out['data'].get('replacementValidation'), 'valid')

        evs2 = diag_summary.read_attempt_events(str(self.diag_root), self.run_id, self.aid + '-stop', {'limit': 1000})['events']
        stop = next(c for c in evs2 if c['kind'] == 'correction' and c['data'].get('phase') == 'stopped')
        self.assertEqual(stop['data'].get('submissionRole'), 'finally-rejected')
        self.assertEqual(stop['data'].get('stopClassification'), 'exhausted')
        self.assertIs(stop['data'].get('feedbackDelivered'), False)

    def test_stop_classification_variants_and_summary(self):
        for sc in ('exhausted', 'disabled', 'deadline-limited', 'unknown'):
            aid = self.aid + '-sc-' + sc
            bd = diag_emit.BrokerDiag({
                'diagnosticsDir': str(self.diag_root), 'runId': self.run_id,
                'operationId': 'op-final', 'attemptId': aid,
                'adapter': 'claude-code', 'model': 'test-model',
                'policy': self.policy,
            }, policy=self.policy)
            bd.validation('program', 'def broken(:\n', 'SyntaxError: invalid syntax (line 1, col 12)',
                          will_correct=False, budget_before=1, budget_after=0, stop_class=sc)
            evs = diag_summary.read_attempt_events(str(self.diag_root), self.run_id, aid, {'limit': 1000})['events']
            stop = next(c for c in evs if c['kind'] == 'correction' and c['data'].get('phase') == 'stopped')
            self.assertEqual(stop['data'].get('stopClassification'), sc)
            self.assertEqual(stop['data'].get('budgetBefore'), 1)
            self.assertEqual(stop['data'].get('budgetAfter'), 0)
            s = diag_summary.build_attempt_summary(str(self.diag_root), self.run_id, aid)
            self.assertEqual(s['attempt'].get('correctionStopClassification'), sc)

        aid_v = self.aid + '-verif-deadline'
        bdv = diag_emit.BrokerDiag({
            'diagnosticsDir': str(self.diag_root), 'runId': self.run_id,
            'operationId': 'op-final', 'attemptId': aid_v, 'policy': self.policy,
        }, policy=self.policy)
        bdv.verification('program', 'x = 1\n', False, 'assert failed', will_correct=False,
                         budget_before=2, budget_after=1, stop_class='deadline-limited')
        evsv = diag_summary.read_attempt_events(str(self.diag_root), self.run_id, aid_v, {'limit': 1000})['events']
        stopv = next(c for c in evsv if c['kind'] == 'correction' and c['data'].get('phase') == 'stopped')
        self.assertEqual(stopv['data'].get('stopClassification'), 'deadline-limited')
        self.assertEqual(stopv['data'].get('budgetBefore'), 2)
        self.assertEqual(stopv['data'].get('budgetAfter'), 1)

        aid_raw = self.aid + '-raw-stop'
        w = self._writer(aid_raw)
        w.emit('correction', stage='validation', actor='broker', data={'reason': 'syntax', 'phase': 'stopped'})
        s_raw = diag_summary.build_attempt_summary(str(self.diag_root), self.run_id, aid_raw)
        self.assertEqual(s_raw['attempt'].get('correctionStopClassification'), 'unknown')
        aid_nostopcls = self.aid + '-no-stopcls-key'
        bdn = diag_emit.BrokerDiag({'diagnosticsDir': str(self.diag_root), 'runId': self.run_id, 'operationId': 'op-final', 'attemptId': aid_nostopcls, 'policy': self.policy}, policy=self.policy)
        bdn.validation('program', 'def broken(:\n', 'SyntaxError: invalid syntax (line 1, col 12)', will_correct=False, budget_before=1, budget_after=0, stop_class=None)
        evsn = diag_summary.read_attempt_events(str(self.diag_root), self.run_id, aid_nostopcls, {'limit': 1000})['events']
        stopn = next(c for c in evsn if c['kind'] == 'correction' and c['data'].get('phase') == 'stopped')
        self.assertEqual(stopn['data'].get('stopClassification'), 'unknown')

        vb_src = Path(SCRIPT_DIR, 'vm_broker.py').read_text()
        self.assertGreaterEqual(vb_src.count('stop_class='), 3)
        self.assertGreaterEqual(vb_src.count('budget_before='), 3)

    def test_human_transcript_action_and_cli(self):
        w = self._writer()
        w.emit('assignment', actor='broker', summary='Assigned task.', data={})
        w.emit('tool.action', stage='check', actor='broker', summary='Ran python -m py_compile a.py.', data={'tool': 'run'})
        w.emit('lifecycle.terminal', actor='broker', summary='done', terminal_state='completed')
        denied = diag_cli.handle_bridge({'bridgeAction': 'transcript', 'action': 'transcript', 'graphHome': str(self.root), 'runId': self.run_id, 'attemptId': self.aid})
        self.assertEqual(denied.get('status'), 'denied')
        ok = diag_cli.handle_bridge({'bridgeAction': 'transcript', 'action': 'transcript', 'graphHome': str(self.root), 'runId': self.run_id, 'attemptId': self.aid, 'operatorCli': True})
        self.assertEqual(ok.get('status'), 'ok', f'transcript failed: {ok}')
        self.assertTrue(ok.get('lines'), f'transcript lines missing: {ok}')
        self.assertTrue(any('py_compile' in l for l in ok['lines']))

        script = Path(SCRIPT_DIR) / 'wave-diagnostics.ts'
        env = dict(os.environ)
        env['DELEGATE_GRAPH_DB'] = str(self.root / 'nonexistent-graph.db')
        proc = subprocess.run(
            ['node', '--experimental-strip-types', str(script), 'transcript', self.run_id, '--attempt', self.aid, '--json'],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(proc.returncode, 0, f'cli stderr: {proc.stderr[-400:]}')
        parsed = json.loads(proc.stdout)
        self.assertEqual(parsed.get('status'), 'ok')


if __name__ == '__main__':
    unittest.main()
