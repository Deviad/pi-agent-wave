"""M03: page a retained observation without another guest execution."""
import base64
import json
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.output_reader import OutputReader


def stream(head=b'', tail=b'', omitted=0, binary=False):
    return dict(head=base64.b64encode(head).decode(), tail=base64.b64encode(tail).decode(),
                omitted=omitted, binary=binary)


def request(handle, cursor=None, name='stdout', key='one'):
    return dict(version=2, id=key, handle=handle, stream=name, cursor=cursor)


class OutputReaderTest(unittest.TestCase):
    def setUp(self):
        self.deadline = time.monotonic() + 60
        self.reader = OutputReader('attempt', self.deadline, lambda s: s.replace('SECRET', '[hidden]'))

    def retain(self, out, err=None):
        return self.reader.retain(dict(stdout=out, stderr=err or stream()))['handle']

    def test_complete_unicode_and_escaped_pages(self):
        raw = b'HEAD' + b'x' * 4091 + '🌍'.encode() + b'MIDDLE' + b'"\n' * 2000 + b'TAIL'
        handle = self.retain(stream(raw[:4096], raw[4096:]))
        cursor = None
        chunks = []
        for i in range(10):
            reply = self.reader.invoke(request(handle, cursor, key=str(i)))
            self.assertEqual(reply['kind'], 'ok')
            page = reply['data']
            text = page['text']
            self.assertEqual(page['returnedBytes'], len(text.encode()))
            self.assertLessEqual(len(json.dumps(text, ensure_ascii=False).encode()) - 2, 4096)
            chunks.append(text)
            cursor = page['nextCursor']
            self.assertEqual(page['complete'], cursor is None)
            if cursor is None:
                break
        self.assertIsNone(cursor)
        self.assertEqual(''.join(chunks).encode(), raw)
        self.assertTrue(self.reader.invoke(request(handle, name='stderr', key='empty'))['data']['complete'])

    def test_gap_is_not_a_join(self):
        handle = self.retain(stream(), stream(b'HEAD', b'TAIL', 123))
        first = self.reader.invoke(request(handle, name='stderr'))
        self.assertEqual(first['kind'], 'partial')
        self.assertEqual(first['data']['text'], 'HEAD')
        self.assertEqual(first['remaining']['outputBytes'], 4)
        last = self.reader.invoke(request(handle, first['data']['nextCursor'], 'stderr', 'two'))['data']
        self.assertEqual(last['text'], 'TAIL')
        self.assertEqual(last['omittedBytes'], 123)
        self.assertFalse(last['complete'])
        self.assertIsNone(last['nextCursor'])

    def test_clean_before_paging_and_join_before_clean(self):
        handle = self.retain(stream(b'x' * 4094 + b'SEC', b'RET\x1b[31m!\x07'))
        page = self.reader.invoke(request(handle))['data']
        tail = self.reader.invoke(request(handle, page['nextCursor'], key='two'))['data']
        self.assertEqual(page['text'] + tail['text'], 'x' * 4094 + '[hidden]!')

    def test_binary_is_metadata_only(self):
        for i, out in enumerate([stream(b'private', binary=True), stream(b'private\0'), stream(b'private\xff')]):
            data = self.reader.invoke(request(self.retain(out), key=str(i)))['data']
            self.assertTrue(data['binary'])
            self.assertNotIn('text', data)
            self.assertFalse(data['complete'])
            self.assertIsNone(data['nextCursor'])

    def test_bindings_replay_and_expiry(self):
        out = stream(b'A' * 32768, b'B' * 32768)
        handle = self.retain(out, out)
        args = request(handle)
        first = self.reader.invoke(args)
        cursor = first['data']['nextCursor']
        first['data'].clear()
        self.assertEqual(self.reader.invoke(args)['data']['nextCursor'], cursor)
        self.assertEqual(self.reader.invoke(request(handle, cursor))['code'], 'request_conflict')
        for other, name, token in [(self.retain(out), 'stdout', cursor), (handle, 'stderr', cursor),
                                   (handle, 'stdout', 'forged')]:
            reply = self.reader.invoke(request(other, token, name, 'new'))
            self.assertEqual(reply['code'], 'stale_cursor')
        foreign = OutputReader('other', self.deadline, str)
        self.assertEqual(foreign.invoke(args)['kind'], 'blocked')
        with patch('time.monotonic', return_value=self.deadline):
            for params in [args, request(handle, cursor, key='expired')]:
                self.assertEqual(self.reader.invoke(params)['code'], 'output_expired')

    def test_strict_shapes_and_limits(self):
        for bad in [None, stream(omitted=True), stream(omitted=-1), stream(binary=0),
                    dict(stream(), head='!'), dict(stream(), extra=1), stream(b'x' * 65536, b'y')]:
            with self.assertRaises(ValueError):
                self.reader.retain(dict(stdout=bad, stderr=stream()))
        args = request(self.retain(stream()))
        for change in [dict(version=True), dict(version=1), dict(extra=True), dict(stream='other'),
                       dict(cursor=1), dict(id=''), dict(handle=[]), dict(id='x' * 129)]:
            self.assertEqual(self.reader.invoke(dict(args, **change))['kind'], 'blocked')


if __name__ == '__main__':
    unittest.main()
