"""Opt-in offline VM check; no provider and no checkout mount."""
import hashlib
import os
from pathlib import Path
import sys
import tempfile
import unittest

package = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(package / 'scripts'), str(package / 'lib')]
from capabilities.guest_workspace import GuestWorkspace
from capabilities.workspace_recovery import recover, retain
from capabilities.checkpoint_verifier import CheckpointVerifier
from adaptive.checkpoint_store import digest
from vm.transfer import prepare, boot


@unittest.skipUnless(os.environ.get('WAVE_TEST_IMAGE_DIR'), 'requires verified local image files')
class WorkspaceBoot(unittest.TestCase):
    def test_replacement_rechecks_retained_edit_in_clean_guest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prepare(root, Path(os.environ['WAVE_TEST_IMAGE_DIR']))
            spec = dict(attempt='first', revision='fixture-revision', inputs={}, graphNode='implement',
                        workflow={'graph': 'build'}, readOnly=False, owned=['app'], source={'app/code': 'before'})
            required = [dict(argv=['python3', '-c', "assert open('code').read() == 'after'"],
                             cwd='app', timeoutMs=10000)]
            workspace = GuestWorkspace(spec, lambda *_: None, lambda _: self.fail('unexpected execution'))
            workspace.edit('app/code', hashlib.sha256(b'before').hexdigest(), [{'old': 'before', 'new': 'after'}])
            path = root / 'journal'
            pin = retain(path, spec, required, workspace)
            # Graph eligibility is supplied here; this case proves guest verification, not registration.
            restored = recover(path, dict(spec, attempt='replacement'), required, pin,
                               lambda key: 'first' if key == 'replacement' else None,
                               lambda key, _: self.assertEqual(key, 'replacement'), lambda request: boot(root, **request))
            self.assertEqual(restored.read('app/code')['text'], 'after')
            self.assertEqual(spec['source']['app/code'], 'before')

    def test_command_writes_disappear_and_background_child_is_reaped(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prepare(root, Path(os.environ['WAVE_TEST_IMAGE_DIR']))
            spec = dict(attempt='fixture', revision='fixture-revision', inputs={}, graphNode='implement', workflow={'graph': 'build'},
                        readOnly=False, owned=['app'], source={'app/code': 'before'})
            # A detached descendant holds the output pipe open until PID 1 reaps it.
            script = '''import os, subprocess, sys
assert os.getuid() == 65534 and os.getcwd() == '/workspace/app'
assert open('code').read() == 'after'
open('code', 'w').write('temporary')
subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], start_new_session=True)
sys.exit(7)'''
            spec['source']['app/test.py'] = script
            ws = GuestWorkspace(spec, lambda attempt, method: None, lambda request: boot(root, **request))
            ws.edit('app/code', hashlib.sha256(b'before').hexdigest(), [{'old': 'before', 'new': 'after'}])
            result = ws.run(['python3', 'test.py'], 'app', 10000)
            self.assertEqual(result['status'], 7, result)
            self.assertEqual(ws.read('app/code')['text'], 'after')
            expired = ws.run(['python3', '-c', 'import time; time.sleep(120)'], '.', 250)
            self.assertEqual(expired['status'], 124, expired)
            result = ws.run(['python3', '-c', "print(open('app/code').read())"], '.', 10000)
            self.assertEqual(result, {'output': 'after\n', 'status': 0})
            delta = ws.seal()
            required = [dict(argv=['python3', '-c', "assert open('code').read() == 'after'"], cwd='app', timeoutMs=10000)]
            verifier = CheckpointVerifier(spec, required, lambda request: boot(root, **request))
            manifest = verifier.seal(delta)
            pin = digest(manifest)
            proof = verifier.verify(manifest, delta, pin)
            self.assertEqual(proof['checks'][0]['status'], 0)
            with self.assertRaises(ValueError):
                verifier.verify(manifest, dict(delta, foreign='bad'), pin)


if __name__ == '__main__':
    unittest.main()
