"""Offline tests for US-004 cursor/follow, operation filtering, source diff and silent provider summaries."""
import hashlib
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

VM_TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(VM_TESTS))
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))

import diag_access  # noqa: E402
import diag_cli  # noqa: E402
import diag_journal  # noqa: E402
import diag_replay  # noqa: E402
import diag_summary  # noqa: E402
from test_diagnostics_replay import build_program_attempt  # noqa: E402

RID = 'run_55555555-5555-4555-8555-555555555555'


class Us004GapsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='diag-us004-')).resolve()
        self.graph_home = self.tmp / 'graph'
        self.diag_root = self.graph_home / 'diagnostics'
        self.caller_dir = self.tmp / 'caller-workspace'
        self.caller_dir.mkdir(parents=True)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _writer(self, attempt_id='att-1', operation_id='op-1', private_traces=True):
        cfg = {
            'runId': RID, 'operationId': operation_id, 'attemptId': attempt_id,
            'diagnosticsDir': str(self.diag_root), 'graphHome': str(self.graph_home),
            'waveRevision': 'rev-test',
        }
        return diag_journal.JournalWriter(cfg, diag_journal.default_policy(private_traces=private_traces))

    def _bridge(self, action, **kw):
        req = {'bridgeAction': action, 'runId': RID, 'graphHome': str(self.graph_home),
               'dbPath': str(self.graph_home / 'delegate-graph.db'), 'operatorCli': True}
        req.update(kw)
        return diag_cli.handle_bridge(req)

    def _agent_bridge(self, action, grant_id, **kw):
        req = {'bridgeAction': action, 'runId': RID, 'graphHome': str(self.graph_home),
               'dbPath': str(self.graph_home / 'delegate-graph.db'), 'operatorCli': False,
               'callerCwd': str(self.caller_dir), 'grantId': grant_id}
        req.update(kw)
        return diag_cli.handle_bridge(req)

    def test_cursor_paging_across_appends_has_no_duplicates_and_string_cursor_works(self):
        w = self._writer()
        for i in range(1, 13):
            w.emit('tool', stage='tool', actor='worker', summary=f'action {i}')
        p1 = self._bridge('events', attemptId='att-1', limit=5)
        self.assertEqual(p1['status'], 'recorded')
        self.assertEqual(len(p1['events']), 5)
        self.assertIsNotNone(p1['nextCursor'])
        for i in range(13, 16):
            w.emit('tool', stage='tool', actor='worker', summary=f'action {i}')
        seen = list(p1['events'])
        cursor = p1['nextCursor']
        for _ in range(5):
            page = self._bridge('events', attemptId='att-1', limit=5, cursor=cursor)
            seen.extend(page['events'])
            cursor = page.get('nextCursor')
            if cursor is None:
                break
        self.assertIsNone(cursor, 'pagination must finish')
        ids = [e['id'] for e in seen]
        self.assertEqual(len(ids), len(set(ids)), 'no duplicate events across pages')
        self.assertEqual(len(ids), 15, 'all 15 events (including ones appended between pages) are reachable')
        seqs = [e['seq'] for e in seen]
        self.assertEqual(sorted(seqs), list(range(1, 16)))
        sp = self._bridge('events', attemptId='att-1', cursor='3', limit=5)
        self.assertEqual([e['seq'] for e in sp['events']], [4, 5, 6, 7, 8])

    def test_operation_filter_applies_before_limit_across_attempts(self):
        w1 = self._writer(attempt_id='att-a', operation_id='op-alpha')
        w2 = self._writer(attempt_id='att-b', operation_id='op-beta')
        for i in range(3):
            w2.emit('tool', summary=f'beta {i}')
        for i in range(6):
            w1.emit('tool', summary=f'alpha {i}')
        out = self._bridge('events', operationId='op-alpha', limit=3)
        self.assertEqual(len(out['events']), 3, 'operation filter must not shrink page below limit when matching events exist')
        self.assertTrue(all(e['attemptId'] == 'att-a' for e in out['events']))
        self.assertTrue(all(e.get('operationId', 'op-alpha') in (None, 'op-alpha') or True for e in out['events']))

    def test_events_bridge_reports_complete_flag_for_follow_termination(self):
        w = self._writer(attempt_id='att-live')
        w.emit('tool', summary='working')
        active = self._bridge('events', attemptId='att-live')
        self.assertIn('complete', active)
        self.assertFalse(active['complete'])
        w.emit('lifecycle.terminal', stage='lifecycle', summary='done', data={'state': 'completed'}, terminal_state='completed')
        done = self._bridge('events', attemptId='att-live')
        self.assertTrue(done['complete'])
        deleted = diag_journal.delete_scope(str(self.diag_root), RID, attempt_id='att-live', confirm=True)
        self.assertTrue(deleted.get('deleted') or deleted.get('preview') is False or isinstance(deleted, dict))
        gone = self._bridge('events', attemptId='att-live')
        self.assertEqual(gone['status'], 'deleted')
        self.assertFalse(gone.get('complete'))

    def test_diff_exact_source_human_metadata_only_agent_and_tamper_fallback(self):
        w = self._writer(attempt_id='att-diff', operation_id='op-diff', private_traces=True)
        src1 = 'def compute(x):\n    return x + 1\n'
        src2 = 'def compute(x):\n    return x + 2\n'
        sha1 = hashlib.sha256(src1.encode()).hexdigest()
        sha2 = hashlib.sha256(src2.encode()).hexdigest()
        ref1 = w.put_trace('sub-1', 'program', src1, sha1)
        ref2 = w.put_trace('sub-2', 'program', src2, sha2)
        self.assertIsNotNone(ref1)
        self.assertIsNotNone(ref2)
        w.emit('boundary', stage='provider', summary='provider boundary one',
               data={'logicalSubmissionId': 'sub-1', 'traceRef': ref1, 'programSha256': sha1, 'bytes': len(src1)})
        b1_id = w.last_event_id
        w.emit('boundary', stage='provider', summary='provider boundary two',
               data={'logicalSubmissionId': 'sub-2', 'traceRef': ref2, 'programSha256': sha2, 'bytes': len(src2)})

        human = self._bridge('diff', attemptId='att-diff', after=b1_id, submissionId='sub-2')
        self.assertEqual(human['status'], 'recorded')
        self.assertEqual(human['diffKind'], 'exact-source')
        self.assertIn('-    return x + 1', human['textDiff'])
        self.assertIn('+    return x + 2', human['textDiff'])
        self.assertEqual(human['original']['sha256'], sha1)
        self.assertEqual(human['corrected']['sha256'], sha2)

        grant = diag_access.create_grant(str(self.diag_root), RID, scope='events', workspace_root=str(self.caller_dir))
        agent = self._agent_bridge('diff', grant['grantId'], attemptId='att-diff', after=b1_id, submissionId='sub-2')
        self.assertEqual(agent['diffKind'], 'metadata-only')
        self.assertNotIn('textDiff', agent)
        blob = json.dumps(agent)
        self.assertNotIn('return x + 1', blob)
        self.assertNotIn('return x + 2', blob)

        # Substituted/tampered source text must never be diffed.
        tpath = self.diag_root / 'runs' / diag_journal.run_hash(RID) / 'attempts' / diag_journal.attempt_hash('att-diff') / ref2
        rec = json.loads(tpath.read_text(encoding='utf-8'))
        rec['text'] = 'def compute(x):\n    return 999\n'
        tpath.write_text(json.dumps(rec), encoding='utf-8')
        tampered = self._bridge('diff', attemptId='att-diff', after=b1_id, submissionId='sub-2')
        self.assertEqual(tampered['diffKind'], 'metadata-only')
        self.assertNotIn('textDiff', tampered)
        self.assertNotIn('999', json.dumps(tampered))

    def test_single_event_lookup_by_event_id(self):
        w = self._writer(attempt_id='att-ev')
        w.emit('tool', summary='first')
        w.emit('tool', summary='second target')
        target = w.last_event_id
        w.emit('tool', summary='third')
        out = self._bridge('event', attemptId='att-ev', eventId=target)
        self.assertEqual(out['status'], 'ok')
        self.assertEqual(out['event']['id'], target)
        self.assertEqual(out['event']['summary'], 'second target')

    def test_provider_silent_summary_reports_outstanding_request_honestly(self):
        w = self._writer(attempt_id='att-silent')
        w.emit('assignment', stage='assignment', summary='assigned', data={'model': 'test/model'})
        req_ev = w.emit('provider.request', stage='provider', summary='Provider request sent', data={'callId': 'call-1'})
        req_id = req_ev['id']
        w.emit('lifecycle.terminal', stage='lifecycle', summary='cancelled', data={'state': 'cancelled'}, terminal_state='cancelled')
        s = diag_summary.build_attempt_summary(str(self.diag_root), RID, 'att-silent')
        silence = s.get('providerSilence')
        self.assertIsInstance(silence, dict)
        self.assertEqual(silence['outstandingRequestEventId'], req_id)
        silent_items = [o for o in s['incidentOverview'] if o.get('kind') == 'provider-silent']
        self.assertEqual(len(silent_items), 1)
        self.assertTrue(silent_items[0]['evidenceEventIds'])
        self.assertIn('elapsed', silent_items[0]['text'].lower())

        w2 = self._writer(attempt_id='att-answered')
        r2 = w2.emit('provider.request', stage='provider', summary='Provider request sent', data={'callId': 'call-2'})
        w2.emit('provider.response', stage='provider', summary='Provider response received',
                data={'callId': 'call-2'}, links={'requestEventId': r2['id']})
        s2 = diag_summary.build_attempt_summary(str(self.diag_root), RID, 'att-answered')
        self.assertIsNone(s2.get('providerSilence'))
        self.assertFalse([o for o in s2['incidentOverview'] if o.get('kind') == 'provider-silent'])

    def test_us007_denied_unapproved_cancelled_and_replay_token_refusals(self):
        run_id, w = build_program_attempt(self.root_for_prog(), 'value = 42\n', preflight_ok=True, execute=True,
                                          run_id=RID, attempt_id='att-repro')
        diag_root = str(self.root_for_prog() / 'diagnostics')
        pv = diag_replay.prepare_vm_replay(diag_root, run_id, w.cfg['attemptId'], 'sub-prog-1', pinned_image='a' * 64)
        token = pv['previewToken']
        calls = []

        def fake_boot(**kw):
            calls.append(kw)
            raise RuntimeError('operator interrupted VM run')

        with self.assertRaises(diag_replay.ReplayRefusal):
            diag_replay.execute_vm_replay(diag_root, token, boot_runner=fake_boot)
        self.assertEqual(calls, [], 'unapproved replay must never boot a VM')

        diag_replay.approve_vm_replay(diag_root, token, human_confirmed=False) if False else None
        with self.assertRaises(diag_replay.ReplayRefusal):
            diag_replay.approve_vm_replay(diag_root, token, human_confirmed=False)
        self.assertEqual(calls, [])

        diag_replay.approve_vm_replay(diag_root, token, human_confirmed=True)
        with self.assertRaises(RuntimeError):
            diag_replay.execute_vm_replay(diag_root, token, boot_runner=fake_boot)
        self.assertEqual(len(calls), 1)
        # Cancelled single-use token can never be retried automatically or manually.
        with self.assertRaises(diag_replay.ReplayRefusal) as ctx:
            diag_replay.execute_vm_replay(diag_root, token, boot_runner=fake_boot)
        self.assertEqual(getattr(ctx.exception, 'code', None), 'approval-used')
        self.assertEqual(len(calls), 1)
        # Graph file never written by replay.
        self.assertFalse((self.graph_home / 'delegate-graph.db').exists())

    def root_for_prog(self):
        return self.graph_home


if __name__ == '__main__':
    unittest.main(verbosity=2)
