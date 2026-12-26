import base64
import hashlib
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.checkpoint_verifier import CheckpointVerifier
from capabilities.workspace_command import check_program


def pin(manifest):
    return hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


class CheckpointTest(unittest.TestCase):
    def setUp(self):
        self.base = dict(attempt='a', revision='rev', graphNode='implement', workflow={'graph': 'build'},
                         readOnly=False, owned=['app'], protected=['app/script'], inputs={'fixture': 'YQ=='},
                         images='offline', generation={'digest': 'one'},
                         source={'app/code': 'before', 'app/script': 'fixed', 'bin': '\0/w=='})
        self.required = [dict(argv=['python', 'test'], cwd='app', timeoutMs=1000),
                         dict(argv=['node', 'test'], cwd='.', timeoutMs=2000)]
        self.delta = {'app/code': 'after', 'app/new': 'created'}
        self.tree = {'app': None, 'bin': '/w==', **{path: base64.b64encode(text.encode()).decode()
                     for path, text in (self.delta | {'app/script': 'fixed'}).items()}}
        self.boot = Mock(return_value=dict(status=0, tree=self.tree, output='ok'))
        self.verifier = CheckpointVerifier(self.base, self.required, self.boot)
        self.manifest = self.verifier.seal(self.delta)
        self.pin = pin(self.manifest)

    def verify(self):
        return self.verifier.verify(self.manifest, self.delta, self.pin)

    def test_fresh_checks_over_pinned_source(self):
        def boot(request):
            check = self.required[self.boot.call_count - 1]
            self.assertEqual(request['kind'], 'check')
            self.assertEqual(request['command'], check_program(check['argv'], check['cwd'], check['timeoutMs']))
            self.assertEqual(request['source'], self.base['source'] | self.delta)
            self.assertEqual(request['inputs'], self.base['inputs'])
            request['source'].clear()
            request['inputs'].clear()
            return self.boot.return_value

        self.boot.side_effect = boot
        proof = self.verify()
        self.assertEqual(proof['manifestSha256'], self.pin)
        self.assertEqual([item['status'] for item in proof['checks']], [0, 0])
        self.assertEqual(self.boot.call_count, len(self.required))
        for item, call in zip(proof['checks'], self.boot.call_args_list, strict=True):
            self.assertEqual(item['programSha256'], hashlib.sha256(call.args[0]['command'].encode()).hexdigest())

    def test_foreign_or_tampered_proof_never_boots(self):
        for change in (dict(attempt='b'), dict(revision='other'), dict(generation={}), dict(inputs={}),
                       dict(owned=['app', 'other']), dict(source=self.base['source'] | {'extra': ''})):
            with self.subTest(change=change), self.assertRaises(ValueError):
                CheckpointVerifier(self.base | change, self.required, self.boot).verify(self.manifest, self.delta, self.pin)
        with self.assertRaises(ValueError):
            CheckpointVerifier(self.base, self.required[:1], self.boot).verify(self.manifest, self.delta, self.pin)
        altered = dict(self.manifest, extra=True)
        for manifest, delta, expected in [(altered, self.delta, self.pin), (altered, self.delta, pin(altered)),
                                          (self.manifest, self.delta, '0' * 64),
                                          (self.manifest, self.delta | {'app/extra': 'x'}, self.pin)]:
            with self.assertRaises(ValueError):
                self.verifier.verify(manifest, delta, expected)
        self.boot.assert_not_called()

    def test_reject_invalid_edits_before_boot(self):
        for edit in ({}, {'other': ''}, {'app/script': 'changed'}, {'app/new': '\0/w=='}, {'app/new': 'a\0b'},
                     {'app/code': 'before'}, {'app/code/file': ''}, {'app/../x': ''}, {'app/bad.pyc': ''}):
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                self.verifier.seal(edit)
        with self.assertRaises(ValueError):
            CheckpointVerifier(dict(self.base, owned=['bin']), self.required, self.boot).seal({'bin': 'text'})
        self.boot.assert_not_called()

    def test_requires_offline_implementation_and_valid_checks(self):
        for change in (dict(network=True), dict(readOnly=True), dict(graphNode='review'), dict(attempt='')):
            with self.assertRaises(ValueError):
                CheckpointVerifier(self.base | change, self.required, self.boot)
        for required in ([], [{}], [dict(self.required[0], timeoutMs=False)]):
            with self.assertRaises(ValueError):
                CheckpointVerifier(self.base, required, self.boot)

    def test_no_check_writes_or_failed_checks_even_on_last_boot(self):
        for change in (dict(status=1), dict(status=False), dict(tree={}), dict(tree=self.tree | {'app/new': ''}),
                       dict(tree=self.tree | {'app/extra': ''}), dict(tree=self.tree | {'foreign': ''}),
                       dict(tree=self.tree | {'app/script': ''}), dict(tree=self.tree | {'app': ''})):
            self.boot.side_effect = [self.boot.return_value, self.boot.return_value | change]
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify()
