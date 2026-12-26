import base64
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.guest_workspace import GuestWorkspace
from capabilities.workspace_recovery import retain, recover


class Recovery(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = Path(root.name) / 'sealed'
        self.base = dict(attempt='a', revision='original', inputs={}, source={}, owned=['file'],
                         graphNode='implement', workflow=dict(graph='build'), readOnly=False)
        self.required = [dict(argv=['python3', '-V'], cwd='.', timeoutMs=1000)]
        self.boot = Mock(return_value=dict(status=0, tree={'file': base64.b64encode(b'ok').decode()}))
        ws = GuestWorkspace(self.base, Mock(), self.boot)
        ws.edit('file', 'absent', [dict(old='', new='ok')])
        self.pin = retain(self.path, self.base, self.required, ws)
        self.boot.assert_not_called()
        self.next = dict(self.base, attempt='b')
        self.source = Mock(return_value='a')

    def resume(self):
        return recover(self.path, self.next, self.required, self.pin, self.source, Mock(), self.boot)

    def test_only_new_attempt_reconstructs(self):
        ws = self.resume()
        self.assertEqual(ws.read('file')['text'], 'ok')
        self.assertEqual(ws.seal(), {'file': 'ok'})
        self.boot.assert_called_once()
        self.assertEqual(self.boot.call_args.args[0]['attempt'], 'b')
        self.source.assert_called_with('b')

    def test_no_retry_foreign_or_replaced_pin(self):
        for previous in (None, 'b', 'foreign'):
            self.source.return_value = previous
            with self.assertRaises(ValueError):
                self.resume()
        self.source.return_value = 'a'
        self.next['revision'] = 'moved'
        with self.assertRaises(ValueError):
            self.resume()
        self.next['revision'] = 'original'
        self.pin = '0' * 64
        with self.assertRaises(ValueError):
            self.resume()
        self.boot.assert_not_called()

    def test_recheck_after_boot(self):
        self.source.side_effect = lambda _: None if self.boot.called else 'a'
        with self.assertRaises(ValueError):
            self.resume()
        self.boot.assert_called_once()

    def test_interrupted_record_blocks_boot(self):
        (self.path / 'pending').write_bytes(b'')
        with self.assertRaises(ValueError):
            self.resume()
        self.boot.assert_not_called()
