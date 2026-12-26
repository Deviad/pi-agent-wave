import hashlib
import json
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities import attempt_binding as binding


class AttemptBindingTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = Path(root.name) / 'vm.json'
        self.manifest = self.path.with_name('attempt-manifest.json')
        self.epoch = self.path.with_name('attempt.epoch')
        attempt = 'run_a:op_b:implement:0:0:provider/model:pi'
        self.resource = dict(run_id='run_a', operation_id='op_b', acpx_attempt_key=attempt)
        self.spec = dict(attempt=attempt, workflow=dict(graph='build'), graphNode='implement',
                         owned=['src'], readableInputs={'doc': {'bytes': 0, 'sha256': hashlib.sha256(b'').hexdigest()}},
                         evidenceOnly=False, inputs={'doc': ''})
        self.path.write_text(json.dumps(self.spec))

    @patch.object(binding.time, 'time', return_value=1800000000)
    def test_exact_private_binding_and_prelaunch_check(self, clock):
        pin = binding.issue(self.path, self.resource)
        for path in self.manifest, self.epoch:
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(pin, hashlib.sha256(self.manifest.read_bytes()).hexdigest())
        epoch = self.epoch.read_text()
        self.assertRegex(epoch, r'^[0-9a-f]{32}$')
        manifest = json.loads(self.manifest.read_bytes())
        self.assertEqual(manifest, dict(version=2, run='run_a', operation='op_b', attempt=self.spec['attempt'], graph='build',
                                        node='implement', owned=['src'], epoch=epoch, expires=1800003300,
                                        requestDigest=hashlib.sha256(self.path.read_bytes()).hexdigest(),
                                        methods=['readFiles', 'readInput', 'readOutput', 'runCheck']))
        for method in manifest['methods']:
            binding.authorize(self.path, self.spec, pin, method)
        with self.assertRaises(ValueError):
            binding.authorize(self.path, self.spec, pin, 'external')
        clock.return_value = manifest['expires']
        with self.assertRaises(ValueError):
            binding.authorize(self.path, self.spec, pin)

    def test_rereads_files_and_rejects_altered_spec_or_pin(self):
        pin = binding.issue(self.path, self.resource)
        with self.assertRaises(ValueError):
            binding.authorize(self.path, dict(self.spec, inputs={'doc': 'changed'}), pin)
        with self.assertRaises(ValueError):
            binding.authorize(self.path, self.spec, '0' * 64)
        for path in self.path, self.manifest, self.epoch:
            original = path.read_bytes()
            path.write_bytes(original + b' ')
            with self.subTest(path=path), self.assertRaises(ValueError):
                binding.authorize(self.path, self.spec, pin, 'readFiles')
            path.write_bytes(original)

    def test_revoke_preserves_manifest_and_prevents_reissue(self):
        pin = binding.issue(self.path, self.resource)
        original = self.manifest.read_bytes()
        binding.revoke(self.path)
        binding.revoke(self.path)
        with self.assertRaises(ValueError):
            binding.authorize(self.path, self.spec, pin)
        with self.assertRaises(FileExistsError):
            binding.issue(self.path, self.resource)
        self.assertFalse(self.epoch.exists())
        self.assertEqual(self.manifest.read_bytes(), original)

    def test_failed_prelaunch_validation_revokes_epoch(self):
        with self.assertRaises(ValueError):
            binding.issue(self.path, dict(self.resource, run_id='other'))
        self.assertFalse(self.epoch.exists())
        self.assertTrue(self.manifest.is_file())

    def test_replacement_does_not_inherit_grant(self):
        pin = binding.issue(self.path, self.resource)
        second = self.path.parent / 'replacement' / 'vm.json'
        second.parent.mkdir()
        second.write_bytes(self.path.read_bytes())
        other_pin = binding.issue(second, self.resource)
        self.assertNotEqual(other_pin, pin)
        with self.assertRaises(ValueError):
            binding.authorize(second, self.spec, pin)
        self.epoch.write_bytes(second.with_name('attempt.epoch').read_bytes())
        with self.assertRaises(ValueError):
            binding.authorize(self.path, self.spec, pin)

    def test_existing_epoch_is_not_overwritten(self):
        self.epoch.write_text('other')
        with self.assertRaises(FileExistsError):
            binding.issue(self.path, self.resource)
        self.assertEqual(self.epoch.read_text(), 'other')

    def test_rejects_public_or_redirected_authority(self):
        pin = binding.issue(self.path, self.resource)
        for path in self.epoch, self.manifest:
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                binding.authorize(self.path, self.spec, pin)
            path.chmod(0o600)
            target = path.rename(path.with_suffix('.copy'))
            path.symlink_to(target)
            with self.assertRaises(ValueError):
                binding.authorize(self.path, self.spec, pin)
            path.unlink()
            target.rename(path)

    def test_no_legacy_review_or_wrong_attempt_binding(self):
        for change in [dict(readableInputs={}), dict(evidenceOnly=True), dict(attempt='replacement')]:
            self.path.write_text(json.dumps({**self.spec, **change}))
            with self.subTest(change=change), self.assertRaises(ValueError):
                binding.issue(self.path, self.resource)
            self.assertFalse(self.epoch.exists())
