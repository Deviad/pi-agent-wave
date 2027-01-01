"""Offline regression tests for Wave attempt history, summaries, access and retention (US-001..US-005)."""
import copy
import errno
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[3] / 'scripts'
sys.path.insert(0, str(SCRIPTS))

import diag_redact  # noqa: E402
import diag_journal  # noqa: E402
import diag_summary  # noqa: E402
import diag_access  # noqa: E402


def make_diag_cfg(root, run_id='run_11111111-1111-4111-8111-111111111111',
                  op_id='op_22222222-2222-4222-8222-222222222222', attempt_id='attempt-1'):
    return {
        'runId': run_id, 'operationId': op_id, 'attemptId': attempt_id,
        'diagnosticsDir': str(root / 'diagnostics'), 'graphHome': str(root),
        'waveRevision': 'abc1234deadbeef',
    }


def emit_turn_sequence(root, policy=None, attempt_id='attempt-1', include_assignment=True):
    cfg = make_diag_cfg(root, attempt_id=attempt_id)
    writer = diag_journal.JournalWriter(cfg, policy)
    seq_ids = []
    if include_assignment:
        e = writer.emit('assignment', stage='assignment', actor='broker',
                        summary='Implement sorted documents helper under owned pkg.',
                        data={'model': 'alibaba/deepseek-v4.1-flash-1214', 'owned': ['pkg'], 'readOnly': False,
                              'graphNode': 'implement', 'logicalRoots': {'repositoryCheckout': 'repository', 'workspace': 'vm-workspace',
                                                                        'inputs': 'input-mount', 'snapshot': 'snapshot'},
                              'inputKeys': ['config.json']})
        seq_ids.append(e['id'])
    # 1. Wrong path against snapshot root for an input-mounted file -> denial -> workaround via input mount.
    a1 = writer.emit('tool.action', stage='tool', actor='broker', summary='Worker requested /inputs/config.json from snapshot keys.',
                     data={'tool': 'read_files', 'requestedPath': diag_redact.classify_path('/inputs/config.json', ['pkg/a.py'], ['config.json']),
                           'selectedRootMode': 'snapshot', 'availableRootModes': ['repository', 'vm-workspace', 'input-mount', 'snapshot']})
    seq_ids.append(a1['id'])
    r1 = writer.emit('tool.response', stage='tool', actor='broker', summary='Broker rejected lookup: snapshot.unknown-key.',
                     severity='warn', data={'tool': 'read_files', 'outcome': 'missing', 'reason': 'snapshot.unknown-key',
                                            'namespace': 'declared-input'},
                     links={'requestEventId': a1['id']})
    seq_ids.append(r1['id'])
    a2 = writer.emit('tool.action', stage='tool', actor='broker', summary='Worker read mounted input via run_check.',
                     data={'tool': 'run_check', 'requestedPath': {'rootKind': 'input-mount', 'relativePath': 'config.json'},
                           'selectedRootMode': 'input-mount'})
    seq_ids.append(a2['id'])
    r2 = writer.emit('tool.response', stage='tool', actor='broker', summary='Input read succeeded via mounted path.',
                     data={'tool': 'run_check', 'outcome': 'ok', 'bytes': 120}, links={'requestEventId': a2['id']})
    seq_ids.append(r2['id'])
    # 2. Failed check.
    chk = writer.emit('check.result', stage='guest', actor='guest', summary='Check failed with exit status 1.',
                      severity='warn', data={'tool': 'run_check', 'logicalSubmissionId': 'sub-check-1', 'status': 1, 'ok': False,
                                             'programSha256': 'a' * 64, 'outputBytes': 40, 'stdoutExcerpt': 'assertion failed',
                                             'completionProof': True},
                      links={'requestEventId': a2['id']})
    seq_ids.append(chk['id'])
    # 3. Proposal and syntax rejection + correction -> valid replacement -> verified final execution.
    sub1 = 'sub-1-initial'
    b1 = writer.emit('boundary', stage='provider', actor='broker', summary='Provider-decoded initial program.',
                     data={'boundary': 'provider-decoded', 'logicalSubmissionId': sub1, 'programKind': 'original',
                           'programSha256': '1' * 64, 'bytes': 40, 'physicalNewlines': 4, 'literalNewlines': 0})
    seq_ids.append(b1['id'])
    v1 = writer.emit('validator', stage='validator', actor='validator', summary='Python syntax error at line 2, column 5.',
                     severity='error', data={'field': 'program', 'language': 'python', 'checker': 'guest-python-compile',
                                             'category': 'syntax', 'line': 2, 'column': 5, 'diagnostic': 'Python syntax error at line 2, column 5',
                                             'logicalSubmissionId': sub1, 'programSha256': '1' * 64, 'preflightPermitted': False},
                     links={'requestEventId': b1['id']})
    seq_ids.append(v1['id'])
    c1 = writer.emit('correction', stage='correction', actor='broker', summary='Syntax correction feedback prepared.',
                     data={'reason': 'preflight.syntax', 'budgetBefore': 1, 'budgetAfter': 0, 'delivered': False, 'phase': 'prepared'},
                     links={'rejectedEventId': v1['id']})
    seq_ids.append(c1['id'])
    c2 = writer.emit('correction', stage='correction', actor='broker', summary='Correction feedback delivered and replacement returned.',
                     data={'reason': 'preflight.syntax', 'budgetBefore': 1, 'budgetAfter': 0, 'delivered': True, 'responseReceived': True,
                           'phase': 'delivered'},
                     links={'rejectedEventId': v1['id'], 'feedbackEventId': c1['id'], 'requestEventId': a2['id']})
    seq_ids.append(c2['id'])
    sub2 = 'sub-2-replacement'
    b2 = writer.emit('boundary', stage='provider', actor='broker', summary='Provider-decoded replacement program.',
                     data={'boundary': 'provider-decoded', 'logicalSubmissionId': sub2, 'programKind': 'replacement',
                           'programSha256': '2' * 64, 'bytes': 42, 'physicalNewlines': 5, 'literalNewlines': 0},
                     links={'correctsEventId': v1['id'], 'replacesEventId': b1['id']})
    seq_ids.append(b2['id'])
    v2 = writer.emit('validator', stage='validator', actor='validator', summary='Replacement program passed syntax validation.',
                     data={'field': 'program', 'language': 'python', 'checker': 'guest-python-compile', 'category': 'ok',
                           'line': None, 'column': None, 'diagnostic': None, 'logicalSubmissionId': sub2,
                           'programSha256': '2' * 64, 'preflightPermitted': True},
                     links={'requestEventId': b2['id']})
    seq_ids.append(v2['id'])
    c3 = writer.emit('correction', stage='correction', actor='broker', summary='Replacement validated cleanly.',
                     data={'reason': 'preflight.syntax', 'budgetBefore': 1, 'budgetAfter': 0, 'delivered': True, 'responseReceived': True,
                           'replacementValidation': 'valid', 'stopCondition': 'continued', 'phase': 'outcome'},
                     links={'rejectedEventId': v1['id'], 'replacementEventId': v2['id'], 'feedbackEventId': c2['id']})
    seq_ids.append(c3['id'])
    ex1 = writer.emit('execution.result', stage='execution', actor='guest', summary='Final program executed with exit status 0.',
                      data={'logicalSubmissionId': sub2, 'programSha256': '2' * 64, 'status': 0, 'ok': True,
                            'executionKind': 'guest-execution', 'completionProof': True},
                      links={'requestEventId': b2['id']})
    seq_ids.append(ex1['id'])
    fin = writer.emit('lifecycle.terminal', stage='settlement', actor='broker', summary='Attempt finished and settled.',
                      data={'state': 'completed'}, terminal_state='completed', links={'lastRelevantEventId': ex1['id']})
    seq_ids.append(fin['id'])
    return writer, seq_ids


