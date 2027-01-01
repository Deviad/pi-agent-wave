"""Gap-closure tests: isolated response replay (US-006), provider-call accounting (US-001/002) and lineage."""
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[3] / 'scripts'
sys.path.insert(0, str(SCRIPTS))

import diag_emit  # noqa: E402
import diag_journal  # noqa: E402
import diag_replay  # noqa: E402
import diag_summary  # noqa: E402
import vm_broker  # noqa: E402
import vm_proposal  # noqa: E402

POLICY = {'verdicts': ['PASS', 'FAIL']}


def decode_ref(message, policy=POLICY, native=False):
    try:
        decoded = vm_proposal.decode({'schemaNode': 'node'}, time.monotonic() + 15, policy, message, native)
        return True, decoded, None
    except Exception as exc:  # noqa: BLE001
        return False, None, exc


def proposal_message(arguments):
    return {
        'role': 'assistant',
        'provider': 'testprov',
        'model': 'm1',
        'stopReason': 'stop',
        'content': [{'type': 'text', 'text': json.dumps({'name': 'submit_changes', 'arguments': arguments})}],
    }


class GapClosureBase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='diag-gaps-')).resolve()
        self.diag_root = self.tmp / 'diagnostics'
        self.run_id = 'run_gap_' + os.urandom(4).hex()
        self.db = self.tmp / 'graph.db'
        con = sqlite3.connect(str(self.db))
        con.execute('CREATE TABLE t (x INTEGER)')
        con.commit()
        con.close()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def broker(self, attempt_id='att-1', private_traces=True, extra_cfg=None, policy=None):
        p = diag_journal.default_policy(private_traces=private_traces)
        p.update(policy or {})
        diag_journal.write_policy(str(self.diag_root), self.run_id, p)
        cfg = {
            'diagnosticsDir': str(self.diag_root), 'runId': self.run_id, 'attemptId': attempt_id,
            'operationId': 'op-1', 'graphNode': 'implement', 'model': 'testprov/m1', 'adapter': 'test',
            'policy': p,
        }
        cfg.update(extra_cfg or {})
        return diag_emit.BrokerDiag(cfg, policy=p)

    def emit_terminal(self, d, state='completed'):
        d.writer.emit('lifecycle.terminal', stage='lifecycle', actor='broker', summary=f'Attempt {state}',
                      terminal_state=state, data={'state': state})


