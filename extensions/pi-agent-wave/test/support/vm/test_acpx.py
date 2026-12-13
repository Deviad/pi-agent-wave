"""Opt-in guest worker rehearsal with a synthetic ACP responder, no provider."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from transfer import boot, rehearsal


@unittest.skipUnless(os.environ.get('WAVE_TEST_RUNTIME_DIR'), 'requires verified Linux runtime')
class Worker(unittest.TestCase):
    def test_worker(self):
        images = Path(os.environ['WAVE_TEST_IMAGE_DIR'])
        with tempfile.TemporaryDirectory() as tmp, rehearsal(images, runtime=Path(os.environ['WAVE_TEST_RUNTIME_DIR'])) as run:
            args = ({'screen.py': 'old', 'module.py': 'value = 42\n'},
                    'import sys; sys.dont_write_bytecode=False; import module, runpy; runpy.run_path("/worker.py")', Path(tmp) / 'attempt.db')
            calls = []

            def admit(root, **request):
                calls.append(request['kind'])
                if calls == ['execute', 'verify']:
                    raise TimeoutError('verifier unavailable before launch')
                return boot(root, **request)

            with patch('transfer.boot', side_effect=admit):
                result = run(*args)
                self.assertEqual(run(*args), result)
            self.assertEqual(calls, ['execute', 'verify', 'verify'])
            self.assertEqual(result['owned'], {'screen.py': 'ACP edit'})
            self.assertEqual([item['source'] for item in result['excluded']], ['module.py'])
            self.assertEqual(run(*args), result)


if __name__ == '__main__':
    unittest.main()
