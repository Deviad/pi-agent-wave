"""Acceptance gaps for US-002/US-003/US-004/US-004a report fields and human trace view."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import shutil
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import diag_journal
import diag_summary
import diag_cli
import diag_replay

REPO = Path(__file__).resolve().parents[5]


class ReportTraceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='wave-diag-rep-trace-')
        self.graph_home = Path(self.tmp) / 'gh'
        self.graph_home.mkdir(parents=True, exist_ok=True)
        self.diag_root = self.graph_home / 'diagnostics'

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _writer(self, attempt_id='att-r1'):
        cfg = {
            'runId': 'run_rt1', 'operationId': 'op-rt', 'attemptId': attempt_id,
            'diagnosticsDir': str(self.diag_root), 'graphHome': str(self.graph_home),
            'waveRevision': 'abc1234',
        }
        return diag_journal.JournalWriter(cfg, diag_journal.default_policy(private_traces=True))

    def _bridge(self, action, **kw):
        req = {'bridgeAction': action, 'runId': 'run_rt1', 'graphHome': str(self.graph_home),
               'dbPath': str(self.graph_home / 'delegate-graph.db'), 'operatorCli': True}
        req.update(kw)
        return diag_cli.handle_bridge(req)

    def test_report_has_divergence_and_replay_results_and_silence_details(self):
        w = self._writer('att-div')
        text1 = 'value = 1\n'
        text2 = 'value = (\n'
        s1 = hashlib.sha256(text1.encode()).hexdigest()
        s2 = hashlib.sha256(text2.encode()).hexdigest()
        ref1 = w.put_trace('sub-1', 'program', text1, s1)
        ref2 = w.put_trace('sub-2', 'program', text2, s2)
        w.emit('boundary', stage='provider', actor='broker', summary='orig', data={'logicalSubmissionId': 'sub-1', 'traceRef': ref1, 'programSha256': s1, 'bytes': len(text1)})
        w.emit('boundary', stage='adapter', actor='adapter', summary='transformed changed bytes', data={'logicalSubmissionId': 'sub-1', 'traceRef': ref1, 'programSha256': s2, 'bytes': len(text2)})
        w.emit('provider.request', stage='provider', summary='call sent', data={'callId': 'c1'})
        last_before = w.emit('assignment', stage='assignment', summary='task assigned', data={'model': 'm'})
        w.emit('lifecycle.terminal', stage='lifecycle', summary='killed', data={'state': 'interrupted'}, terminal_state='interrupted')
        rep = diag_summary.build_incident_report(str(self.diag_root), 'run_rt1')
        self.assertIn('firstVerifiedDivergence', rep)
        div = rep['firstVerifiedDivergence']
        self.assertIsNotNone(div, 'hash difference across boundaries for same submission is a first verified divergence')
        self.assertEqual(div['expectedSha256'], s1)
        self.assertEqual(div['observedSha256'], s2)
        self.assertIn('replayResults', rep)
        self.assertIsInstance(rep['replayResults'], list)

        s = diag_summary.build_attempt_summary(str(self.diag_root), 'run_rt1', 'att-div')
        sil = s['providerSilence']
        self.assertIsNotNone(sil)
        self.assertIn('streamState', sil)
        self.assertIn('lastConfirmedActivity', sil)
        self.assertIn('missingEvidence', sil)
        self.assertIsInstance(sil['missingEvidence'], list)
        self.assertTrue(sil['missingEvidence'])
        self.assertEqual(sil['streamState'], 'terminated-without-response')

    def test_trace_bridge_human_only_and_cli(self):
        w = self._writer('att-tr')
        text = 'answer = 42\n'
        sha = hashlib.sha256(text.encode()).hexdigest()
        ref = w.put_trace('sub-t1', 'program', text, sha)
        w.emit('boundary', stage='provider', summary='submitted', data={'logicalSubmissionId': 'sub-t1', 'traceRef': ref, 'programSha256': sha})
        human = self._bridge('trace', attemptId='att-tr', submissionId='sub-t1')
        self.assertEqual(human['status'], 'ok', human)
        self.assertEqual(human['text'], text)
        self.assertTrue(human['sha256Verified'])

        agent = self._bridge('trace', attemptId='att-tr', submissionId='sub-t1', operatorCli=False)
        self.assertEqual(agent['status'], 'denied')
        self.assertNotIn('answer = 42', json.dumps(agent))

        # CLI human trace command
        import os
        env = dict(os.environ)
        env['DELEGATE_GRAPH_DB'] = str(self.graph_home / 'delegate-graph.db')
        env['PYTHONDONTWRITEBYTECODE'] = '1'
        r = subprocess.run(['node', '--experimental-strip-types', str(REPO / 'extensions/pi-agent-wave/scripts/wave-diagnostics.ts'),
                            'trace', 'run_rt1', '--attempt', 'att-tr', '--submission', 'sub-t1', '--json'],
                           capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        out = json.loads(r.stdout)
        self.assertEqual(out['text'], text)


if __name__ == '__main__':
    unittest.main()