class IsolatedResponseReplayTests(GapClosureBase):
    def test_us006_recorded_responses_replayed_through_real_parse_serialize_decode_and_compile(self):
        marker = self.tmp / 'MUST_NOT_EXIST'
        d = self.broker()
        ok_args = {'answer': 'fixed', 'program': 'print(42)\n'}
        msg_ok = proposal_message(ok_args)
        ok_flag, dec_ok, err_ok = decode_ref(msg_ok)
        self.assertTrue(ok_flag, f'fixture message must decode cleanly: {err_ok}')

        msg_bad = {
            'role': 'assistant', 'provider': 'testprov', 'model': 'm1', 'stopReason': 'stop',
            'content': [{'type': 'text', 'text': '{"wrong_envelope": 1}'}],
        }
        bad_flag, _, err_bad = decode_ref(msg_bad)
        self.assertFalse(bad_flag)
        bad_reason = getattr(err_bad, 'reason', None)
        self.assertEqual(bad_reason, 'envelope')

        d.response_decoded(msg_ok, ok_flag, decoded=dec_ok, error=err_ok, policy=POLICY, native=False)
        d.response_decoded(msg_bad, bad_flag, decoded=None, error=err_bad, policy=POLICY, native=False)

        good_prog = 'x = 1 + 1\nprint(x)\n'
        bad_prog = 'def broken(:\n'
        never_run_prog = f"open({str(marker)!r}, 'w').write('executed')\n"
        d.boundary('program', good_prog)
        d.boundary('program', bad_prog)
        d.boundary('program', never_run_prog)
        self.emit_terminal(d, 'completed')

        res = diag_replay.run_offline_replay(str(self.diag_root), self.run_id, 'att-1', db_path=str(self.db))
        self.assertEqual(res['mode'], 'offline-compile-only')
        inv = res['invariants']
        self.assertFalse(inv['codeExecuted'])
        self.assertFalse(inv['networkAttempted'])
        self.assertFalse(inv['journalMutated'])
        self.assertFalse(inv['candidateCreated'])
        self.assertTrue(inv['graphDbSha256Unchanged'])
        self.assertTrue(inv['journalFilesUnchanged'])
        self.assertTrue(inv['subprocessLaunched'], 'isolated compile-only validation must run in a subprocess')
        self.assertTrue(inv.get('subprocessIsolated'))
        self.assertFalse(inv.get('credentialsPassedToWorker', True))

        responses = res.get('responses', [])
        self.assertEqual(len(responses), 2, f'expected both responses reported, got {responses}')
        by_ok = {r['decodeOk']: r for r in responses}
        ok_entry = by_ok[True]
        self.assertEqual(ok_entry['status'], 'replayed')
        self.assertTrue(ok_entry['replay']['decodeOk'])
        self.assertEqual(ok_entry['replay']['proposalName'], 'submit_changes')
        self.assertTrue(ok_entry['replay']['serializationOk'])
        self.assertTrue(ok_entry['matchesRecordedDecode'])
        self.assertTrue(ok_entry['replay']['envClean'])

        bad_entry = by_ok[False]
        self.assertEqual(bad_entry['status'], 'replayed')
        self.assertFalse(bad_entry['replay']['decodeOk'])
        self.assertEqual(bad_entry['replay']['decodeReason'], 'envelope')
        self.assertTrue(bad_entry['matchesRecordedDecode'])

        versions = {v['programSha256']: v for v in res['attempts'][0]['versions']}
        good_sha = hashlib.sha256(good_prog.encode()).hexdigest()
        bad_sha = hashlib.sha256(bad_prog.encode()).hexdigest()
        never_sha = hashlib.sha256(never_run_prog.encode()).hexdigest()
        self.assertEqual(versions[good_sha]['status'], 'replayed')
        self.assertTrue(versions[good_sha]['replay']['syntaxOk'])
        self.assertTrue(versions[good_sha]['replay']['isolated'])
        self.assertEqual(versions[bad_sha]['status'], 'replayed')
        self.assertFalse(versions[bad_sha]['replay']['syntaxOk'])
        self.assertEqual(versions[never_sha]['status'], 'replayed')
        self.assertTrue(versions[never_sha]['replay']['syntaxOk'])
        self.assertFalse(marker.exists(), 'offline isolated replay executed submitted code!')
        self.assertIsNone(res.get('firstDivergence'), f'unexpected divergence on matching replay: {res.get("firstDivergence")}')
        self.assertTrue(res['noNewCorrectionsRequested'])

    def test_us006_response_replay_metadata_only_and_first_divergence(self):
        # Divergence: recorded decode result differs from what replay of the recorded response produces.
        d = self.broker('att-div')
        msg = proposal_message({'answer': 'real', 'program': 'print(1)'})
        d.response_decoded(msg, True, decoded={'answer': 'tampered-record', 'program': 'print(1)'}, policy=POLICY, native=False)
        self.emit_terminal(d)
        res = diag_replay.run_offline_replay(str(self.diag_root), self.run_id, 'att-div', db_path=str(self.db))
        r0 = res['responses'][0]
        self.assertEqual(r0['status'], 'replayed')
        self.assertFalse(r0['matchesRecordedDecode'])
        self.assertIsNotNone(res.get('firstDivergence'))

        # Metadata-only: private traces disabled, redacted secret in message, and missing trace file.
        d_no_trace = self.broker('att-notrace', private_traces=False)
        d_no_trace.response_decoded(msg, True, decoded=decode_ref(msg)[1], policy=POLICY, native=False)
        self.emit_terminal(d_no_trace)
        r_nt = diag_replay.run_offline_replay(str(self.diag_root), self.run_id, 'att-notrace', db_path=str(self.db))['responses'][0]
        self.assertEqual(r_nt['status'], 'metadata-only')
        self.assertIsNone(r_nt['replay'])
        self.assertIn(r_nt['reason'], ('source-not-retained', 'trace-evicted', 'trace-expired', 'redacted-source', 'checksum-mismatch'))

        d_red = self.broker('att-red')
        secret_msg = proposal_message({'answer': 'token sk-ABCDEFGHIJKLMNOPQRSTUVWX1234567890 leaked', 'program': 'x'})
        d_red.response_decoded(secret_msg, True, decoded=decode_ref(secret_msg)[1], policy=POLICY, native=False)
        self.emit_terminal(d_red)
        r_red = diag_replay.run_offline_replay(str(self.diag_root), self.run_id, 'att-red', db_path=str(self.db))['responses'][0]
        self.assertEqual(r_red['status'], 'metadata-only')
        self.assertIsNone(r_red['replay'])
        self.assertIn(r_red['reason'], ('redacted-source', 'checksum-mismatch'))

        # Mismatched stored bytes for a previously unredacted response trace.
        d_mm = self.broker('att-mm')
        d_mm.response_decoded(msg, True, decoded=decode_ref(msg)[1], policy=POLICY, native=False)
        self.emit_terminal(d_mm)
        evs = diag_journal.read_attempt_events(str(self.diag_root), self.run_id, 'att-mm', {'limit': 100})['events']
        pref = next(e['data']['responseTraceRef'] for e in evs if e['kind'] == 'proposal' and 'responseTraceRef' in e['data'])
        adir = Path(self.diag_root) / 'runs' / diag_journal.run_hash(self.run_id) / 'attempts' / diag_journal.attempt_hash('att-mm')
        tfile = adir / pref
        obj = json.loads(tfile.read_text())
        obj['text'] = obj['text'] + ' '
        tfile.write_text(json.dumps(obj))
        r_mm = diag_replay.run_offline_replay(str(self.diag_root), self.run_id, 'att-mm', db_path=str(self.db))['responses'][0]
        self.assertEqual(r_mm['status'], 'metadata-only')
        self.assertIn(r_mm['reason'], ('redacted-source', 'checksum-mismatch'))


