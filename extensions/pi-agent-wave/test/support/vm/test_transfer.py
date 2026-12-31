"""Opt-in, synthetic, offline Apple silicon VM tests. Run directly, never during discovery."""
import base64
import hmac
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'lib'))
from vm import transfer
from vm.guest import ERROR_DOMAIN, Tracker, error_frame
from vm.transfer import decode, rehearsal, verified_error


class Transport(unittest.TestCase):
    def test_refuse_ambiguous_frames(self):
        frame = b'WAVE_TREE:{}\n'
        for stopped, stream in [(b'', frame), (b'VZ_STOPPED true\n', frame * 2),
                                (b'VZ_STOPPED true\n', b'WAVE_TREE:{')]:
            with self.assertRaises(ValueError):
                decode(stopped, stream, bytes(32), b'request')

    def test_authenticate_before_parsing(self):
        key = os.urandom(32)
        request = b'request'
        tag = hmac.digest(key, request + b'\0{}', 'sha256').hex().encode()
        frame = b'WAVE_TREE:' + tag + b':{}\n'
        stopped = b'VZ_STOPPED true\n'
        self.assertEqual(decode(stopped, frame, key, request), {})
        for stream, secret, body in [(frame, os.urandom(32), request), (frame, key, b'other'),
                                     (frame.replace(b'{}', b'[]'), key, request), (frame * 2, key, request),
                                     (b'WAVE_TREE:{}\n', key, request)]:
            with self.assertRaises(ValueError):
                decode(stopped, stream, secret, body)
        with self.assertRaises(ValueError):
            decode(b'', frame, key, request)

    @unittest.skipUnless(os.environ.get('WAVE_TEST_IMAGE_DIR'), 'requires verified local image files')
    def test_roundtrip(self):
        with rehearsal(Path(os.environ['WAVE_TEST_IMAGE_DIR'])) as run:
            baseline = {'screen.py': 'old', 'pkg/module.py': 'x = 1\n'}
            with tempfile.TemporaryDirectory() as tmp:
                sentinel = Path(tmp) / 'screen.py'
                sentinel.write_bytes(b'host-only')
                with self.assertRaisesRegex(ValueError, 'missing baseline entry'):
                    run(baseline, '''import os, shutil
assert os.getuid() == 65534 and os.getcwd() == '/workspace'
assert os.environ['HOME'] == '/scratch' and not os.access('/', os.W_OK)
assert not os.path.exists('/Users')
shutil.rmtree('pkg')
os.unlink('screen.py')
assert not os.listdir('.')''')
                self.assertEqual(sentinel.read_bytes(), b'host-only')
            ordinary = run(baseline, "import pkg.module; open('screen.py','w').write('edit')")
            self.assertEqual(ordinary, {'owned': {'screen.py': 'edit'}, 'excluded': []})
            multi = run(baseline, '''import sys; sys.dont_write_bytecode = False
import os, pkg.module
os.mkdir('feature')
open('feature/new.py','w').write('new')
open('screen.py','w').write('edit')''', owned=('screen.py', 'feature'))
            self.assertEqual(multi['owned'], {'screen.py': 'edit', 'feature/new.py': 'new'})
            self.assertEqual(len(multi['excluded']), 1)
            with self.assertRaises(ValueError):
                run(baseline, "import sys; sys.dont_write_bytecode=False; import pkg.module; open('pkg/__pycache__/other','w').write('hidden'); open('screen.py','w').write('edit')",
                    owned=('screen.py', 'pkg'))
            edited = run(baseline, '''import os
assert os.getuid() != 0 and not os.access('/dev/hvc0', os.W_OK)
assert not os.path.exists('/Users') and not os.path.exists('/wave-key')
open('screen.py','w').write('edited')
import sys; sys.dont_write_bytecode = False
import pkg.module
print('WAVE_TREE:{}')
''')
            self.assertEqual(edited['owned'], {'screen.py': 'edited'})
            self.assertEqual([p['source'] for p in edited['excluded']], ['pkg/module.py'])
            self.assertEqual(baseline['screen.py'], 'old')
            with self.assertRaisesRegex(ValueError, 'missing owned edit'):
                run(baseline, 'import pkg.module')
            with self.assertRaisesRegex(ValueError, 'unsupported cache change'):
                run({**baseline, '__pycache__/tracked.pyc': 'before'},
                    "open('screen.py','w').write('edited'); open('__pycache__/tracked.pyc','w').write('other')")
            for command in ["import pkg.module; open('pkg/module.py','w').write('other')", "import os; os.symlink('screen.py','link')",
                            "import os; os.unlink('screen.py')", "import os; os.chmod('pkg/module.py', 0o755)",
                            "import os; os.chmod('pkg', 0o777)", "import os; os.chmod('.', 0o777)", "raise RuntimeError()",
                            "import pkg.module; open(pkg.module.__cached__,'ab').write(b'x')",
                            "import pkg.module; open('pkg/__pycache__/hidden','w').write('other')"]:
                with self.subTest(command=command), self.assertRaises(ValueError):
                    run(baseline, "import sys; sys.dont_write_bytecode=False; open('screen.py','w').write('edited')\n" + command)

    def test_error_frame_key_request_kind_and_program_binding(self):
        key = os.urandom(32)
        request = {'kind': 'check', 'source': {}, 'command': 'print(1)'}
        encoded = json.dumps(request).encode()
        track = Tracker(request)
        line = error_frame(key, encoded, track, ValueError('bad')).splitlines()[-1].encode('ascii')
        detail = verified_error(line, key, encoded, request)
        self.assertIsNotNone(detail)
        self.assertEqual(detail['kind'], 'check')

        # Replay across keys, across serialized requests, or against a different kind/program yields no detail.
        self.assertIsNone(verified_error(line, os.urandom(32), encoded, request))
        other_encoded = json.dumps({'kind': 'check', 'source': {}, 'command': 'print(2)'}).encode()
        self.assertIsNone(verified_error(line, key, other_encoded, request))
        self.assertIsNone(verified_error(line, key, encoded, dict(request, kind='execute')))
        self.assertIsNone(verified_error(line, key, encoded, dict(request, command='print(12345)')))
        self.assertIsNone(verified_error(line + b'extra', key, encoded, request))

        # Cross-request replay from a differently keyed line is also rejected.
        encoded_b = json.dumps(dict(request, command='print(9)')).encode()
        track_b = Tracker(dict(request, command='print(9)'))
        line_b = error_frame(key, encoded_b, track_b, ValueError('other')).splitlines()[-1].encode('ascii')
        self.assertIsNone(verified_error(line_b, key, encoded, request))
        self.assertIsNotNone(verified_error(line_b, key, encoded_b, dict(request, command='print(9)')))

    def test_launch_network_policy_expired_deadline_and_verified_error_only(self):
        with tempfile.TemporaryDirectory(prefix='wave-launch-mock-') as tmp:
            root = Path(tmp)
            (root / 'ram').mkdir()
            (root / 'ram' / 'init').write_bytes(b'init')
            key = os.urandom(32)
            captured = []

            def fake_run(argv, **kwargs):
                captured.append((list(argv), kwargs))
                if len(captured) % 2 == 1:  # cpio
                    return type('R', (), {'stdout': b'', 'stderr': b''})()
                # boot: return a validly authenticated empty tree frame
                req = (root / 'ram' / 'wave-fixture').read_bytes()
                body = b'{"owned":{},"excluded":[]}'
                tag = hmac.digest(key, req + b'\0' + body, 'sha256').hex().encode()
                return type('R', (), {'stdout': b'VZ_STOPPED true\n',
                                      'stderr': b'WAVE_TREE:' + tag + b':' + body + b'\n'})()

            # 1. network=True on kind=verify NEVER enables --nat or bootTime.
            with patch.object(transfer.subprocess, 'run', side_effect=fake_run):
                captured.clear()
                transfer.launch(root, key, {'kind': 'verify', 'name': 'x', 'source': 'pass', 'cache': 'x.pyc', 'payload': '',
                                            'network': True})
                boot_argv = captured[1][0]
                self.assertNotIn('--nat', boot_argv)
                self.assertNotIn('bootTime', json.loads((root / 'ram' / 'wave-fixture').read_text()))

            # 2. network=True on kind=check enables --nat, bootTime and bounded online timeout.
            with patch.object(transfer.subprocess, 'run', side_effect=fake_run):
                captured.clear()
                deadline = time.monotonic_ns() + 200_000_000_000
                transfer.launch(root, key, {'kind': 'check', 'command': 'true', 'source': {}, 'network': True},
                                work_deadline=deadline)
                self.assertIn('--nat', captured[1][0])
                self.assertIn('bootTime', json.loads((root / 'ram' / 'wave-fixture').read_text()))
                self.assertLessEqual(captured[1][1]['timeout'], 160)
                self.assertGreater(captured[1][1]['timeout'], 150)

            # 3. Expired work_deadline refuses before any subprocess is spawned (no VM started).
            with patch.object(transfer.subprocess, 'run', side_effect=fake_run) as run_mock:
                run_mock.reset_mock()
                with self.assertRaisesRegex(ValueError, 'adaptive_parent_time'):
                    transfer.launch(root, key, {'kind': 'execute', 'command': 'true', 'source': {}},
                                    work_deadline=time.monotonic_ns() - 1)
                run_mock.assert_not_called()

            # 4. Authenticated guest error attaches vm_guest_detail ONLY with clean VZ_STOPPED true proof.
            err_req = {'kind': 'check', 'command': 'raise SystemExit(1)', 'source': {}}
            err_encoded = json.dumps(err_req).encode()
            t = Tracker(err_req)
            t.phase, t.reason, t.timeout = 'wait', 'wait.timeout', 1000
            err_line = error_frame(key, json.dumps(err_req).encode(), t, subprocess.TimeoutExpired(cmd='x', timeout=1)).splitlines()[-1]

            def error_run(argv, **kwargs):
                if len(argv) and str(argv[0]).endswith('boot'):
                    return type('R', (), {'stdout': b'VZ_STOPPED true\n', 'stderr': err_line.encode('ascii') + b'\n'})()
                return type('R', (), {'stdout': b'', 'stderr': b''})()

            with patch.object(transfer.subprocess, 'run', side_effect=error_run):
                with self.assertRaises(ValueError) as caught:
                    transfer.launch(root, key, dict(err_req))
                self.assertTrue(hasattr(caught.exception, 'vm_guest_detail'))
                self.assertEqual(caught.exception.vm_guest_detail['reason'], 'wait.timeout')

            # 5. Same signed error WITHOUT clean shutdown marker attaches NO detail (ambiguous boot is untrusted).
            def ambiguous_run(argv, **kwargs):
                if len(argv) and str(argv[0]).endswith('boot'):
                    return type('R', (), {'stdout': b'', 'stderr': err_line.encode('ascii') + b'\n'})()
                return type('R', (), {'stdout': b'', 'stderr': b''})()

            with patch.object(transfer.subprocess, 'run', side_effect=ambiguous_run):
                with self.assertRaises(ValueError) as caught:
                    transfer.launch(root, key, dict(err_req))
                self.assertFalse(hasattr(caught.exception, 'vm_guest_detail'))


if __name__ == '__main__':
    unittest.main()
