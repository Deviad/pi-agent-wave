"""Bound diagnostics; no provider, guest or operator database."""
import errno
import hmac
import io
import json
import stat
import subprocess
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import delegate_core as core
import vm_broker
import vm_dispatch
import vm_evidence
from vm import guest, transfer


class FailureCause(unittest.TestCase):
    def failure(self, message, error=None, attempt='test'):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'vm.json'
            path.write_text(json.dumps({'attempt': attempt}))
            event = {'jsonrpc': '2.0', 'id': 2, 'error': {'code': -32603, 'message': message}}
            (root / 'worker.stdout.ndjson').write_text(json.dumps(event))
            resource = dict(vm_request=str(path), acpx_attempt_key='test', agent='agent', node='implement',
                            operation_id='op', run_id='run', attempt_dir=tmp, run_dir=tmp)
            def abort(_, current):
                core.write_failure_diagnostics(current, 'secondary cleanup error')
                return []
            with patch.object(core, 'wait_for_settled_agent'), patch.object(core, 'abort_acpx_attempt', abort), \
                    patch.object(vm_dispatch, 'collect', side_effect=error or ValueError('ambiguous worker launch')):
                with self.assertRaises(core.DelegateError) as raised:
                    core.settle_runtime_attempt(root, resource)
            data = json.loads((root / 'failure-op.json').read_text())
            self.assertNotIn('secondary cleanup error', data['reason'])
            return data.get('vmFailure'), str(raised.exception)

    def test_only_matched_terminal_categories_explain_a_missing_execution(self):
        for message, code in [('VM provider HTTP 429 rate limited', 'provider.request'),
                              ('VM provider stream failed', 'provider.stream'),
                              ('VM proposal deadline exceeded', 'provider.deadline'),
                              ('VM provider invalid proposal (syntax then schema-policy)', 'proposal.invalid'),
                              ('VM execution failed: snapshot.unknown-key', 'snapshot.unknown-key'),
                              ('VM execution failed: guest.program-failed', 'guest.program-failed')]:
            self.assertEqual(self.failure(message), (code, message))
            self.assertIsNone(self.failure(message + ' secret-canary')[0])
            self.assertIsNone(self.failure(message, attempt='another')[0])

    def test_do_not_reclassify_retries_or_override_ownership_refusals(self):
        for error, code, original in [(ValueError('unowned change'), 'inventory.unowned-change', 'inventory.unowned-change'),
                                      (ValueError('missing owned edit'), 'inventory.missing-owned-edit', 'inventory.missing-owned-edit'),
                                      (TimeoutError('VM verification timed out'), 'verification.timeout', 'TimeoutError'),
                                      (TimeoutError('unknown'), None, 'TimeoutError')]:
            self.assertEqual(self.failure('VM provider request failed', error), (code, 'VM settlement refused: ' + original))

    request = {'kind': 'execute', 'command': 'é-canary', 'diagnostics': True}
    key = b'x' * 32
    stopped = b'VZ_STOPPED true\n'

    def test_schema(self):
        table = json.loads(Path(__file__).with_name('guest-detail.json').read_text())
        for group in ('valid', 'invalid'):
            for change in table[group]:
                detail = {**table['base'], **change}
                self.assertEqual(guest.valid_guest_detail(detail), group == 'valid', change)
        for bad in [None, [], {}, dict(table['base'], elapsedMs=float('inf'))]:
            self.assertFalse(guest.valid_guest_detail(bad))

    def test_child_sites(self):
        timeout = subprocess.TimeoutExpired('canary', 1)
        for spawn, wait, cleanup, reason, budget in [
            (OSError(errno.E2BIG, 'canary'), None, None, 'spawn.argument-too-long', None),
            (PermissionError('canary'), None, None, 'spawn.failed', None),
            (None, timeout, None, 'wait.timeout', 20000),
            (None, timeout, OSError('canary'), 'wait.timeout', 120000),
            (None, OSError('canary'), None, 'wait.failed', None),
            (None, None, OSError('canary'), 'cleanup.failed', None),
        ]:
            request = dict(self.request, network=budget == 120000)
            track = guest.Tracker(request)
            child = Mock(stdout=io.BytesIO(b'canary'))
            child.wait.side_effect = wait
            clean = Mock(side_effect=cleanup)
            with patch.object(guest, 'setup'), patch.object(subprocess, 'Popen', side_effect=spawn, return_value=child), \
                    self.assertRaises((OSError, subprocess.TimeoutExpired)) as caught:
                guest.execute(request, track, clean)
            detail = track.failure(caught.exception)
            self.assertEqual((detail['reason'], detail['timeoutMs']), (reason, budget))
            self.assertEqual(detail['programBytes'], 9)
            self.assertTrue(guest.valid_guest_detail(detail))
            self.assertNotIn('canary', json.dumps(detail))
            if not spawn:
                clean.assert_called_once()
                if budget:
                    child.wait.assert_called_once_with(timeout=budget // 1000)

    def test_detail_failure_preserves_wait_exception(self):
        track = guest.Tracker(self.request)
        child = Mock(stdout=io.BytesIO(b''))
        child.wait.side_effect = subprocess.TimeoutExpired('canary', 20)
        clean = Mock()
        with patch.object(guest, 'setup'), patch.object(subprocess, 'Popen', return_value=child), \
                patch.object(guest, 'program_bytes', side_effect=ValueError('canary')):
            with self.assertRaises(subprocess.TimeoutExpired) as caught:
                guest.execute(self.request, track, clean)
            clean.assert_called_once()
            self.assertEqual(guest.error_frame(self.key, b'{}', track, caught.exception), 'WAVE_ERROR:other')

    def test_failed_program_keeps_diagnostic_frame(self):
        track = guest.Tracker(self.request)
        child = Mock(stdout=io.BytesIO(b'canary'))
        child.wait.return_value = 7
        with patch.object(guest, 'setup'), patch.object(subprocess, 'Popen', return_value=child), \
                patch.object(guest, 'inventory', side_effect=ValueError('canary')):
            self.assertEqual(guest.execute(self.request, track, Mock()), [7, 'canary', {}])

    def entry(self, name, mode=stat.S_IFREG | 0o644, size=1, **fields):
        path = Mock()
        path.lstat.return_value = Mock(**dict({'st_uid': 65534, 'st_gid': 65534, 'st_mode': mode,
                                             'st_size': size, 'st_nlink': 1}, **fields))
        path.relative_to.return_value.as_posix.return_value = name
        path.read_bytes.return_value = b'x'
        return path

    def test_inventory(self):
        total, single = 20 * 1024 * 1024, 4 * 1024 * 1024
        root = self.entry('', stat.S_IFDIR | 0o755)
        for reason, path, count, remaining in [
            ('metadata', self.entry('canary', st_uid=1), 0, total),
            ('metadata', self.entry('canary', st_gid=1), 0, total),
            ('metadata', self.entry('canary', stat.S_IFREG | 0o755), 0, total),
            ('entry-count', self.entry('x' * 257), 8192, total),
            ('path-length', self.entry('x' * 257), 0, total),
            ('file-type', self.entry('canary', stat.S_IFIFO | 0o644), 0, total),
            ('link-count', self.entry('canary', st_nlink=2), 0, total),
            ('file-size', self.entry('canary', size=single + 1), 0, total),
            ('file-size', self.entry('canary', size=single + 1), 0, 0),
            ('tree-size', self.entry('canary'), 0, 0),
            ('failed', self.entry('canary'), 0, total),
        ]:
            track = guest.Tracker(self.request)
            root.iterdir.return_value = [path]
            if reason == 'failed':
                path.lstat.side_effect = OSError('canary')
            with patch.object(guest.os, 'listxattr', create=True, return_value=[]), \
                    self.assertRaises((ValueError, OSError)) as caught:
                guest.inventory(root, dict.fromkeys(range(count)), remaining, track)
            path.read_bytes.assert_not_called()
            detail = track.failure(caught.exception)
            self.assertEqual(detail['reason'], 'inventory.' + reason)
            self.assertEqual(detail['entriesVisited'], count + 1)
            self.assertNotIn('canary', json.dumps(detail))
            self.assertTrue(guest.valid_guest_detail(detail))
            if reason.endswith('-size'):
                limit = single if reason == 'file-size' else total
                self.assertEqual((detail['observedBytes'], detail['limitBytes']), (limit + 1, limit))
        track = guest.Tracker(self.request)
        with patch.object(guest.os, 'listxattr', create=True, return_value=['canary']), self.assertRaises(ValueError) as caught:
            guest.inventory(root, {}, total, track)
        detail = track.failure(caught.exception)
        self.assertEqual((detail['reason'], detail['entriesVisited']), ('inventory.metadata', 0))
        folder = self.entry('dir', stat.S_IFDIR | 0o755)
        folder.iterdir.return_value = [self.entry('x' * 256, size=single)]
        root.iterdir.return_value = [folder]
        tree = dict.fromkeys(range(8190))
        with patch.object(guest.os, 'listxattr', create=True, return_value=[]):
            self.assertEqual(guest.inventory(root, tree, single, guest.Tracker(self.request)), 0)
        self.assertEqual(list(tree.items())[-2:], [('dir', None), ('x' * 256, 'eA==')])

    def launch(self, stream, stopped=stopped, key=key, request=request):
        result = stream if isinstance(stream, Exception) else subprocess.CompletedProcess([], 0, stopped, stream)
        with tempfile.TemporaryDirectory() as tmp, patch.object(subprocess, 'run', side_effect=[None, result]):
            root = Path(tmp)
            (root / 'ram').mkdir()
            return transfer.launch(root, key, request)

    def rejected_bundle(self, fault=None):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with tempfile.TemporaryDirectory(dir=root) as attempt:
                path = Path(attempt) / 'vm.json'
                spec = dict(attempt='test', model='fake', images=attempt, policy=vm_dispatch.POLICY,
                            revision='base', source={}, owned=['out'], readOnly=False)
                path.write_text(json.dumps(spec))
                resource = dict(vm_request=str(path), acpx_attempt_key='test', agent='agent', node='implement',
                                base_revision='base', read_only=False, operation_id='op', run_id='run',
                                attempt_dir=attempt, run_dir=tmp)
                proposals = [dict(check='pass'), dict(answer='done', program=self.request['command'])]
                def boot(_, **request):
                    if request['kind'] == 'validate':
                        return ['valid', 0, 0]
                    if request['kind'] == 'check':
                        return dict(status=0, output='', tree={})
                    frame = guest.error_frame(self.key, json.dumps(request).encode(), guest.Tracker(request),
                                              ValueError('raw-canary'))
                    self.detail = json.loads(frame.split(':', 3)[3])['guest']
                    return self.launch(frame.encode() + b'\n', request=request)
                event = dict(id=2, method='session/prompt', params=dict(sessionId='test', prompt=[]))
                stream = io.StringIO()
                with patch.object(vm_broker, 'ask', side_effect=proposals), patch.object(vm_broker, 'prepare'), \
                        patch.object(vm_broker, 'boot', side_effect=boot) as boots, \
                        patch.object(sys, 'stdin', io.StringIO(json.dumps(event))), patch.object(sys, 'stdout', stream), \
                        patch.object(vm_evidence, '_publish', side_effect=OSError if fault == 'writer' else vm_evidence._publish):
                    prior = set(threading.enumerate())
                    try:
                        vm_broker.serve(path)
                    finally:
                        # The broker's private progress writer can outlive serve().
                        for thread in set(threading.enumerate()) - prior:
                            thread.join(5)
                            self.assertFalse(thread.is_alive(), thread.name)
                message = 'VM execution failed: verification.guest-rejected'
                self.assertEqual(json.loads(stream.getvalue())['error']['message'], message)
                (path.parent / 'worker.stdout.ndjson').write_text(stream.getvalue())
                self.assertEqual([call.kwargs['kind'] for call in boots.call_args_list], ['validate', 'check', 'validate', 'execute'])
                debug = path.with_suffix('.debug')
                if fault in ('binding', 'malformed', 'probe'):
                    state = json.loads(debug.read_bytes())
                    if fault == 'binding':
                        state['binding'] = vm_evidence._binding('previous')
                    elif fault == 'probe':
                        state['brokerGuest'] = dict(self.detail, kind='check', programBytes=4)
                    else:
                        state['brokerGuest'] = dict(self.detail, extra='raw-canary')
                    debug.write_text(json.dumps(state))
                if fault == 'missing':
                    debug.unlink()
                if fault == 'unknown':
                    (path.parent / 'worker.stdout.ndjson').unlink()
                def abort(_, current):
                    core.write_failure_diagnostics(current, 'cleanup')
                    return []
                with patch.object(core, 'wait_for_settled_agent'), patch.object(core, 'abort_acpx_attempt', abort), \
                        patch.object(vm_dispatch, 'boot') as relaunch, self.assertRaises(core.DelegateError) as raised:
                    core.settle_runtime_attempt(root, resource)
                relaunch.assert_not_called()
                self.assertEqual(str(raised.exception), 'VM settlement refused: journal.ambiguous-launch'
                                 if fault == 'unknown' else message)
                self.assertFalse((path.parent / 'runtime-settle.json').exists())
            self.assertFalse(path.parent.exists())
            retained = root / 'failure-op.json'
            self.assertEqual(retained.stat().st_mode & 0o777, 0o600)
            text = retained.read_text()
            self.assertNotIn('raw-canary', text)
            self.assertNotIn('brokerGuest', text)
            self.assertNotIn('canary', text)
            return json.loads(text)

    def test_T6_claimed_launch_retains_both_causes_after_cleanup(self):
        bundle = self.rejected_bundle()
        self.assertEqual(bundle['vmFailure'], 'verification.guest-rejected')
        self.assertEqual(bundle['vmDiagnostic'], dict(version=1, guest=self.detail, secondary='journal.ambiguous-launch'))

    def test_T7_optional_detail_does_not_control_settlement(self):
        for fault in ('binding', 'malformed', 'probe', 'missing', 'writer', 'unknown'):
            with self.subTest(fault=fault):
                bundle = self.rejected_bundle(fault)
                self.assertEqual(bundle.get('vmFailure'), None if fault == 'unknown' else 'verification.guest-rejected')
                self.assertEqual(bundle['vmDiagnostic'], dict(version=1, guest=None, secondary='journal.ambiguous-launch'))

    def test_host_timeout(self):
        with self.assertRaises(subprocess.TimeoutExpired):
            self.launch(subprocess.TimeoutExpired('boot', 40))

    def test_verifier_rejection_survives_settlement(self):
        self.verifier_rejection(matched=True)

    def test_verifier_wrong_request_cannot_borrow_probe_detail(self):
        self.verifier_rejection(matched=False)

    def verifier_rejection(self, matched):
        code = 'verification.guest-rejected'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'vm.json'
            spec = dict(attempt='test', images=tmp, policy=vm_dispatch.POLICY, revision='base',
                        source={'a.py': ''}, owned=['out'], readOnly=False)
            path.write_text(json.dumps(spec))
            execution = dict(spec, kind='execute', command='pass')
            path.with_suffix('.execution').write_text(json.dumps(execution))
            tree = {'a.py': '', 'out': '', '__pycache__': None, '__pycache__/a.cpython-312.pyc': 'eA=='}
            vm_dispatch.recover(path.with_suffix('.db'), execution, lambda: tree, None)
            resource = dict(vm_request=str(path), acpx_attempt_key='test', agent='agent', node='implement',
                            base_revision='base', read_only=False, operation_id='op', run_id='run',
                            attempt_dir=tmp, run_dir=tmp)
            def reject(_, **request):
                self.assertEqual(request['kind'], 'verify')
                track = guest.Tracker(request)
                track.phase = 'verify'
                signed = request if matched else dict(request, name='other.py')
                frame = guest.error_frame(self.key, json.dumps(signed).encode(), track, TypeError('canary'))
                self.detail = json.loads(frame.split(':', 3)[3])['guest']
                probe = dict(self.detail, kind='check', phase='encode', reason='encode.failed', programBytes=4)
                self.assertTrue(guest.valid_guest_detail(probe))
                path.with_suffix('.debug').write_text(json.dumps(dict(binding=vm_evidence._binding('test'),
                                                                       brokerGuest=probe, checks=[])))
                return self.launch(frame.encode(), request=request)
            def abort(_, current):
                core.write_failure_diagnostics(current, 'cleanup')
                return []
            with patch.object(core, 'wait_for_settled_agent'), patch.object(core, 'abort_acpx_attempt', abort), \
                    patch.object(vm_dispatch, 'prepare'), patch.object(vm_dispatch, 'boot', side_effect=reject) as boot, \
                    self.assertRaises(core.DelegateError) as raised:
                core.settle_runtime_attempt(root, resource)
            boot.assert_called_once()
            self.assertEqual(str(raised.exception), 'VM settlement refused: ' + code)
            self.assertFalse((root / 'runtime-settle.json').exists())
            bundle = json.loads((root / 'failure-op.json').read_text())
            self.assertEqual(bundle.get('vmFailure'), code)
            if matched:
                self.assertEqual(bundle.get('vmDiagnostic'), dict(version=1, guest=self.detail, secondary=None))
            else:
                self.assertNotIn('vmDiagnostic', bundle)
            self.assertEqual(core.vm_failure_category(resource, ValueError(), code, 'VM provider stream failed'),
                             'provider.stream')
            resource['acpx_attempt_key'] = 'another'
            self.assertIsNone(core.vm_failure_category(resource, ValueError(), code, None))

    def test_verify_and_encode_details(self):
        request = {'kind': 'verify'}
        encoded = json.dumps(request).encode()
        for phase in ('verify', 'encode'):
            track = guest.Tracker(request)
            track.phase = phase
            frame = guest.error_frame(self.key, encoded, track, TypeError('canary'))
            with self.assertRaises(ValueError) as caught:
                self.launch(frame.encode(), request=request)
            detail = caught.exception.vm_guest_detail
            self.assertEqual((detail['reason'], detail['programBytes']), (phase + '.failed', None))

    def test_transport(self):
        encoded = json.dumps(self.request).encode()
        def signed(body, prefix=b'WAVE_ERROR:v1:', domain=b'\0WAVE_ERROR:v1\0'):
            tag = hmac.digest(self.key, encoded + domain + body, 'sha256').hex().encode()
            return prefix + tag + b':' + body + b'\n'
        tree = signed(b'{}', b'WAVE_TREE:', b'\0')
        self.assertEqual(self.launch(tree), {})
        track = guest.Tracker(self.request)
        frame = guest.error_frame(self.key, encoded, track, ValueError('canary')).encode() + b'\n'
        body = frame.split(b':', 3)[3].rstrip(b'\n')
        self.assertLessEqual(len(body), 2048)
        self.assertEqual(frame, signed(body))
        self.assertNotIn(b'canary', frame)
        def rejected(stream, **kwargs):
            with self.assertRaises(ValueError) as caught:
                self.launch(stream, **kwargs)
            self.assertIs(type(caught.exception), ValueError)
            self.assertEqual(caught.exception.args, ('guest supervisor rejected execution',))
            return getattr(caught.exception, 'vm_guest_detail', None)
        self.assertEqual(rejected(b'noise\n' + frame), json.loads(body)['guest'])
        self.assertEqual(rejected(signed(body.ljust(2048))), json.loads(body)['guest'])
        self.assertIsNone(rejected(frame, stopped=b'VZ_STOPPED false\n'))
        self.assertIsNone(rejected(frame, key=b'y' * 32))
        self.assertIsNone(rejected(frame, request=dict(self.request, command='different')))
        for bad in [frame + frame, tree + frame, frame + tree, b'WAVE_ERROR:ValueError\n',
                    frame.replace(b':v1:', b':v2:'), signed(b'{'), signed(b'{"version":1,' + body[1:]),
                    signed(body.ljust(2049)), signed(body, domain=b'\0'), signed(b'[' * 1000 + b']' * 1000),
                    signed(body.replace(b'"kind":', b'"kind":"verify","kind":')),
                    signed(body.replace(b'"version":1', b'"version":true')),
                    signed(body.replace(b'"version":1', b'"version":2')),
                    signed(body.replace(b'"execute"', b'"check"')),
                    signed(body.replace(b'"programBytes":9', b'"programBytes":8')),
                    signed(b'{"secondary":null,' + body[1:])]:
            self.assertIsNone(rejected(bad))


if __name__ == '__main__':
    unittest.main()
