"""M05: check authority before launch and before every local invocation."""
import hashlib
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.attempt_policy import AttemptPolicy


class AttemptPolicyTest(unittest.TestCase):
    def setUp(self):
        self.now = 1800000000
        self.digest = 'b' * 64
        self.epoch = 'a' * 32
        self.methods = ['readFiles', 'readInput', 'readOutput', 'runCheck']
        self.spec = dict(attempt='r:o:implement:0:0:provider/model:pi', owned=['out'], graphNode='implement',
                         workflow={'graph': 'build'}, evidenceOnly=False, inputs={'doc': 'YQ=='},
                         readableInputs={'doc': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())})
        self.manifest = dict(version=2, run='r', operation='o', attempt=self.spec['attempt'], graph='build',
                             node='implement', owned=['out'], methods=self.methods, epoch=self.epoch,
                             expires=self.now + 3300, requestDigest=self.digest)

    def test_launch_and_local_methods(self):
        policy = AttemptPolicy(self.manifest, self.spec, self.digest)
        for method in [None, *self.methods]:
            self.assertIsNone(policy.require(method, self.epoch, self.now))
        self.assertIsNone(policy.require('readInput', self.epoch, self.manifest['expires'] - 0.1))

    def test_exact_manifest_and_assignment(self):
        for key in self.manifest:
            with self.subTest(missing=key), self.assertRaises(ValueError):
                AttemptPolicy({k: v for k, v in self.manifest.items() if k != key}, self.spec, self.digest)
        for change in [dict(extra=True), dict(version=2.0), dict(version=1), dict(run='other'),
                       dict(operation='other'), dict(attempt=self.spec['attempt'] + 'x'), dict(graph='research'),
                       dict(node='review'), dict(owned=[]), dict(methods=self.methods + ['external']),
                       dict(methods=self.methods[::-1]), dict(epoch='A' * 32), dict(epoch=None),
                       dict(epoch='a' * 31), dict(expires=True), dict(expires=1.5), dict(requestDigest='c' * 64)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                AttemptPolicy(dict(self.manifest, **change), self.spec, self.digest)
        for digest in ['B' * 64, 'b' * 63, None]:
            with self.assertRaises(ValueError):
                AttemptPolicy(dict(self.manifest, requestDigest=digest), self.spec, digest)

    def test_ineligible_spec_even_with_matching_manifest_fields(self):
        for change in [dict(network=True), dict(evidenceOnly=True), dict(interactive=['service']),
                       dict(operation='command'), dict(adaptive={}), dict(workflow=None), dict(inputs={}),
                       dict(readableInputs={}), dict(inputs={'doc': 'Yg=='}), dict(readableInputs={'doc': {}}),
                       dict(workflow=dict(graph='build', adaptive={})), dict(workflow=dict(graph='build', implementation={}))]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                AttemptPolicy(self.manifest, dict(self.spec, **change), self.digest)
        with self.assertRaises(ValueError):
            AttemptPolicy(dict(self.manifest, graph='operations'), dict(self.spec, workflow={'graph': 'operations'}), self.digest)
        for field in [dict(owned='out'), dict(owned=[1]), dict(attempt='')]:
            with self.assertRaises(ValueError):
                AttemptPolicy(dict(self.manifest, **field), dict(self.spec, **field), self.digest)

    def test_denial_precedes_adapter_even_after_success(self):
        adapter = Mock()
        policy = AttemptPolicy(self.manifest, self.spec, self.digest)
        policy.require('readInput', self.epoch, self.now)
        self.manifest.update(epoch='f' * 32, expires=self.now + 5000)
        self.methods.append('external')
        for method, epoch, now in [('external', self.epoch, self.now), (None, 'f' * 32, self.now),
                                   ('readInput', None, self.now), ('readInput', self.epoch, self.now + 3300),
                                   (None, self.epoch, self.now - 1), (None, self.epoch, float('nan')),
                                   (None, self.epoch, None)]:
            with self.subTest(method=method, epoch=epoch, now=now), self.assertRaises(ValueError):
                policy.require(method, epoch, now)
                adapter()
        adapter.assert_not_called()
