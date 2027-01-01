"""Offline tests for diagnostic replay and fresh-VM execution replay (US-006, US-007)."""
import hashlib
import json
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[3] / 'scripts'
sys.path.insert(0, str(SCRIPTS))

import diag_journal  # noqa: E402
import diag_replay  # noqa: E402


def build_program_attempt(root, source_text, *, preflight_ok=True, execute=True, run_id=None, attempt_id='prog-att'):
    run_id = run_id or 'run_33333333-3333-4333-8333-333333333333'
    cfg = {'runId': run_id, 'operationId': 'op_44444444-4444-4444-8444-444444444444',
           'attemptId': attempt_id, 'diagnosticsDir': str(root / 'diagnostics'),
           'graphHome': str(root), 'waveRevision': 'rev-test'}
    policy = diag_journal.default_policy(private_traces=True)
    w = diag_journal.JournalWriter(cfg, policy)
    w.emit('assignment', stage='assignment', actor='broker', summary='build',
           data={'model': 'test/model', 'logicalRoots': {'repositoryCheckout': 'repository', 'workspace': 'vm-workspace'}})
    sha = hashlib.sha256(source_text.encode()).hexdigest()
    trace_ref = w.put_trace('sub-prog-1', 'program', source_text, sha)
    w.emit('boundary', stage='provider', actor='broker', summary='provider decoded',
           data={'boundary': 'provider-decoded', 'logicalSubmissionId': 'sub-prog-1', 'programKind': 'final-submission',
                 'programSha256': sha, 'bytes': len(source_text.encode()), 'physicalNewlines': source_text.count('\n'),
                 'literalNewlines': source_text.count('\\n'), 'traceRef': trace_ref, 'logicalSubmissionIdLabel': 'final'})
    # Preflight boundary + validator
    w.emit('boundary', stage='validator', actor='broker', summary='preflight input',
           data={'boundary': 'preflight-input', 'logicalSubmissionId': 'sub-prog-1',
                 'programSha256': sha, 'bytes': len(source_text.encode())})
    if preflight_ok:
        w.emit('validator', stage='validator', actor='validator', summary='valid',
               data={'field': 'program', 'category': 'ok', 'line': None, 'column': None,
                     'language': 'python', 'checker': 'guest-python-compile', 'logicalSubmissionId': 'sub-prog-1',
                     'programSha256': sha, 'preflightPermitted': True})
        if execute:
            w.emit('execution.result', stage='execution', actor='guest', summary='executed',
                   data={'logicalSubmissionId': 'sub-prog-1', 'programSha256': sha, 'status': 0, 'ok': True})
            w.emit('lifecycle.terminal', stage='lifecycle', actor='broker', summary='done',
                   data={'state': 'completed'}, terminal_state='completed')
    else:
        w.emit('validator', stage='validator', actor='validator', summary='syntax error',
               severity='error', data={'field': 'program', 'category': 'syntax', 'line': 2, 'column': 7,
                                       'language': 'python', 'checker': 'guest-python-compile',
                                       'logicalSubmissionId': 'sub-prog-1', 'programSha256': sha,
                                       'preflightPermitted': False, 'diagnostic': 'Python syntax error at line 2, column 7'})
        w.emit('correction', stage='correction', actor='broker', summary='stopped',
               severity='error', data={'reason': 'preflight.syntax', 'phase': 'stopped', 'stopCondition': 'exhausted',
                                       'budgetBefore': 0, 'budgetAfter': 0, 'delivered': False},
               links={'rejectedEventId': w.last_event_id})
        w.emit('lifecycle.terminal', stage='lifecycle', actor='broker', summary='failed',
               severity='error', data={'state': 'failed'}, terminal_state='failed')
    return run_id, w


class OfflineReplayTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='diag-replay-')).resolve()
        self.root = self.tmp / 'graph'

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_exact_offline_replay_never_executes_code_or_mutates_graph(self):
        marker = self.tmp / 'MUST_NOT_BE_CREATED'
        source = f'from pathlib import Path\nPath({str(marker)!r}).write_text("executed")\nvalue = 1\n'
        run_id, w = build_program_attempt(self.root, source, preflight_ok=True, execute=True)
        diag_root = str(self.root / 'diagnostics')
        # Put a real sqlite DB file with a known hash to prove replay never mutates it.
        db = self.root / 'delegate-graph.db'
        con = sqlite3.connect(str(db))
        con.execute('CREATE TABLE runs(id TEXT PRIMARY KEY, status TEXT)')
        con.execute("INSERT INTO runs VALUES('r1', 'active')")
        con.commit()
        before_db_hash = hashlib.sha256(db.read_bytes()).hexdigest()
        before_files = {str(p): (p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).hexdigest())
                        for p in Path(diag_root).rglob('events.jsonl')}
        result = diag_replay.run_offline_replay(diag_root, run_id, attempt_id=w.cfg['attemptId'], db_path=str(db))
        self.assertFalse(marker.exists(), 'offline replay executed submitted code!')
        self.assertTrue(result['diagnosticOnly'])
        self.assertEqual(result['authority'], 'none')
        self.assertEqual(result['mode'], 'offline-compile-only')
        inv = result['invariants']
        self.assertTrue(inv['graphDbSha256Unchanged'])
        self.assertTrue(inv['journalFilesUnchanged'])
        self.assertFalse(inv['networkAttempted'])
        self.assertFalse(inv['codeExecuted'])
        self.assertTrue(inv['subprocessLaunched'])
        self.assertTrue(inv['subprocessIsolated'])
        self.assertFalse(inv['journalMutated'])
        self.assertFalse(inv['candidateCreated'])
        self.assertEqual(hashlib.sha256(db.read_bytes()).hexdigest(), before_db_hash)
        after_files = {str(p): (p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).hexdigest())
                       for p in Path(diag_root).rglob('events.jsonl')}
        self.assertEqual(before_files, after_files)
        versions = result['attempts'][0]['versions']
        exact = [v for v in versions if v['logicalSubmissionId'] == 'sub-prog-1']
        self.assertEqual(len(exact), 1)
        self.assertEqual(exact[0]['status'], 'replayed')
        self.assertTrue(exact[0]['replay']['syntaxOk'])
        self.assertTrue(exact[0]['matchesRecordedValidator'])
        self.assertTrue(result['storedPath'])

    def test_offline_replay_reports_syntax_divergence_and_never_requests_corrections(self):
        source = 'def broken(:\n    return 1\n'
        run_id, w = build_program_attempt(self.root, source, preflight_ok=False)
        diag_root = str(self.root / 'diagnostics')
        res = diag_replay.run_offline_replay(diag_root, run_id)
        v = res['attempts'][0]['versions'][0]
        self.assertEqual(v['status'], 'replayed')
        self.assertFalse(v['replay']['syntaxOk'])
        self.assertEqual(v['replay']['line'], 1)
        # Line 1 AST compile error vs recorded line 2 from an earlier source version must NOT be conflated:
        # validator recorded line 2 on its own logicalSubmissionId; if same sha differs, matchesRecordedValidator False.
        self.assertEqual(res['attempts'][0]['correctionHistory'][-1]['stopCondition'], 'exhausted')
        # Result never grants retry or new correction.
        self.assertTrue(res['noNewCorrectionsRequested'])
        self.assertFalse(res['retryGranted'])

    def test_redacted_missing_or_expired_source_offers_metadata_only(self):
        # Redacted source: trace was modified by redaction (simulated secret inside source).
        secret_src = 'token = "sk-live-abcdef1234567890abcdef"\nprint(token)\n'
        run_id, w = build_program_attempt(self.root, secret_src, preflight_ok=False)
        # Simulate redacted stored text whose sha differs from original sha by writing via clean_fn.
        cfg = w.cfg
        w2 = diag_journal.JournalWriter(cfg, diag_journal.default_policy(private_traces=True),
                                        clean_fn=lambda s: s.replace('sk-live-abcdef1234567890abcdef', '[redacted]'))
        r_ref = w2.put_trace('sub-redacted', 'program', secret_src, hashlib.sha256(secret_src.encode()).hexdigest())
        w2.emit('boundary', stage='provider', actor='broker', summary='redacted source version',
                data={'boundary': 'provider-decoded', 'logicalSubmissionId': 'sub-redacted', 'programKind': 'replacement',
                      'programSha256': hashlib.sha256(secret_src.encode()).hexdigest(),
                      'bytes': len(secret_src.encode()), 'traceRef': r_ref})
        res = diag_replay.run_offline_replay(str(self.root / 'diagnostics'), run_id)
        versions = {v['logicalSubmissionId']: v for v in res['attempts'][0]['versions']}
        self.assertEqual(versions['sub-redacted']['status'], 'metadata-only')
        self.assertIn(versions['sub-redacted']['reason'], ('redacted-source', 'checksum-mismatch'))

        # Expired trace -> metadata-only with explicit expiry reason.
        src2 = 'x = 1\n'
        sha2 = hashlib.sha256(src2.encode()).hexdigest()
        cfg3 = dict(cfg, attemptId='exp-att')
        w3 = diag_journal.JournalWriter(cfg3, diag_journal.default_policy(private_traces=True))
        ref3 = w3.put_trace('sub-exp', 'program', src2, sha2)
        w3.emit('boundary', stage='provider', actor='broker', summary='b',
                data={'boundary': 'provider-decoded', 'logicalSubmissionId': 'sub-exp', 'programSha256': sha2,
                      'bytes': len(src2.encode()), 'traceRef': ref3})
        Path(w3.attempt_dir, 'trace', Path(ref3).name).unlink()
        res2 = diag_replay.run_offline_replay(str(self.root / 'diagnostics'), run_id, attempt_id='exp-att')
        self.assertEqual(res2['attempts'][0]['versions'][0]['status'], 'metadata-only')
        self.assertIn(res2['attempts'][0]['versions'][0]['reason'], ('trace-evicted', 'trace-expired', 'source-not-retained'))


class FreshVmReplayTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='diag-vmrepro-')).resolve()
        self.root = self.tmp / 'graph'
        self.source = 'def f():\n    return 42\n'
        self.run_id, self.w = build_program_attempt(self.root, self.source, preflight_ok=True, execute=True)
        self.diag_root = str(self.root / 'diagnostics')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def preview(self):
        return diag_replay.prepare_vm_replay(self.diag_root, self.run_id, self.w.cfg['attemptId'], 'sub-prog-1', pinned_image='a' * 64)

    def test_refusals_without_approval_denial_expiry_stale_and_single_use(self):
        p = self.preview()
        self.assertFalse(p['approved'])
        self.assertIn('pinnedImage', p['preview'])
        self.assertEqual(p['preview']['network'], False)
        # Executing without approval refuses.
        with self.assertRaises(diag_replay.ReplayRefusal):
            diag_replay.execute_vm_replay(self.diag_root, p['previewToken'], boot_runner=lambda **kw: {'status': 0, 'output': '', 'tree': {}}, run_id=self.run_id)
        # Denial from interactive confirm refuses.
        with self.assertRaises(diag_replay.ReplayRefusal):
            diag_replay.approve_vm_replay(self.diag_root, p['previewToken'], interactive_confirm=lambda prompt: 'no')
        # Approving via interactive 'yes' works once.
        ok = diag_replay.approve_vm_replay(self.diag_root, p['previewToken'], interactive_confirm=lambda prompt: 'yes')
        self.assertTrue(ok['approved'])
        calls = []
        def fake_boot(**kwargs):
            calls.append(kwargs)
            return {'status': 0, 'output': 'ok', 'tree': {'out.txt': 'aGk='}}
        res = diag_replay.execute_vm_replay(self.diag_root, p['previewToken'], boot_runner=fake_boot, run_id=self.run_id)
        self.assertTrue(res['reproductionOnly'])
        self.assertTrue(res['cleanupVerified'])
        self.assertEqual(len(calls), 1)
        self.assertFalse(calls[0].get('network'))
        # Second execution with same token refused (single-use).
        with self.assertRaises(diag_replay.ReplayRefusal):
            diag_replay.execute_vm_replay(self.diag_root, p['previewToken'], boot_runner=fake_boot, run_id=self.run_id)

        # Expired preview refuses.
        p2 = self.preview()
        with self.assertRaises(diag_replay.ReplayRefusal):
            diag_replay.execute_vm_replay(self.diag_root, p2['previewToken'], boot_runner=fake_boot, now_ms=p2['expiresAt'] + 1000, run_id=self.run_id)

    def test_stale_identity_and_untrusted_evidence_refused(self):
        p = self.preview()
        diag_replay.approve_vm_replay(self.diag_root, p['previewToken'], human_confirmed=True)
        # Tamper stored preview file (or source trace) after approval -> identity mismatch refusal.
        prev_files = list((Path(self.diag_root) / 'previews').glob(f'{p["previewToken"]}*.json'))
        self.assertEqual(len(prev_files), 1)
        data = json.loads(prev_files[0].read_text())
        data['programSha256'] = 'f' * 64
        prev_files[0].write_text(json.dumps(data))
        with self.assertRaises(diag_replay.ReplayRefusal):
            diag_replay.execute_vm_replay(self.diag_root, p['previewToken'], boot_runner=lambda **kw: {'status': 0}, run_id=self.run_id)

        # Untrusted-only source (never passed preflight permit) refused at prepare.
        src_bad = 'x = 1\n'
        sha_bad = hashlib.sha256(src_bad.encode()).hexdigest()
        ref = self.w.put_trace('sub-untrusted', 'program', src_bad, sha_bad)
        self.w.emit('boundary', stage='provider', actor='broker', summary='untrusted',
                    data={'boundary': 'provider-decoded', 'logicalSubmissionId': 'sub-untrusted',
                          'programSha256': sha_bad, 'bytes': len(src_bad.encode()), 'traceRef': ref})
        with self.assertRaises(diag_replay.ReplayRefusal) as ctx:
            diag_replay.prepare_vm_replay(self.diag_root, self.run_id, self.w.cfg['attemptId'], 'sub-untrusted')
        self.assertIn(ctx.exception.code, ('unverified-artifact', 'untrusted-evidence-only', 'incomplete-source'))

    def test_boot_exception_and_cancellation_cleanup_and_graph_untouched(self):
        db = self.root / 'delegate-graph.db'
        db.write_bytes(b'fake graph db bytes unchanged')
        before = hashlib.sha256(db.read_bytes()).hexdigest()
        p = self.preview()
        diag_replay.approve_vm_replay(self.diag_root, p['previewToken'], human_confirmed=True)
        with self.assertRaises(Exception):
            def failing_boot(**kwargs):
                raise TimeoutError('guest execution timed out')
            diag_replay.execute_vm_replay(self.diag_root, p['previewToken'], boot_runner=failing_boot, run_id=self.run_id)
        # Temp roots cleaned on failure.
        leftover = list(Path(tempfile.gettempdir()).glob('wave-diag-repro-*'))
        self.assertEqual(leftover, [], f'leftover repro temp dirs: {leftover}')
        self.assertEqual(hashlib.sha256(db.read_bytes()).hexdigest(), before)
        # Failure result recorded as reproductionOnly and non-authoritative, no verdict mutation.
        results = diag_replay.load_replay_results(self.diag_root, self.run_id, kind='repro')
        self.assertTrue(results['results'])
        self.assertTrue(results['results'][-1]['reproductionOnly'])

    def test_vm_replay_refuses_preflight_only_without_independent_verification(self):
        run_id, w = build_program_attempt(self.root, 'x = 41\n', preflight_ok=True, execute=False, attempt_id='att-preflight-only')
        diag_root = str(self.root / 'diagnostics')
        with self.assertRaises(diag_replay.ReplayRefusal) as ctx:
            diag_replay.prepare_vm_replay(diag_root, run_id, w.cfg['attemptId'], 'sub-prog-1', pinned_image='a' * 64)
        self.assertEqual(ctx.exception.code, 'unverified-artifact')

        # Failed guest check on same program must NOT count as verified executable artifact.
        w.emit('check.result', stage='check', actor='broker', summary='check failed',
               data={'ok': False, 'status': 1, 'programSha256': hashlib.sha256(b'x = 41\n').hexdigest()})
        with self.assertRaises(diag_replay.ReplayRefusal) as ctx2:
            diag_replay.prepare_vm_replay(diag_root, run_id, w.cfg['attemptId'], 'sub-prog-1', pinned_image='a' * 64)
        self.assertEqual(ctx2.exception.code, 'unverified-artifact')

    def test_vm_replay_preview_binds_pin_snapshot_inputs_limits_no_writes_and_no_placeholder(self):
        src = 'print("verified replay")\n'
        run_id, w = build_program_attempt(self.root, src, preflight_ok=True, execute=True, attempt_id='att-pin-bind')
        diag_root = str(self.root / 'diagnostics')
        p = diag_replay.prepare_vm_replay(diag_root, run_id, w.cfg['attemptId'], 'sub-prog-1', pinned_image='a' * 64)
        pr = p['preview']
        self.assertEqual(pr['pinnedImage'], 'a' * 64)
        self.assertEqual(pr['attemptId'], w.cfg['attemptId'])
        self.assertEqual(pr['submissionId'], 'sub-prog-1')
        self.assertEqual(pr['programSha256'], hashlib.sha256(src.encode()).hexdigest())
        self.assertRegex(pr['snapshotSha256'], r'^[0-9a-f]{64}$')
        self.assertIsInstance(pr['inputs'], dict)
        self.assertIsInstance(pr['limits'].get('timeoutSeconds'), int)
        self.assertIsInstance(pr['limits'].get('maxOutputBytes'), int)
        self.assertEqual(pr['proposedWrites'], [])
        self.assertFalse(pr['network'])
        self.assertTrue(pr['freshVm'])

        # Empty image generations dir with no explicit pin must refuse, never store placeholder string.
        empty_images = self.root / 'empty-images'
        empty_images.mkdir()
        with self.assertRaises(diag_replay.ReplayRefusal) as ctx:
            diag_replay.prepare_vm_replay(diag_root, run_id, w.cfg['attemptId'], 'sub-prog-1', pinned_image=None, image_dir=empty_images)
        self.assertEqual(ctx.exception.code, 'no-pinned-image')

        # Tampering pinnedImage after approval must refuse at execution (bound to preview).
        p2 = diag_replay.prepare_vm_replay(diag_root, run_id, w.cfg['attemptId'], 'sub-prog-1', pinned_image='a' * 64)
        diag_replay.approve_vm_replay(diag_root, p2['previewToken'], human_confirmed=True)
        pf = list((Path(diag_root) / 'previews').glob(f"{p2['previewToken']}.json"))[0]
        data = json.loads(pf.read_text())
        data['preview']['pinnedImage'] = 'b' * 64
        pf.write_text(json.dumps(data))
        with self.assertRaises(diag_replay.ReplayRefusal) as ctx2:
            diag_replay.execute_vm_replay(diag_root, p2['previewToken'], boot_runner=lambda **kw: {'status': 0, 'output': '', 'tree': {}})
        self.assertEqual(ctx2.exception.code, 'identity-mismatch')

    def test_default_vm_boot_runner_enforces_offline_pin_and_deadline(self):
        calls = []
        real_fn = getattr(diag_replay, '_prepared_boot_generation', None)
        self.assertIsNotNone(real_fn, 'diag_replay must define _prepared_boot_generation wrapper')

        def fake_boot(images, pin, **kw):
            calls.append((images, pin, kw))
            return {'status': 0, 'output': 'replayed ok', 'tree': {}}

        diag_replay._prepared_boot_generation = fake_boot
        try:
            out = diag_replay.default_vm_boot_runner(
                network=False, kind='check', command='print("hi")', program='print("hi")',
                source={}, inputs={}, pinnedImage='b' * 64, timeoutSeconds=30,
            )
        finally:
            diag_replay._prepared_boot_generation = real_fn
        self.assertEqual(out['output'], 'replayed ok')
        self.assertEqual(len(calls), 1)
        _images, pin, kw = calls[0]
        self.assertEqual(pin, 'b' * 64)
        self.assertFalse(kw.get('network'))
        self.assertEqual(kw.get('kind'), 'check')
        self.assertGreater(kw.get('work_deadline', 0), time.monotonic_ns())
        with self.assertRaises(diag_replay.ReplayRefusal):
            diag_replay.default_vm_boot_runner(network=True, command='x=1', pinnedImage='b' * 64, timeoutSeconds=5)

    def test_bridge_and_tool_refuse_agent_vm_replay_and_return_refusal_json(self):
        import diag_cli
        run_id, w = build_program_attempt(self.root, 'print(7)\n', preflight_ok=True, execute=True, attempt_id='att-bridge-guard')
        # Create real graph DB with runs row and graph definition so check_access own/run works for operatorCli.
        db = self.root / 'delegate-graph.db'
        con = sqlite3.connect(str(db))
        con.execute('CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT, workspace_root TEXT, dispatch_workspace_root TEXT)')
        con.execute('INSERT INTO runs VALUES (?, ?, NULL, NULL)', (run_id, 'completed'))
        con.execute('CREATE TABLE graphs (run_id TEXT PRIMARY KEY, definition_json TEXT, sha256 TEXT)')
        raw = json.dumps({'diagnostics': diag_journal.default_policy(private_traces=True)})
        con.execute('INSERT INTO graphs VALUES (?, ?, ?)', (run_id, raw, hashlib.sha256(raw.encode()).hexdigest()))
        con.commit()
        con.close()
        base = {'runId': run_id, 'attemptId': w.cfg['attemptId'], 'submissionId': 'sub-prog-1',
                'graphHome': str(self.root), 'dbPath': str(db), 'pinnedImage': 'a' * 64}

        for act in ('replay-preview', 'replay-approve', 'replay-execute'):
            r = diag_cli.handle_bridge(dict(base, bridgeAction=act, previewToken='a' * 48, humanConfirmed=True))
            self.assertEqual(r['status'], 'denied', f'{act} must deny non-operatorCli callers: {r}')
            self.assertTrue(r.get('denied'))

        # Operator CLI bridge path: preview -> unapproved execute returns structured refused (never crashes).
        pv = diag_cli.handle_bridge(dict(base, bridgeAction='replay-preview', operatorCli=True))
        self.assertEqual(pv['status'], 'ok', pv)
        token = pv['previewToken']
        ex = diag_cli.handle_bridge(dict(base, bridgeAction='replay-execute', operatorCli=True, previewToken=token))
        self.assertEqual(ex['status'], 'refused', ex)
        self.assertEqual(ex.get('code'), 'approval-required')



    def test_vm_replay_accepts_real_journal_validator_and_verification_shapes(self):
        src = 'print("real-shape")\n'
        w = self.w
        sha = hashlib.sha256(src.encode()).hexdigest()
        lid = sha[:16]
        tref = w.put_trace(lid, 'program', src, sha)
        w.emit('boundary', stage='provider', actor='broker', summary='provider decoded',
               data={'boundary': 'provider-decoded', 'logicalSubmissionId': lid, 'programKind': 'program',
                     'programSha256': sha, 'traceRef': tref})
        w.emit('validator', stage='validator', actor='validator', summary='valid',
               data={'logicalSubmissionId': lid, 'programKind': 'program', 'programSha256': sha,
                     'category': 'ok', 'traceRef': tref})
        w.emit('validator', stage='validator', actor='validator', summary='verified',
               data={'logicalSubmissionId': lid, 'programKind': 'program', 'programSha256': sha,
                     'category': 'verification', 'verificationOk': True, 'traceRef': tref})
        pv = diag_replay.prepare_vm_replay(str(self.diag_root), self.run_id, w.cfg['attemptId'],
                                          lid, pinned_image='c' * 64)
        self.assertEqual(pv['preview']['programSha256'], sha)

if __name__ == '__main__':
    unittest.main()
