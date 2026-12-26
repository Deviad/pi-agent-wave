import sys
import unittest
from hashlib import sha256
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.workspace_files import WorkspaceFiles
from stopped_tree import encode_file


def digest(text):
    return sha256(text.encode()).hexdigest()


class WorkspaceFilesTest(unittest.TestCase):
    def test_isolated_edits_and_revert(self):
        source, owned = {'src/a': 'one two', 'other': 'ok'}, ['src']
        files = WorkspaceFiles(source, owned)
        other = WorkspaceFiles(source, owned)
        source.clear()
        owned.clear()
        before = digest('one two')
        after = files.edit('src/a', before, [{'old': 'two', 'new': '2'}, {'old': 'one', 'new': '1'}])
        self.assertEqual(after, digest('1 2'))
        files.snapshot().clear()
        files.delta().clear()
        self.assertEqual(files.delta(), {'src/a': '1 2'})
        self.assertEqual(files.snapshot(), {'src/a': '1 2', 'other': 'ok'})
        self.assertEqual(files.read('src/a'), {'text': '1 2', 'digest': after, 'nextOffset': None})
        self.assertEqual(other.read('src/a')['digest'], before)
        with self.assertRaises(ValueError):
            files.edit('src/a', before, [{'old': '1', 'new': 'x'}])
        files.edit('src/a', after, [{'old': '1 2', 'new': 'one two'}])
        self.assertEqual(files.delta(), {})

    def test_bounded_character_pages(self):
        text = 'é' * 4095 + '🌊x'
        files = WorkspaceFiles({'doc': text}, ['other'])
        page = files.read('doc')
        self.assertEqual(page, {'text': text[:-2], 'digest': digest(text), 'nextOffset': 4095})
        self.assertEqual(files.read('doc', page['nextOffset']), {'text': '🌊x', 'digest': digest(text), 'nextOffset': None})
        for offset in (-1, True, 1.0, len(text) + 1):
            with self.assertRaises(ValueError):
                files.read('doc', offset)

    def test_create_requires_absence_and_single_empty_anchor(self):
        files = WorkspaceFiles({}, ['new'])
        for expected, edits in [(digest(''), [{'old': '', 'new': 'x'}]), ('absent', [{'old': 'a', 'new': 'x'}]),
                                ('absent', [{'old': '', 'new': 'x'}] * 2)]:
            with self.assertRaises(ValueError):
                files.edit('new/a', expected, edits)
        self.assertEqual(files.edit('new/a', 'absent', [{'old': '', 'new': ''}]), digest(''))
        self.assertEqual(files.read('new/a')['text'], '')
        with self.assertRaises(ValueError):
            files.edit('new/a', 'absent', [{'old': '', 'new': 'x'}])
        self.assertEqual(files.delta(), {'new/a': ''})

    def test_failed_batches_are_atomic(self):
        files = WorkspaceFiles({'a': 'aaab'}, ['a'])
        valid = {'old': 'b', 'new': 'c'}
        for edits in ([], 'x', [None], [dict(valid, extra=True)], [{'old': 'b'}], [{'old': 1, 'new': ''}],
                      [{'old': 'b', 'new': None}], [{'old': '', 'new': 'x'}], [{'old': 'aa', 'new': 'x'}],
                      [valid, {'old': 'missing', 'new': ''}], [valid, {'old': 'ab', 'new': 'x'}],
                      [{'old': 'b', 'new': 'x\0'}], [{'old': 'b', 'new': '\ud800'}]):
            with self.subTest(edits=edits), self.assertRaises(ValueError):
                files.edit('a', digest('aaab'), edits)
            self.assertEqual(files.delta(), {})

    def test_virtual_root_and_ownership(self):
        source = {'src/a': 'a', 'src/sub/b': 'b', 'outside': 'x', 'src/bin': encode_file(b'\xff')}
        files = WorkspaceFiles(source, ['src'])
        for path in ('/src/x', 'src/../x', 'src/./x', 'src//x', 'src/.GIT/x', 'src/a/x', 'src/sub',
                     'src/A', 'src/SUB/x', 'src/e\u0301', 'src2/x', 'src/evil\\x', 'src/dir/__pycache__/x',
                     'src/x.PYC', 'src/x.pyo', 'src/' + 'a' * 253):
            with self.subTest(path=path), self.assertRaises(ValueError):
                files.edit(path, 'absent', [{'old': '', 'new': 'x'}])
        for path in ('src/bin', '../x', 'src', 'missing'):
            with self.assertRaises(ValueError):
                files.read(path)
        for path in ('outside', 'src/bin'):
            with self.assertRaises(ValueError):
                files.edit(path, digest(source[path]), [{'old': source[path][-1], 'new': 'y'}])
        self.assertEqual(files.snapshot(), source)
        files.edit('src/new/x', 'absent', [{'old': '', 'new': 'ok'}])
        with self.assertRaises(ValueError):
            files.edit('src/new', 'absent', [{'old': '', 'new': 'bad'}])

    def test_invalid_roots_and_baselines(self):
        for source, owned in [({'a': '', 'a/b': ''}, ['a']), ({'A/x': '', 'a/y': ''}, ['a']),
                              ({}, 'src'), ({'a': ''}, ['a/b']), ({'a': ''}, ['A']), ({}, ['../x']),
                              ({'link': None}, ['link']), ({'a': 'a\0b'}, ['a'])]:
            with self.assertRaises(ValueError):
                WorkspaceFiles(source, owned)

    def test_growth_limits_include_directories_and_serialization(self):
        full = 'x' * (4 * 1024 * 1024)
        for source, new in [({}, full + 'x'), ({}, 'é' * len(full)), ({str(i): full for i in range(4)}, 'x'),
                            ({str(i): '' for i in range(4095)}, 'x'), ({}, '\x01' * len(full))]:
            files = WorkspaceFiles(source, ['new'])
            with self.assertRaises(ValueError):
                files.edit('new/a', 'absent', [{'old': '', 'new': new}])
            self.assertEqual(files.delta(), {})
