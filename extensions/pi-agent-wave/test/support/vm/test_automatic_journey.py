"""A27–28: scripted inference, ACPX settlement/closure and gate answers; guest programs and checks run only in VMs."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SUPPORT = Path(__file__).resolve().parents[1]
PACKAGE = SUPPORT.parents[1]
sys.path[:0] = [str(SUPPORT / 'vm'), str(PACKAGE / 'scripts'), str(PACKAGE / 'lib')]


class Journey(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.addCleanup(os.umask, os.umask(0o077))
        self.enterContext(patch.dict(os.environ, {
            'PATH': os.environ['PATH'], 'TMPDIR': str(self.root),
            'WAVE_TEST_IMAGE_DIR': os.environ.get('WAVE_TEST_IMAGE_DIR', ''),
            'HOME': str(self.root), 'PI_CODING_AGENT_DIR': str(self.root / 'agent'),
            'DELEGATE_GRAPH_DB': str(self.root / 'graph.db'),
            'PI_WAVE_VM_BOOT_CACHE': str(self.root / 'boot-cache'),
            'PI_WAVE_AUTOMATIC_BUILD': '1', 'PI_WAVE_ADAPTIVE_RECOVERY': '1',
        }, clear=True))

    def compile(self, name):
        repo = self.root / name
        repo.mkdir()
        output = subprocess.check_output(['node', '--experimental-strip-types',
                                          SUPPORT / 'automatic-journey.ts', name], cwd=repo)
        return json.loads(output)

    def test_prepared_proofs(self):
        for name, exits in [('timer', [1, 0]), ('locale', [0])]:
            with self.subTest(name=name):
                case = self.compile(name)
                envelope = case['envelope']
                self.assertEqual([envelope['checks'][step['checks'][0]]['expectedExit']
                                  for step in envelope['plan']['steps']], exits)
                self.assertTrue(envelope['automatic']['recovery'])
                self.assertEqual(set(envelope['owned']), set(case['solution']))
                self.assertEqual({p for p, text in case['initial'].items() if text != case['solution'][p]}, {case['target']})

    @unittest.skipUnless(os.environ.get('WAVE_TEST_IMAGE_DIR'), 'requires pinned VM images')
    def test_replay_and_repair(self):
        from automatic_journey import compare, private_images
        images = private_images(self.root, Path(os.environ['WAVE_TEST_IMAGE_DIR']))
        for name in ('timer', 'locale'):
            with self.subTest(name=name):
                compare(self, self.root / name, self.compile(name), images)


if __name__ == '__main__':
    unittest.main()
