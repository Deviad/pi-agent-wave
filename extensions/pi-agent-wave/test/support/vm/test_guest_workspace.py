import hashlib
from pathlib import Path
import sys
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.guest_workspace import GuestWorkspace


class WorkspaceTest(unittest.TestCase):
    def setUp(self):
        self.spec = dict(attempt='first', graphNode='implement', workflow={'graph': 'build'},
                         readOnly=False, owned=['app'], protected=['app/script'],
                         source={'app/code': 'before', 'app/script': 'before'})
        self.digest = hashlib.sha256(b'before').hexdigest()
        self.edit = [{'old': 'before', 'new': 'after'}]
        self.authorize = Mock()
        self.boot = Mock(return_value=dict(status=1, output='failed', tree={'app/code': 'foreign'}))
        self.ws = GuestWorkspace(self.spec, self.authorize, self.boot)

    def test_isolation_and_failed_command(self):
        self.ws.edit('app/code', self.digest, self.edit)
        with self.assertRaises(ValueError):
            self.ws.edit('app/code', self.digest, self.edit)
        result = self.ws.run(['python3', '-V'], '.', 1000)
        self.assertEqual(result, {'status': 1, 'output': 'failed'})
        request, = self.boot.call_args.args
        self.assertEqual(request['kind'], 'check')
        self.assertEqual(request['source']['app/code'], 'after')
        request['source']['app/code'] = 'contaminated'
        self.assertEqual(self.ws.read('app/code')['text'], 'after')
        other = GuestWorkspace(dict(self.spec, attempt='next'), self.authorize, self.boot)
        self.assertEqual(other.read('app/code')['text'], 'before')
        self.assertEqual(self.ws.seal(), {'app/code': 'after'})
        with self.assertRaises(ValueError):
            self.ws.run(['python3'], '.', 1000)
        self.boot.assert_called_once()

    def test_denials_and_revocation(self):
        for change in (dict(readOnly=True), dict(graphNode='review'), dict(network=True),
                       dict(workflow={'graph': 'research'}), dict(adaptive={}), dict(evidenceOnly=True)):
            with self.assertRaises(ValueError):
                GuestWorkspace(dict(self.spec, **change), self.authorize, self.boot)
        with self.assertRaises(ValueError):
            self.ws.edit('app/script', self.digest, self.edit)
        self.authorize.side_effect = ValueError('revoked')
        with self.assertRaisesRegex(ValueError, 'revoked'):
            self.ws.run(['python3'], '.', 1000)
        self.boot.assert_not_called()

    def test_abort_during_check_suppresses_result(self):
        started, release = threading.Event(), threading.Event()
        def delayed(request):
            started.set()
            release.wait(5)
            return dict(status=0, output='late')
        self.boot.side_effect = delayed
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.ws.run, ['python3'], '.', 1000)
            self.assertTrue(started.wait(3))
            self.ws.abort()
            release.set()
            with self.assertRaises(ValueError):
                future.result(timeout=3)
        with self.assertRaises(ValueError):
            self.ws.read('app/code')

    def test_abort_during_authorization(self):
        for phase in ('run', 'observe', 'seal'):
            with self.subTest(phase=phase), ThreadPoolExecutor(1) as pool:
                entered, release = threading.Event(), threading.Event()
                def authorize(attempt, method):
                    if method == phase:
                        entered.set()
                        release.wait(5)
                boot = Mock(return_value=dict(status=0, output='late'))
                ws = GuestWorkspace(self.spec, authorize, boot)
                ws.edit('app/code', self.digest, self.edit)
                future = pool.submit(ws.seal) if phase == 'seal' else pool.submit(ws.run, ['python3'], '.', 1000)
                self.assertTrue(entered.wait(3))
                ws.abort()
                release.set()
                with self.assertRaisesRegex(ValueError, 'workspace closed'):
                    future.result(timeout=3)
                self.assertEqual(boot.call_count, int(phase == 'observe'))

    def test_serialized_compare_and_swap(self):
        def edit(_):
            try:
                self.ws.edit('app/code', self.digest, self.edit)
                return True
            except ValueError:
                return False
        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(pool.map(edit, range(2)), [True, False])


if __name__ == '__main__':
    unittest.main()