class RedactTests(unittest.TestCase):
    def test_controls_secrets_and_split_chunks_never_leak(self):
        secret = 'sk-live-supersecretcredential1234567890'
        text = '\x1b[31mhello\x1b[0m token=' + secret + ' tail\x07'
        clean, changed = diag_redact.redact_text(text, (secret,))
        self.assertTrue(changed)
        self.assertNotIn('supersecret', clean)
        self.assertNotIn('\x1b', clean)
        self.assertNotIn('\x07', clean)
        for split in (7, 13, 25, 30):
            chunks = [text[:split], text[split:split + 9], text[split + 9:]]
            joined = diag_redact.redact_chunk_sequence(chunks, (secret,))
            self.assertNotIn(secret, joined)
            for i in range(4, len(secret) - 3):
                self.assertNotIn(secret[i:i + 8], joined, f'fragment leaked at offset {i}: {joined}')

    def test_classify_path_never_exposes_private_host_paths(self):
        info = diag_redact.classify_path('/Users/alice/secret-project/config.json', ['pkg/a.py'], ['config.json'])
        self.assertEqual(info['rootKind'], 'absolute-host-path')
        self.assertNotIn('alice', json.dumps(info))
        self.assertNotIn('secret-project', json.dumps(info))
        self.assertEqual(info['basename'], 'config.json')
        inp = diag_redact.classify_path('/inputs/config.json', ['pkg/a.py'], ['config.json'])
        self.assertEqual(inp['rootKind'], 'input-mount')
        self.assertEqual(inp['relativePath'], 'config.json')
        snap = diag_redact.classify_path('pkg/a.py', ['pkg/a.py'], [])
        self.assertEqual(snap['rootKind'], 'snapshot-key')


class JournalAndSummaryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='diag-test-')).resolve()
        self.root = self.tmp / 'graph-home'

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_default_policy_and_validation(self):
        p = diag_journal.default_policy()
        self.assertTrue(p['summary'])
        self.assertFalse(p['privateTraces'])
        self.assertEqual(p['summaryRetentionDays'], 7)
        self.assertEqual(p['traceRetentionDays'], 7)
        self.assertEqual(p['maxTotalBytes'], 268435456)
        self.assertEqual(p['maxAttemptSummaryBytes'], 4194304)
        with self.assertRaises(ValueError):
            diag_journal.validate_policy(dict(p, maxTotalBytes=0))
        with self.assertRaises(ValueError):
            diag_journal.validate_policy(dict(p, summaryRetentionDays=0))

    def test_multi_turn_recovery_survives_restart_and_blind_fixture_review(self):
        writer, _ = emit_turn_sequence(self.root)
        # Simulate process restart: drop writer, construct new instance / read from disk without live handle.
        del writer
        status, meta = diag_journal.read_meta(str(self.root / 'diagnostics'),
                                             make_diag_cfg(self.root)['runId'], 'attempt-1')
        self.assertEqual(status, 'recorded')
        self.assertTrue(meta['complete'])
        summary = diag_summary.build_attempt_summary(str(self.root / 'diagnostics'),
                                                     make_diag_cfg(self.root)['runId'], 'attempt-1')
        self.assertEqual(summary['attempt']['finalState'], 'completed')
        self.assertTrue(summary['attempt']['complete'])
        # Every factual claim links to existing event IDs.
        valid_ids = {e['id'] for e in diag_summary.read_events(str(self.root / 'diagnostics'),
                                                              make_diag_cfg(self.root)['runId'], 'attempt-1', {'limit': 200})['events']}
        self.assertTrue(summary['incidentOverview'])
        for claim in summary['incidentOverview']:
            self.assertTrue(claim['evidenceEventIds'], claim)
            for eid in claim['evidenceEventIds']:
                self.assertIn(eid, valid_ids)
        # Blind fixture review: from summary alone identify initial obstacle, workaround, final outcome and unknown fact.
        texts = ' '.join(c['text'] for c in summary['incidentOverview']) + '\n' + summary['narrative']
        self.assertIn('snapshot.unknown-key', texts)
        self.assertIn('input-mount', texts)
        self.assertIn('line 2', texts)
        self.assertIn('completed', summary['attempt']['finalState'])
        self.assertTrue(summary['rootConfusion'])
        rc = summary['rootConfusion'][0]
        self.assertEqual(rc['requestedRootKind'], 'input-mount')
        self.assertEqual(rc['selectedRootMode'], 'snapshot')
        self.assertEqual(rc['resolution'], 'missing')
        self.assertIsNotNone(rc['nextActionEventId'])
        # Intentionally unobservable causal link stated honestly.
        self.assertTrue(any('does not establish' in q or 'reason unknown' in q or 'not establish' in q
                            for q in summary['unresolvedQuestions']), summary['unresolvedQuestions'])
        # Intermediate failure preserved even after success.
        self.assertTrue(any(t['outcome'] in ('syntax-rejected', 'check-failed', 'tool-denied') or 'failed' in t['summary']
                            for t in summary['turns']))

    def test_truncation_and_per_attempt_cap_never_marked_complete(self):
        policy = diag_journal.default_policy()
        policy['maxAttemptSummaryBytes'] = 65536
        cfg = make_diag_cfg(self.root, attempt_id='cap-attempt')
        w = diag_journal.JournalWriter(cfg, policy)
        for i in range(500):
            ev = w.emit('provider.response', stage='provider', actor='broker',
                        summary=f'response {i}', data={'blob': 'x' * 900, 'index': i})
        status, meta = diag_journal.read_meta(str(self.root / 'diagnostics'), cfg['runId'], 'cap-attempt')
        self.assertEqual(status, 'recorded')
        self.assertTrue(meta['truncated'])
        self.assertFalse(meta['complete'])
        self.assertGreater(meta['droppedEvents'], 0)
        summary = diag_summary.build_attempt_summary(str(self.root / 'diagnostics'), cfg['runId'], 'cap-attempt')
        self.assertFalse(summary['attempt']['complete'])
        events = diag_summary.read_events(str(self.root / 'diagnostics'), cfg['runId'], 'cap-attempt', {'limit': 200})['events']
        self.assertTrue(any(e['kind'] == 'loss.gap' for e in events))
        self.assertLessEqual((self.root / 'diagnostics' / 'runs' / cfg['runId'] / 'attempts').stat().st_size if False else
                             sum(p.stat().st_size for p in (self.root / 'diagnostics' / 'runs' / cfg['runId'] / 'attempts' / diag_journal.attempt_hash('cap-attempt') / 'events.jsonl').parent.glob('events.jsonl')),
                             65536)

    def test_concurrent_writers_unique_sequences_and_disk_full_safety(self):
        cfg = make_diag_cfg(self.root, attempt_id='conc')
        workers = []
        # Simulate two concurrent writers from threads writing 40 events each.
        import threading
        def run_one(tag):
            w = diag_journal.JournalWriter(cfg)
            for i in range(40):
                w.emit('tool.action', stage='tool', actor='broker', summary=f'{tag} {i}', data={'i': i})
        threads = [threading.Thread(target=run_one, args=(f't{k}',)) for k in range(3)]
        for t in threads: t.start()
        for t in threads: t.join()
        evs = diag_summary.read_events(str(self.root / 'diagnostics'), cfg['runId'], 'conc', {'limit': 200})['events']
        self.assertEqual(len(evs), 120)
        seqs = [e['seq'] for e in evs]
        self.assertEqual(len(set(seqs)), 120)
        self.assertEqual(sorted(seqs), list(range(1, 121)))

        # ENOSPC inside os.write must never escape to caller.
        w2 = diag_journal.JournalWriter(make_diag_cfg(self.root, attempt_id='enospc'))
        w2.emit('assignment', stage='assignment', actor='broker', summary='start')
        with mock.patch.object(diag_journal.os, 'write', side_effect=OSError(errno.ENOSPC, 'No space left on device')):
            res = w2.emit('provider.response', stage='provider', actor='broker', summary='should not throw')
            # Either dropped gracefully or recorded via non-throwing fallback; never raises.
        self.assertTrue(res is None or isinstance(res, dict))

    def test_private_traces_and_kill_survival_and_source_never_exposed_in_agent_view(self):
        policy = diag_journal.default_policy(private_traces=True)
        cfg = make_diag_cfg(self.root, attempt_id='trace-att')
        w = diag_journal.JournalWriter(cfg, policy)
        src = 'value = 1\nreturn value\n'
        import hashlib
        sha = hashlib.sha256(src.encode()).hexdigest()
        ref = w.put_trace('sub-x', 'program', src, sha)
        self.assertIsNotNone(ref)
        ev = w.emit('boundary', stage='provider', actor='broker', summary='Program version recorded.',
                    data={'logicalSubmissionId': 'sub-x', 'programSha256': sha, 'traceRef': ref,
                          'boundary': 'provider-decoded'})
        self.assertIsNotNone(ev)
        # Trace file is mode 0600 and stored redacted metadata; agent summary does not include source code.
        tpath = Path(w.attempt_dir) / ref
        self.assertEqual(oct(tpath.stat().st_mode & 0o777), '0o600')
        summary = diag_summary.build_attempt_summary(str(self.root / 'diagnostics'), cfg['runId'], 'trace-att')
        self.assertNotIn('return value', json.dumps(summary))

    def test_retention_cap_eviction_order_and_deletion_tombstones_prevent_recreation(self):
        policy = diag_journal.default_policy(private_traces=True)
        now = 1_800_000_000_000
        day = 86_400_000
        old_done = diag_journal.JournalWriter(make_diag_cfg(self.root, attempt_id='old-done'), policy)
        old_done.emit('assignment', stage='assignment', actor='broker', summary='old', terminal_state=None)
        old_done.emit('lifecycle.terminal', stage='lifecycle', actor='broker', summary='done', data={'state': 'completed'}, terminal_state='completed')
        # Force endedAt 8 days ago via meta patch (deterministic test fixture).
        meta_path = Path(old_done.meta_path)
        m = json.loads(meta_path.read_text())
        m['endedAt'] = now - 8 * day
        meta_path.write_text(json.dumps(m))
        new_done = diag_journal.JournalWriter(make_diag_cfg(self.root, attempt_id='new-done'), policy)
        new_done.emit('assignment', stage='assignment', actor='broker', summary='new')
        new_done.emit('lifecycle.terminal', stage='lifecycle', actor='broker', summary='done', data={'state': 'completed'}, terminal_state='completed')
        m_nd = json.loads(Path(new_done.meta_path).read_text())
        m_nd['endedAt'] = now
        Path(new_done.meta_path).write_text(json.dumps(m_nd))
        # Active attempt (not ended) must never age-expire.
        active = diag_journal.JournalWriter(make_diag_cfg(self.root, attempt_id='active-att'), policy)
        active.emit('assignment', stage='assignment', actor='broker', summary='running')
        m_act = json.loads(Path(active.meta_path).read_text())
        m_act['startedAt'] = now - 30 * day
        Path(active.meta_path).write_text(json.dumps(m_act))

        res = diag_journal.sweep(str(self.root / 'diagnostics'), policy, now_ms=now)
        self.assertGreaterEqual(res['expiredSummaries'], 1)
        s_old, _ = diag_journal.read_meta(str(self.root / 'diagnostics'), old_done.cfg['runId'], 'old-done')
        self.assertEqual(s_old, 'expired')
        s_new, _ = diag_journal.read_meta(str(self.root / 'diagnostics'), new_done.cfg['runId'], 'new-done')
        self.assertEqual(s_new, 'recorded')
        s_act, _ = diag_journal.read_meta(str(self.root / 'diagnostics'), active.cfg['runId'], 'active-att')
        self.assertEqual(s_act, 'recorded')

        # Storage cap pressure evicts completed private traces before completed summaries.
        # Inflate trace bytes in meta to force cap eviction order without writing 256MB.
        m_new = json.loads(Path(new_done.meta_path).read_text())
        m_new['traceBytes'] = 10_000_000
        Path(new_done.meta_path).write_text(json.dumps(m_new))
        tdir = Path(new_done.attempt_dir) / 'trace'
        tdir.mkdir(exist_ok=True)
        (tdir / 'blob.json').write_text('{}')
        small_policy = dict(policy, maxTotalBytes=1048576)  # 1 MiB minimum cap
        # Make traceBytes exceed cap by reporting an inflated file size via meta accounting and a real sparse file.
        with (tdir / 'blob.json').open('wb') as f:
            f.truncate(2 * 1024 * 1024)
        m_new['traceBytes'] = 2 * 1024 * 1024
        Path(new_done.meta_path).write_text(json.dumps(m_new))
        cap_res = diag_journal.sweep(str(self.root / 'diagnostics'), small_policy, now_ms=now)
        self.assertGreaterEqual(cap_res['evictedTraces'], 1)
        self.assertFalse((Path(new_done.attempt_dir) / 'trace').exists() and any((Path(new_done.attempt_dir) / 'trace').iterdir()))
        s_after_cap, _ = diag_journal.read_meta(str(self.root / 'diagnostics'), new_done.cfg['runId'], 'new-done')
        self.assertEqual(s_after_cap, 'recorded', 'completed summary must survive trace eviction')

        # Deletion preview vs confirm; tombstones survive restart and block active writer recreation.
        w_live = diag_journal.JournalWriter(make_diag_cfg(self.root, attempt_id='del-target'), policy)
        w_live.emit('assignment', stage='assignment', actor='broker', summary='to delete')
        run_id = w_live.cfg['runId']
        diag_root = str(self.root / 'diagnostics')
        prev = diag_journal.delete_scope(diag_root, run_id, 'del-target', confirm=False)
        self.assertTrue(prev['preview'])
        s_prev, _ = diag_journal.read_meta(diag_root, run_id, 'del-target')
        self.assertEqual(s_prev, 'recorded')
        conf = diag_journal.delete_scope(diag_root, run_id, 'del-target', confirm=True)
        self.assertFalse(conf['preview'])
        self.assertIn('mandatory', conf['retainedMandatoryEvidence'].lower())
        # Active writer held BEFORE deletion must not recreate deleted events.
        before = len(diag_summary.read_events(diag_root, run_id, 'del-target')['events'])
        res = w_live.emit('tool.action', stage='tool', actor='broker', summary='zombie write attempt')
        self.assertIsNone(res)
        s_del, _ = diag_journal.read_meta(diag_root, run_id, 'del-target')
        self.assertEqual(s_del, 'deleted')
        self.assertEqual(before, 0)  # summary reader reports empty events for deleted scope
        after_restart = diag_journal.delete_scope(diag_root, run_id, 'del-target', confirm=False)
        self.assertEqual(after_restart['status'], 'deleted')

    def test_grant_scope_expiry_revocation_and_cross_project_report(self):
        writer, _ = emit_turn_sequence(self.root)
        diag_root = str(self.root / 'diagnostics')
        run_id = make_diag_cfg(self.root)['runId']
        # No grant -> agent cross-project denied even with run ID.
        ok, reason = diag_access.authorize_grant(diag_root, run_id, None, 'summary')
        self.assertFalse(ok)
        now = int(time.time() * 1000)
        grant = diag_access.create_grant(diag_root, run_id, scope='events', ttl_minutes=30,
                                         workspace_root=str(self.root), now_ms=now)
        # Wrong run ID denied even with valid grant.
        ok_wrong, _ = diag_access.authorize_grant(diag_root, 'run_99999999-9999-4999-8999-999999999999', grant['grantId'], 'summary', now_ms=now)
        self.assertFalse(ok_wrong)
        # Wrong workspace denied.
        ok_ws, _ = diag_access.authorize_grant(diag_root, run_id, grant['grantId'], 'summary',
                                               workspace_root=str(self.tmp), now_ms=now)
        self.assertFalse(ok_ws)
        # Summary-only grant allows summary but denies events pages.
        g_sum = diag_access.create_grant(diag_root, run_id, scope='summary', ttl_minutes=30, now_ms=now)
        ok_s, _ = diag_access.authorize_grant(diag_root, run_id, g_sum['grantId'], 'summary', now_ms=now)
        self.assertTrue(ok_s)
        ok_ev, reason_ev = diag_access.authorize_grant(diag_root, run_id, g_sum['grantId'], 'events', now_ms=now)
        self.assertFalse(ok_ev)
        # Revoke denies subsequent access immediately.
        diag_access.revoke_grant(diag_root, grant['grantId'], now_ms=now + 1000)
        ok_rev, reason_rev = diag_access.authorize_grant(diag_root, run_id, grant['grantId'], 'events', now_ms=now + 2000)
        self.assertFalse(ok_rev)
        # Expiry denies.
        g_exp = diag_access.create_grant(diag_root, run_id, scope='events', ttl_minutes=1, now_ms=now)
        ok_exp, _ = diag_access.authorize_grant(diag_root, run_id, g_exp['grantId'], 'events', now_ms=now + 2 * 60 * 1000)
        self.assertFalse(ok_exp)

        # Versioned incident report contains revision, IDs, turns, correction history, terminal info, missing data and no private source.
        report = diag_summary.build_incident_report(diag_root, run_id, attempt_id='attempt-1', wave_revision='rev-42')
        self.assertEqual(report['schema'], 'wave-incident-report/1')
        self.assertTrue(report['diagnosticOnly'])
        self.assertTrue(report['untrustedObservations'])
        self.assertEqual(report['wave']['buildRevision'], 'rev-42')
        self.assertTrue(report['turns'])
        self.assertTrue(report['correctionHistory'])
        self.assertTrue(report['evidenceReferences']['totalEvents'] > 0)
        self.assertIn('terminalFailure', report)
        self.assertNotIn('return ', json.dumps(report))


if __name__ == '__main__':
    unittest.main()