class FakePiHarness(GapClosureBase):
    def make_pi(self, name, mode):
        path = self.tmp / name
        template = """#!/usr/bin/env python3
import json, sys, time
args = {'answer': 'a', 'program': 'print(1)\\n'}
msg = {
    'role': 'assistant', 'provider': 'testprov', 'model': 'm1', 'stopReason': 'stop',
    'content': [{'type': 'text', 'text': json.dumps({'name': 'submit_changes', 'arguments': args})}],
}
mode = __MODE__
if mode == 'empty':
    msg['content'] = [{'type': 'text', 'text': ''}]
elif mode == 'schema-reject':
    msg['content'] = [{'type': 'text', 'text': json.dumps({'name': 'nonexistent_tool_xyz', 'arguments': {}})}]
elif mode == 'exit-fail':
    sys.stderr.write('provider boom\\n')
    sys.exit(7)
elif mode == 'sleep':
    time.sleep(60)
sys.stdout.write(json.dumps({'type': 'message_end', 'message': msg}) + '\\n')
"""
        script = template.replace('__MODE__', repr(mode))
        path.write_text(script)
        path.chmod(0o755)
        return str(path)

    def run_ask(self, d, pi_path, policy=None):
        spec = {
            'model': 'testprov/m1', 'pi': pi_path, 'thinking': None, 'graphNode': 'implement',
            'diag': {'diagnosticsDir': str(self.diag_root), 'runId': self.run_id, 'attemptId': d.cfg['attemptId'],
                     'policy': d.policy},
        }
        prev = vm_broker._DIAG
        vm_broker._DIAG = d
        try:
            return vm_broker.ask(spec, json.dumps({'turn': 1}), 'Return JSON.', time.monotonic() + 20, policy or POLICY)
        finally:
            vm_broker._DIAG = prev


