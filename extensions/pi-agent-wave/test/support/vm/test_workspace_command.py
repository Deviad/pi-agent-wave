"""Inspect guest code as data only. Never run a generated command here."""
import ast
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.workspace_command import check_program


class WorkspaceCommandTest(unittest.TestCase):
    def test_direct_exec_and_deadline_are_guest_only(self):
        argv = ['python3', "'); dangerous() #", '$(echo x); *', '', '雪']
        for cwd, timeout in [('.', 1), ('src/lib', 1234), ('src', 20000)]:
            tree = ast.parse(check_program(argv, cwd, timeout))
            calls = {ast.unparse(node.func): node for node in ast.walk(tree) if isinstance(node, ast.Call)}
            self.assertEqual(set(calls), {'os.chdir', 'os.fork', 'os.execvp', 'signal.signal',
                                          'signal.setitimer', 'os.waitpid', 'os.waitstatus_to_exitcode', 'os._exit'})
            self.assertEqual(ast.literal_eval(calls['os.chdir'].args[0]), cwd)
            self.assertEqual(list(map(ast.literal_eval, calls['os.execvp'].args)), [argv[0], argv])
            self.assertEqual(ast.unparse(calls['signal.setitimer'].args[0]), 'signal.ITIMER_REAL')
            self.assertEqual(ast.literal_eval(calls['signal.setitimer'].args[1]), timeout / 1000)
            self.assertLess(calls['signal.setitimer'].lineno, calls['os.fork'].lineno)
            self.assertLess(calls['signal.setitimer'].lineno, calls['os.waitpid'].lineno)

    def test_invalid_arguments(self):
        for argv in [None, 'ls', ('ls',), [], [''], ['  '], ['ls', 1], ['ls', None], ['a'] * 257,
                     ['ls', 'a\0'], ['ls', 'a\n'], ['\x7f'], ['\x85'], ['\ud800'], ['\u202e']]:
            with self.subTest(argv=argv), self.assertRaises(ValueError):
                check_program(argv, '.', 1)

    def test_invalid_cwd(self):
        for cwd in [None, '', '/tmp', '//tmp', '..', 'a/../b', './a', 'a/.', 'a//b', 'a/', 'a\\b',
                    'C:/tmp', '.Git', 'a/.git/b', 'a/' + 'x' * 255, 'a\t', '\udfff', '雪' * 86, 'a/' * 2048 + 'b']:
            with self.subTest(cwd=cwd), self.assertRaises(ValueError):
                check_program(['ls'], cwd, 1)

    def test_invalid_timeout(self):
        for timeout in [None, True, 1.0, '10', 0, -1, 20001]:
            with self.subTest(timeout=timeout), self.assertRaises(ValueError):
                check_program(['ls'], '.', timeout)

    def test_bound_encoded_program_including_quoting(self):
        self.assertLessEqual(len(check_program(['ls', 'x' * 30000], '.', 1).encode()), 32768)
        for argv in [['ls', 'x' * 32768], ['ls', '\\' * 17000], ['ls', '雪' * 11000], ['x' * 200] * 200]:
            with self.assertRaises(ValueError):
                check_program(argv, '.', 1)
