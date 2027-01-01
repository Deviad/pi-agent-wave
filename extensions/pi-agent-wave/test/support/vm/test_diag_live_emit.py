"""Live-emission contract: BrokerDiag + supervisor_event -> journal -> summary -> replay."""
import hashlib
import json
import os
import sqlite3
import stat
import tempfile
import unittest
from pathlib import Path

import sys
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / 'scripts'))
sys.path.insert(0, str(HERE))

import diag_emit
import diag_journal
import diag_summary
import diag_replay

POLICY = dict(privateTraces=True, summary=True, summaryRetentionDays=30, traceRetentionDays=7,
              maxTotalBytes=10485760, maxAttemptSummaryBytes=131072)


def _attempt_events(diag_root, attempt_id):
    for ep in Path(diag_root).glob('runs/*/attempts/*/events.jsonl'):
        lines = [l for l in ep.read_text().splitlines() if l.strip()]
        if lines and json.loads(lines[0]).get('attemptId') == attempt_id:
            return [json.loads(l) for l in lines]
    return []

class LiveEmitTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db = self.root / 'graph' / 'delegate-graph.db'
        self.db.parent.mkdir(parents=True)
        con = sqlite3.connect(self.db)
        con.execute('CREATE TABLE runs (id TEXT PRIMARY KEY)')
        con.execute('CREATE TABLE graphs (run_id TEXT PRIMARY KEY, definition_json TEXT NOT NULL, sha256 TEXT NOT NULL)')
        for rid, definition in [('run-live1', {'diagnostics': POLICY}), ('run-legacy', {}), ('run-off', {'diagnostics': None})]:
            con.execute('INSERT INTO runs (id) VALUES (?)', (rid,))
            raw = json.dumps(definition, separators=(',', ':'))
            con.execute('INSERT INTO graphs (run_id, definition_json, sha256) VALUES (?, ?, ?)',
                        (rid, raw, hashlib.sha256(raw.encode('utf-8')).hexdigest()))
        con.commit()
        con.close()
        self.old_env = os.environ.get('DELEGATE_GRAPH_DB')
        os.environ['DELEGATE_GRAPH_DB'] = str(self.db)
        self.diag_root = self.root / 'graph' / 'diagnostics'

    def tearDown(self):
        if self.old_env is None:
            os.environ.pop('DELEGATE_GRAPH_DB', None)
        else:
            os.environ['DELEGATE_GRAPH_DB'] = self.old_env
        self.tmp.cleanup()

    def _attach(self, run_id='run-live1', attempt_id='att-1', node='implement'):
        resource = {'run_id': run_id, 'operation_id': 'op-1', 'acpx_attempt_key': attempt_id,
                    'vm_request': str(self.root / 'vm.json')}
        cfg = diag_emit.prepare_spec_diag(resource, {'node': node})
        if cfg is None:
            return None, resource
        spec = {'diag': cfg, 'model': 'alibaba/deepseek-v4.1-flash-1214', 'graphNode': node, 'owned': ['pkg']}
        return diag_emit.BrokerDiag.from_spec(spec), resource

    def test_prepare_spec_diag_policy_and_opt_out(self):
        b, _ = self._attach('run-live1')
        self.assertIsNotNone(b)
        self.assertFalse(b.policy['privateTraces'] if False else not b.policy['privateTraces'])
        b_rev, _ = self._attach('run-live1', attempt_id='att-rev', node='review')
        self.assertFalse(b_rev.policy['privateTraces'])
        b_leg, _ = self._attach('run-legacy')
        self.assertIsNone(b_leg)
        b_off, _ = self._attach('run-off')
        self.assertIsNone(b_off)

    def test_live_syntax_correction_root_confusion_and_replay(self):
        b, resource = self._attach('run-live1', 'att-1')
        spec = {'diag': b.cfg, 'model': 'alibaba/deepseek-v4.1-flash-1214', 'graphNode': 'implement', 'owned': ['pkg']}
        b.start(spec)
        diag_emit.supervisor_event(resource, 'attempt.launch', 'Headless VM worker launched.', {'pid': 1234})
        b.read_batch([{'read': 'pkg/missing.py', 'offset': 0}], 'missing', 'snapshot.unknown-key')
        bad = 'def broken(:\n    pass\n'
        good = 'def broken():\n    return 1\n'
        b.validation('program', bad, 'Python syntax error at line 1, column 11', will_correct=True)
        b.check_result(bad, 1, {'output': 'SyntaxError'})
        b.validation('program', good, None)
        b.check_result(good, 0, {'output': 'ok'})
        diag_emit.supervisor_event(resource, 'lifecycle.terminal', 'Attempt settled with candidate.',
                                   {'state': 'returned'}, terminal_state='returned')

        summary = diag_summary.build_attempt_summary(self.diag_root, 'run-live1', 'att-1')
        self.assertEqual(summary['status'], 'recorded')
        kinds = [o['kind'] for o in summary['incidentOverview']]
        self.assertIn('root-confusion', kinds)
        self.assertIn('syntax-corrected', kinds, summary['narrative'])
        self.assertIn('check-failed', kinds)
        self.assertEqual(summary['attempt']['finalState'], 'returned')
        self.assertTrue(summary['attempt']['complete'])
        self.assertTrue(summary['attempt']['complete'])
        self.assertNotIn('def broken(', summary['narrative'])
        self.assertNotIn('def broken(', json.dumps(summary))

        replay = diag_replay.run_offline_replay(self.diag_root, 'run-live1', attempt_id='att-1', db_path=str(self.db))
        versions = replay['attempts'][0]['versions']
        self.assertEqual(len(versions), 2)
        for v in versions:
            self.assertEqual(v['status'], 'replayed')
            self.assertTrue(v['matchesRecordedValidator'], v)
        self.assertTrue(replay['invariants']['graphDbSha256Unchanged'])
        self.assertTrue(replay['invariants']['journalFilesUnchanged'])
        self.assertFalse(replay['invariants']['networkAttempted'])
        self.assertFalse(replay['invariants']['codeExecuted'])
        # trace files are mode 0600
        for tp in (Path(self.diag_root) / 'runs' / diag_journal.run_hash('run-live1') / 'attempts' /
                   diag_journal.attempt_hash('att-1') / 'trace').glob('*.json'):
            self.assertEqual(stat.S_IMODE(tp.stat().st_mode), 0o600)

    def test_redacted_source_never_replayed_verbatim(self):
        b, resource = self._attach('run-live1', 'att-sec')
        spec = {'diag': b.cfg, 'model': 'm', 'graphNode': 'implement'}
        b.start(spec)
        secret_prog = 'TOKEN = "sk-live-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"\nvalue = 1\n'
        b.validation('program', secret_prog, None)
        diag_emit.supervisor_event(resource, 'lifecycle.terminal', 'done', terminal_state='returned')
        replay = diag_replay.run_offline_replay(self.diag_root, 'run-live1', attempt_id='att-sec')
        versions = replay['attempts'][0]['versions']
        self.assertEqual(len(versions), 1)
        self.assertEqual(versions[0]['status'], 'metadata-only')
        self.assertEqual(versions[0]['reason'], 'redacted-source')
        raw_events = (self.diag_root / 'runs' / diag_journal.run_hash('run-live1') / 'attempts' /
                      diag_journal.attempt_hash('att-sec') / 'events.jsonl').read_text()
        self.assertNotIn('ABCDEFGHIJKLMNOPQRSTUVWXYZ', raw_events)

    def test_review_private_traces_omit_trace_ref(self):
        b, resource = self._attach('run-live1', 'att-review', node='review')
        spec = {'diag': b.cfg, 'model': 'm', 'graphNode': 'review'}
        b.start(spec)
        b.validation('program', 'print(1)\n', None)
        diag_emit.supervisor_event(resource, 'lifecycle.terminal', 'done', terminal_state='returned')
        replay = diag_replay.run_offline_replay(self.diag_root, 'run-live1', attempt_id='att-review')
        versions = replay['attempts'][0]['versions']
        self.assertEqual(len(versions), 1)
        self.assertEqual(versions[0]['status'], 'metadata-only')

    def test_unmarked_attempt_supervisor_event_noop(self):
        res = diag_emit.supervisor_event({'run_id': 'run-legacy', 'acpx_attempt_key': 'a1'},
                                         'attempt.launch', 'launched')
        self.assertIsNone(res)

    def test_assignment_emitted_once_across_broker_restarts(self):
        b1, _ = self._attach('run-live1', attempt_id='att-dup')
        cfg = b1.cfg
        b2 = diag_emit.BrokerDiag(dict(cfg))
        b3 = diag_emit.BrokerDiag(dict(cfg))
        spec = {'model': 'm', 'graphNode': 'implement', 'owned': ['pkg']}
        b1.start(spec)
        b2.start(spec)
        b3.start(spec)
        st, meta = diag_journal.read_meta(str(self.diag_root), 'run-live1', 'att-dup')
        evs = diag_journal.read_attempt_events(str(self.diag_root), 'run-live1', 'att-dup')['events']
        assigns = [e for e in evs if e['kind'] == 'assignment']
        self.assertEqual(len(assigns), 1, f'expected 1 assignment event, got {len(assigns)}')

    def test_verification_rejections_recorded_and_correlated(self):
        b, _ = self._attach('run-live1', attempt_id='att-ver')
        code = 'from pathlib import Path\nimport json\n'
        b.validation('program', code, None)
        b.verification('program', code, False, 'AssertionError: host expected 127.0.0.1 got localhost\nline 2', will_correct=True)
        code2 = code + 'x = 1\n'
        b.validation('program', code2, None)
        b.verification('program', code2, True, '', will_correct=False)
        s = diag_summary.build_attempt_summary(str(self.diag_root), 'run-live1', 'att-ver')
        kinds = [o['kind'] for o in s.get('incidentOverview', [])]
        self.assertIn('verification-corrected', kinds, f'missing verification-corrected in {kinds}')

        b2, _ = self._attach('run-live1', attempt_id='att-ver2')
        b2.validation('program', code, None)
        b2.verification('program', code, False, 'AssertionError: failed check\n', will_correct=False)
        s2 = diag_summary.build_attempt_summary(str(self.diag_root), 'run-live1', 'att-ver2')
        kinds2 = [o['kind'] for o in s2.get('incidentOverview', [])]
        self.assertIn('verification-exhausted', kinds2, f'missing verification-exhausted in {kinds2}')

    def test_last_relevant_keeps_root_failure_not_generic_close(self):
        b, resource = self._attach('run-live1', attempt_id='att-rel')
        b.terminal_error('submission.verification-exhausted', 'VM execution failed')
        diag_emit.supervisor_event(resource, 'lifecycle.terminal', 'Attempt aborted before settlement completed.', terminal_state='cancelled')
        s = diag_summary.build_attempt_summary(str(self.diag_root), 'run-live1', 'att-rel')
        lr = s['attempt']['lastRelevantSummary'] or ''
        self.assertIn('submission.verification-exhausted', lr, f'lastRelevantSummary was overwritten: {lr!r}')
        evs = diag_journal.read_attempt_events(str(self.diag_root), 'run-live1', 'att-rel')['events']
        err = next(e for e in evs if e['kind'] == 'lifecycle.error')
        self.assertEqual(err['data'].get('errorCode'), 'submission.verification-exhausted', f'terminal errorCode dropped: {err}')

    def test_read_batch_summary_names_redacted_path(self):
        b, _ = self._attach('run-live1', attempt_id='att-path')
        b.read_batch([{'read': 'conf/settings.yaml'}], 'missing', 'snapshot.unknown-key')
        s = diag_summary.build_attempt_summary(str(self.diag_root), 'run-live1', 'att-path')
        evs = diag_journal.read_attempt_events(str(self.diag_root), 'run-live1', 'att-path')['events']
        act = next(e for e in evs if e['kind'] == 'tool.action')
        self.assertIn('conf/settings.yaml', act['summary'])
        self.assertEqual(act['data']['requestedPath'].get('path'), 'conf/settings.yaml')

    def test_repeated_syntax_failure_never_claims_replacement_passed(self):
        b, _ = self._attach('run-live1', 'att-dup', node='implement')
        err = 'Python syntax error at line 1, column 14'
        bad = 'def probe_fn(:\n    return 1\n'
        b.validation('check', bad, err, will_correct=True)
        b.validation('check', bad, err, will_correct=False)
        ev = _attempt_events(self.diag_root, 'att-dup')
        vals = [e for e in ev if e.get('kind') == 'validator']
        self.assertEqual(len(vals), 2)
        self.assertEqual(vals[1].get('links', {}).get('replacesEventId'), vals[0]['id'])
        summary = diag_summary.build_attempt_summary(self.diag_root, 'run-live1', 'att-dup')
        kinds = [c['kind'] for c in summary['incidentOverview']]
        self.assertNotIn('syntax-corrected', kinds)
        self.assertIn('syntax-unresolved', kinds)
        self.assertNotIn('correction delivered and replacement passed validation', summary['narrative'])
        # intermediate delivered-only (before second submission) must also not claim passed validation
        b2, _ = self._attach('run-live1', 'att-pending', node='implement')
        b2.validation('program', bad, err, will_correct=True)
        s2 = diag_summary.build_attempt_summary(self.diag_root, 'run-live1', 'att-pending')
        k2 = [c['kind'] for c in s2['incidentOverview']]
        self.assertNotIn('syntax-corrected', k2)
        self.assertNotIn('passed validation', s2['narrative'])
        # later valid replacement produces syntax-corrected citing a category=ok validator
        b3, _ = self._attach('run-live1', 'att-ok', node='implement')
        b3.validation('program', bad, err, will_correct=True)
        b3.validation('program', 'def probe_fn():\n    return 1\n', None, will_correct=False)
        s3 = diag_summary.build_attempt_summary(self.diag_root, 'run-live1', 'att-ok')
        self.assertIn('syntax-corrected', [c['kind'] for c in s3['incidentOverview']])
        ev3 = _attempt_events(self.diag_root, 'att-ok')
        item = next(c for c in s3['incidentOverview'] if c['kind'] == 'syntax-corrected')
        self.assertTrue(any(e['id'] in item['evidenceEventIds'] and e.get('kind') == 'validator' and (e.get('data') or {}).get('category') == 'ok' for e in ev3))

    def test_stats_bridge_scopes_bytes_by_run_id(self):
        import diag_cli
        # run-live1 gets a trace, run-live1-b gets summary-only journal with different bytes
        b1, _ = self._attach('run-live1', attempt_id='att-st1')
        b1.boundary('program', 'print("hello run1 trace")\n')
        cfg = {'diagnosticsDir': str(self.diag_root), 'runId': 'run-live1-b', 'operationId': 'op2', 'attemptId': 'att-st2', 'origin': 'broker'}
        w = diag_journal.JournalWriter(cfg, policy=diag_journal.validate_policy(dict(POLICY, privateTraces=False)))
        w.emit('assignment', stage='assignment', actor='broker', summary='assignment one line ' * 5)
        w.emit('tool.action', stage='read', actor='broker', summary='a much longer summary line here to add bytes to second run ' * 12)
        r1 = diag_cli.handle_bridge({'bridgeAction': 'stats', 'runId': 'run-live1', 'graphHome': str(self.diag_root.parent), 'operatorCli': True})
        r2 = diag_cli.handle_bridge({'bridgeAction': 'stats', 'runId': 'run-live1-b', 'graphHome': str(self.diag_root.parent), 'operatorCli': True})
        store_all = diag_cli.handle_bridge({'bridgeAction': 'stats', 'graphHome': str(self.diag_root.parent), 'operatorCli': True})
        self.assertEqual(r1.get('scope'), 'run', f"expected scope run, got {r1.get('scope')}")
        self.assertGreater(r1['traceBytes'], 0)
        self.assertEqual(r2['traceBytes'], 0, f"expected run-live1-b traceBytes 0, got {r2['traceBytes']}")
        self.assertGreater(store_all['traceBytes'], r1['traceBytes'] - 1)
        self.assertEqual(store_all.get('scope'), 'store')


if __name__ == '__main__':
    unittest.main()
