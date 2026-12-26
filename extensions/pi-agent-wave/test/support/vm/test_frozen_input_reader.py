"""Offline broker contract: no guest launch, check or host input path."""
import base64
import hashlib
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.frozen_input_reader import FrozenInputReader


def freeze(**files):
    return {
        'attempt': 'attempt-a',
        'inputs': {k: base64.b64encode(v).decode() for k, v in files.items()},
        'readableInputs': {k: {'bytes': len(v), 'sha256': hashlib.sha256(v).hexdigest()}
                           for k, v in files.items()},
    }


def request(**changes):
    return {'version': 2, 'id': 'first', 'key': 'example', 'cursor': None, 'maxBytes': 8192, **changes}


class FrozenInputReaderTest(unittest.TestCase):
    def blocked(self, reply, code):
        self.assertEqual(reply['kind'], 'blocked')
        self.assertEqual(reply['code'], code)
        self.assertTrue(reply['safeDetail'] and reply['nextStep'])
        self.assertNotIn('data', reply)

    def test_m01_exact_pages(self):
        files = {key: b'x' * 8191 + '🌍'.encode() + b'y' * (size - 8195)
                 for key, size in [('previous.py', 18208), ('performance.md', 35485)]}
        spec = freeze(**files)
        spec['checks'] = 6
        before = deepcopy(spec)
        reader = FrozenInputReader(spec)
        self.assertCountEqual(reader.inventory(), [dict(key=k, mediaType='text/plain', **v)
                                                   for k, v in spec['readableInputs'].items()])
        remaining = 128 * 1024
        for key, source in files.items():
            cursor = None
            output = bytearray()
            while True:
                args = request(key=key, id=f'{key}-{len(output)}', cursor=cursor)
                reply = reader.invoke(args)
                self.assertEqual((reply['version'], reply['id'], reply['kind']), (2, args['id'], 'ok'))
                page = reply['data']
                raw = page['text'].encode()
                self.assertTrue(0 < len(raw) <= 8192)
                self.assertEqual(page['returnedBytes'], len(raw))
                if not output:
                    self.assertEqual(len(raw), 8191)
                output.extend(raw)
                remaining -= len(raw)
                self.assertEqual(reply['remaining'], {'readBytes': remaining})
                cursor = page['nextCursor']
                self.assertEqual(page['complete'], cursor is None)
                if cursor is None:
                    break
            self.assertEqual(output, source)
            self.assertEqual(hashlib.sha256(output).hexdigest(), spec['readableInputs'][key]['sha256'])
        self.assertEqual(spec, before)

    def test_m02_visibility_and_legacy(self):
        spec = freeze(example=b'public', private=b'secret')
        del spec['readableInputs']['private']
        with patch('builtins.open', side_effect=AssertionError), patch('io.open', side_effect=AssertionError):
            reader = FrozenInputReader(spec)
            self.assertEqual([x['key'] for x in reader.inventory()], ['example'])
            for key in ['private', '../example', '/inputs/example', 'missing']:
                self.blocked(reader.invoke(request(key=key)), 'input_not_visible')
            self.blocked(reader.invoke(request(version=1)), 'unsupported_version')
            del spec['readableInputs']
            legacy = FrozenInputReader(spec)
            self.assertEqual(legacy.inventory(), [])
            self.blocked(legacy.invoke(request()), 'input_not_visible')

    def test_m02_invalid_freezes(self):
        for raw in [b'\xff', b'a\0b', b'valid']:
            spec = freeze(example=raw)
            if raw == b'valid':
                spec['inputs']['example'] = freeze(example=b'other')['inputs']['example']
            self.assertEqual(FrozenInputReader(spec).inventory(), [])
            self.blocked(FrozenInputReader(spec).invoke(request()), 'input_not_visible')
        spec = freeze(example=b'a')
        for size in [True, 2]:
            spec['readableInputs']['example']['bytes'] = size
            self.assertEqual(FrozenInputReader(spec).inventory(), [])
        spec['inputs']['example'] = '!!!'
        self.assertEqual(FrozenInputReader(spec).inventory(), [])

    def test_m02_cursor_binding(self):
        spec = freeze(example=b'abc', other=b'abc')
        reader = FrozenInputReader(spec)
        cursor = reader.invoke(request(maxBytes=1))['data']['nextCursor']
        self.assertIsInstance(cursor, str)
        for target, key, token in [(reader, 'other', cursor), (reader, 'example', cursor + 'x'),
                                   (FrozenInputReader(dict(spec, attempt='b')), 'example', cursor)]:
            self.blocked(target.invoke(request(id='page', key=key, cursor=token)), 'stale_cursor')

    def test_replay_conflict_and_reauthorization(self):
        for field in ['inputs', 'readableInputs']:
            spec = freeze(example=b'abc')
            reader = FrozenInputReader(spec)
            first = reader.invoke(request())
            first['data']['text'] = 'edited'
            reader.invoke(request(id='second'))
            replay = reader.invoke(request())
            self.assertEqual(replay['data']['text'], 'abc')
            self.assertEqual(replay['remaining']['readBytes'], 131072 - 3)
            self.assertEqual(reader.remaining_bytes, 131072 - 6)
            self.blocked(reader.invoke(request(maxBytes=2)), 'request_conflict')
            spec[field].clear()
            self.blocked(reader.invoke(request()), 'input_not_visible')
            self.assertEqual(reader.inventory(), [])

    def test_strict_schema(self):
        reader = FrozenInputReader(freeze(example=b'abc'))
        for args in [None, {}, request(extra=True), request(version=2.0), request(id=''),
                     request(id='x' * 5000), request(key=[]), request(cursor=False),
                     request(maxBytes=True), request(maxBytes=8193), request(maxBytes=0),
                     {k: v for k, v in request().items() if k != 'cursor'}]:
            self.blocked(reader.invoke(args), 'invalid_request')
        self.assertEqual(reader.remaining_bytes, 131072)

    def test_allowance_and_small_pages(self):
        reader = FrozenInputReader(freeze(example='🌍'.encode() * 2048, empty=b''))
        self.blocked(reader.invoke(request(maxBytes=3)), 'budget_exhausted')
        self.assertTrue(reader.invoke(request(key='empty'))['data']['complete'])
        for index in range(16):
            self.assertEqual(reader.invoke(request(id=str(index)))['kind'], 'ok')
        self.assertEqual(reader.remaining_bytes, 0)
        self.blocked(reader.invoke(request(id='new')), 'budget_exhausted')
        self.assertEqual(reader.invoke(request(id='0'))['kind'], 'ok')

    def test_replay_capacity_never_evicts_committed_ids(self):
        with patch('capabilities.frozen_input_reader.MAX_REQUESTS', 1):
            reader = FrozenInputReader(freeze(example=b''))
            first = reader.invoke(request())
            self.blocked(reader.invoke(request(id='another')), 'budget_exhausted')
            self.assertEqual(reader.invoke(request()), first)


if __name__ == '__main__':
    unittest.main()
