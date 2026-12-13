"""Opt-in, synthetic, offline Apple silicon VM tests. Run directly, never during discovery."""
import hmac
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'lib'))
from vm.transfer import decode, rehearsal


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


if __name__ == '__main__':
    unittest.main()
