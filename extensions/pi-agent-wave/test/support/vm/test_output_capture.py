"""Synthetic pipes only: no guest setup, payload, inventory or boot."""
import base64
import os
import subprocess
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'lib/vm'))
import guest

HALF = 32 * 1024


def pipe(data):
    read, write = os.pipe()

    def send():
        with os.fdopen(write, 'wb') as stream:
            stream.write(data)

    writer = threading.Thread(target=send, daemon=True)
    writer.start()
    return os.fdopen(read, 'rb'), writer


def capture(stdout, stderr=b'', *, separate=True, kind='check'):
    request = {'kind': kind, 'command': '', 'diagnostics': True}
    if separate:
        request['readableInputs'] = {'sample': {}}
    split = separate and kind == 'check'
    child = Mock(stderr=None)
    child.stdout, writer = pipe(stdout)
    writers = [writer]
    if split:
        child.stderr, writer = pipe(stderr)
        writers.append(writer)

    def wait(timeout):
        for thread in writers:
            thread.join(3)
            if thread.is_alive():
                raise AssertionError('pipe blocked before child exit')
        return 7

    child.wait.side_effect = wait
    with patch.object(guest, 'setup'), patch.object(guest, 'inventory'), \
            patch.object(guest.subprocess, 'Popen', return_value=child) as spawn:
        result = guest.execute(request, guest.Tracker(request), lambda: None)
    return result, spawn.call_args.kwargs['stderr']


def expected(head, tail=b'', omitted=0, binary=False):
    return dict(head=base64.b64encode(head).decode(), tail=base64.b64encode(tail).decode(),
                omitted=omitted, binary=binary)


class OutputCapture(unittest.TestCase):
    def test_drains_both_streams_through_eof(self):
        out = b'HEAD' + b'x' * 400000 + b'TAIL'
        err = b'first' + b'y' * 500000 + b'last'
        result, mode = capture(out, err)
        self.assertEqual(mode, subprocess.PIPE)
        self.assertEqual(set(result), {'tree', 'status', 'output', 'streams'})
        self.assertEqual((result['tree'], result['status']), ({}, 7))
        self.assertLessEqual(len(result['output'].encode()), 4096)
        self.assertEqual(result['streams'], {
            key: expected(raw[:HALF], raw[-HALF:], len(raw) - 2 * HALF)
            for key, raw in [('stdout', out), ('stderr', err)]})

    def test_utf8_split_across_reads_and_both_retention_edges(self):
        head = b'a' * (HALF - 1)
        tail = b'b' * (HALF - 2)
        euro = '€'.encode()
        result, _ = capture(head + euro + b'z' * 50 + euro + tail, head + euro)
        self.assertEqual(result['streams']['stdout'], expected(head, tail, 56))
        self.assertEqual(result['streams']['stderr'], expected(head, euro))

    def test_binary_in_omitted_bytes_and_incomplete_final_sequence(self):
        block = b'a' * HALF
        for marker in (b'\0', b'\xff'):
            with self.subTest(marker=marker):
                result, _ = capture(block + marker + block, b'\xe2')
                self.assertEqual(result['streams']['stdout'], expected(block, block, 1, True))
                self.assertEqual(result['streams']['stderr'], expected(b'\xe2', binary=True))

    def test_empty_and_exact_limit(self):
        block = b'a' * HALF
        result, _ = capture(b'', block * 2)
        self.assertEqual(result['streams'], {'stdout': expected(b''), 'stderr': expected(block, block)})

    def test_legacy_and_debug_still_merge(self):
        result, mode = capture(b'x' * 5000, separate=False)
        self.assertEqual(mode, subprocess.STDOUT)
        self.assertEqual(result, {'tree': {}, 'status': 7, 'output': 'x' * 4096})
        result, mode = capture(b'x' * 70000, kind='execute')
        self.assertEqual(mode, subprocess.STDOUT)
        self.assertEqual(result, [7, 'x' * 65537, {}])


if __name__ == '__main__':
    unittest.main()