class ProviderCallAccountingTests(FakePiHarness):
    def test_us001_real_ask_records_provider_request_and_response_for_all_outcomes(self):
        for mode, expected_outcomes in (
            ('ok', {'proposal', 'ok'}),
            ('empty', {'empty'}),
            ('schema-reject', {'decode-rejected'}),
            ('exit-fail', {'provider-error'}),
        ):
            with self.subTest(mode=mode):
                aid = f'att-pc-{mode}'
                d = self.broker(aid)
                raised = None
                try:
                    res = self.run_ask(d, self.make_pi(f'pi-{mode}', mode))
                    self.assertEqual(res['name'], 'submit_changes')
                except Exception as exc:  # noqa: BLE001
                    raised = exc
                self.emit_terminal(d, 'failed' if raised else 'completed')
                evs = diag_journal.read_attempt_events(str(self.diag_root), self.run_id, aid, {'limit': 200})['events']
                reqs = [e for e in evs if e['kind'] == 'provider.request']
                resps = [e for e in evs if e['kind'] == 'provider.response']
                self.assertEqual(len(reqs), 1, f'ask must emit exactly one provider.request per call for {mode}')
                self.assertEqual(len(resps), 1, f'ask must emit exactly one provider.response per call for {mode}')
                self.assertEqual(resps[0]['links'].get('requestEventId'), reqs[0]['id'])
                self.assertEqual(resps[0]['data'].get('callId'), reqs[0]['data'].get('callId'))
                outcome = resps[0]['data'].get('outcome')
                self.assertIn(outcome, expected_outcomes, f'unexpected outcome {outcome}: {resps[0]["data"]}')
                if mode == 'empty':
                    self.assertFalse(resps[0]['data']['hasVisibleText'])
                if mode == 'schema-reject':
                    self.assertTrue(resps[0]['data']['hasVisibleText'])
                    self.assertFalse(resps[0]['data']['decodeOk'])
                    self.assertEqual(resps[0]['data']['decodeReason'], 'schema-policy')
                    # Rejected response is also recorded for offline decode-error replay.
                    props = [e for e in evs if e['kind'] == 'proposal' and e['data'].get('decodeOk') is False]
                    self.assertEqual(len(props), 1)
                s = diag_summary.build_attempt_summary(str(self.diag_root), self.run_id, aid)
                self.assertIsNone(s['providerSilence'])

    def test_us001_us002_killed_mid_call_leaves_provider_silence_summary(self):
        aid = 'att-killed'
        # Spawn child process that initializes BrokerDiag, calls real ask() with sleeping fake pi, and is SIGKILLed mid-call.
        child_code = (
            "import sys, json, time\n"
            f"sys.path.insert(0, {str(SCRIPTS)!r})\n"
            "import diag_journal, diag_emit, vm_broker\n"
            f"cfg = {json.dumps({'diagnosticsDir': str(self.diag_root), 'runId': self.run_id, 'attemptId': aid, 'operationId': 'op-1', 'policy': diag_journal.default_policy(True)})!r}\n"
            "cfg = json.loads(cfg)\n"
            "d = diag_emit.BrokerDiag(cfg, policy=cfg['policy'])\n"
            f"spec = {json.dumps({'model': 'testprov/m1', 'thinking': None, 'graphNode': 'implement'})!r}\n"
            "spec = json.loads(spec)\n"
            f"spec['pi'] = {self.make_pi('pi-sleep', 'sleep')!r}\n"
            "vm_broker._DIAG = d\n"
            "d.start(spec)\n"
            "vm_broker.ask(spec, json.dumps({'turn': 1}), 'sys', time.monotonic() + 30, dict(verdicts=['PASS', 'FAIL']))\n"
        )
        proc = subprocess.Popen([sys.executable, '-I', '-B', '-c', child_code], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            deadline = time.time() + 15
            req_event = None
            while time.time() < deadline:
                evs = diag_journal.read_attempt_events(str(self.diag_root), self.run_id, aid, {'limit': 100})['events']
                reqs = [e for e in evs if e['kind'] == 'provider.request']
                if reqs:
                    req_event = reqs[0]
                    break
                if proc.poll() is not None:
                    self.fail(f'child exited early: {proc.stderr.read().decode()[:400]}')
                time.sleep(0.05)
            self.assertIsNotNone(req_event, 'provider.request was not persisted before model response (must persist incrementally)')
            proc.kill()
            proc.wait(timeout=5)
            proc.stderr.close()
        finally:
            if proc.poll() is None:
                proc.kill()
        s = diag_summary.build_attempt_summary(str(self.diag_root), self.run_id, aid)
        self.assertIsNotNone(s['providerSilence'], 'killed provider call must surface providerSilence in summary')
        self.assertEqual(s['providerSilence']['outstandingRequestEventId'], req_event['id'])
        self.assertTrue(s['providerSilence']['missingEvidence'])


class LineageAndLinkTests(GapClosureBase):
    def test_parent_and_previous_attempt_ids_recorded_in_meta_and_summary(self):
        d = self.broker('att-child', extra_cfg={'parentAttemptId': 'att-parent', 'previousAttemptId': 'att-prev'})
        d.boundary('program', 'print(1)\n')
        self.emit_terminal(d)
        st, meta = diag_journal.read_meta(str(self.diag_root), self.run_id, 'att-child')
        self.assertEqual(st, 'recorded')
        self.assertEqual(meta.get('parentAttemptId'), 'att-parent')
        self.assertEqual(meta.get('previousAttemptId'), 'att-prev')
        s = diag_summary.build_attempt_summary(str(self.diag_root), self.run_id, 'att-child')
        self.assertEqual(s['attempt'].get('parentAttemptId'), 'att-parent')
        self.assertEqual(s['attempt'].get('previousAttemptId'), 'att-prev')

    def test_boundary_links_to_producing_proposal_event(self):
        d = self.broker('att-link')
        msg = proposal_message({'answer': 'x', 'program': 'print(1)\n'})
        dec = decode_ref(msg)[1]
        d.response_decoded(msg, True, decoded=dec, policy=POLICY, native=False)
        d.boundary('program', 'print(1)\n')
        self.emit_terminal(d)
        evs = diag_journal.read_attempt_events(str(self.diag_root), self.run_id, 'att-link', {'limit': 50})['events']
        prop = next(e for e in evs if e['kind'] == 'proposal')
        bnd = next(e for e in evs if e['kind'] == 'boundary')
        self.assertEqual(bnd['links'].get('proposalEventId'), prop['id'])


if __name__ == '__main__':
    unittest.main()
