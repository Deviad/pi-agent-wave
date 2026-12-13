"""Synthetic compiler inputs only. No worker files or active graph."""
from hashlib import sha256
from importlib.util import cache_from_source
import os
from pathlib import Path
import py_compile
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from bytecode_proof import reproduce
from stopped_tree import derive_delta


class StoppedTree(unittest.TestCase):
    def test_require_complete_proof_and_owned_changes(self):
        source = {'a.py': 'a', 'lib.py': 'x'}
        cache = '__pycache__/lib.cpython-312.pyc'
        tree = {'a.py': 'Yg==', 'lib.py': 'eA==', '__pycache__': None, cache: 'eQ=='}
        proof = {'source': 'lib.py', 'sourceSha256': sha256(b'x').hexdigest(),
                 'path': cache, 'sha256': sha256(b'y').hexdigest(), 'reason': 'exact-cpython-timestamp'}
        result = derive_delta(source, ['a.py'], tree, lambda *_: proof)
        self.assertEqual(result, {'owned': {'a.py': 'b'}, 'excluded': [proof]})
        for field in proof:
            with self.assertRaises(ValueError):
                derive_delta(source, ['a.py'], tree, lambda *_: {**proof, field: 'wrong'})
        for change in [{'a.py': 'YQ=='}, {'a.py.bak': ''}, {'../file': ''}, {'A.py': ''},
                       {'empty': None}, {'__pycache__/extra': ''}, {'lib.py': 'eg=='}, {'.git/index': ''}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                derive_delta(source, ['a.py', '__pycache__'], {**tree, **change}, self.fail)
        with self.assertRaises(ValueError):
            derive_delta({**source, cache: 'tracked'}, ['a.py', '__pycache__'], tree, self.fail)


class CompilerProof(unittest.TestCase):
    def test_exact_bytes_only(self) -> None:
        source = b'def f(x): return x + 1\nraise RuntimeError("never execute")\n'
        name = 'pkg/example.py'
        filename = '/workspace/' + name
        cache = cache_from_source(name)
        stamp = 1700000000
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'example.py'
            path.write_bytes(source)
            os.utime(path, (stamp, stamp))
            pyc = Path(py_compile.compile(str(path), dfile=filename, doraise=True,
                       invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP)).read_bytes()
        self.assertEqual(reproduce(name, filename, stamp, source, cache, pyc), {
            'path': cache, 'sha256': sha256(pyc).hexdigest(), 'source': name,
            'sourceSha256': sha256(source).hexdigest(), 'reason': 'exact-cpython-timestamp',
        })
        for altered in (pyc[:16], pyc + b'x', pyc[:-1] + bytes([pyc[-1] ^ 1]), b'bad!' + pyc[4:]):
            self.assertIsNone(reproduce(name, filename, stamp, source, cache, altered))
        for wrong in ('../' + cache, '/' + cache, cache.replace('.pyc', '-pytest-9.pyc'), 'hidden'):
            self.assertIsNone(reproduce(name, filename, stamp, source, wrong, pyc))
        for wrong_source in (source.replace(b'1', b'2'), b'invalid syntax !', b'\x00'):
            self.assertIsNone(reproduce(name, filename, stamp, wrong_source, cache, pyc))
        self.assertIsNone(reproduce(name, filename, stamp + 1, source, cache, pyc))
        self.assertIsNone(reproduce(name, '/other/' + name, stamp, source, cache, pyc))
        self.assertIsNone(reproduce('../' + name, filename, stamp, source, '../' + cache, pyc))


if __name__ == '__main__':
    unittest.main()
