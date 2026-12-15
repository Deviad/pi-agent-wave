"""Boot-binary cache regressions. Run directly, never during discovery.

A class-level warm cache is compiled once with the real toolchain; hit-path
tests copy it into a private cache, so only the miss-path regressions pay for
a Swift compile.
"""
import hashlib
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

PACKAGE = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(PACKAGE / 'lib'))
from vm import bootcache

LIB_VM = PACKAGE / 'lib' / 'vm'


def compiles(calls):
    return [c for c in calls if Path(c[0]).name == 'swiftc' and '--version' not in c]


def signs(calls):
    return [c for c in calls if Path(c[0]).name == 'codesign']


@unittest.skipUnless(shutil.which('swiftc'), 'requires the macOS Swift toolchain')
class BootCache(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.warm_tmp = tempfile.TemporaryDirectory(prefix='wave-bootcache-warm-')
        cls.addClassCleanup(cls.warm_tmp.cleanup)
        cls.warm = Path(cls.warm_tmp.name) / 'cache'
        with mock.patch.dict(os.environ, {'PI_WAVE_VM_BOOT_CACHE': str(cls.warm)}):
            root = Path(cls.warm_tmp.name) / 'root'
            root.mkdir()
            bootcache.compiled_boot(root, LIB_VM)
            cls.warm_binary = (root / 'boot').read_bytes()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='wave-bootcache-')
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.cache = self.base / 'cache'
        shutil.copytree(self.warm, self.cache)
        patcher = mock.patch.dict(os.environ, {'PI_WAVE_VM_BOOT_CACHE': str(self.cache)})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.calls = []
        real = subprocess.run

        def counting(cmd, *args, **kwargs):
            self.calls.append(list(cmd))
            return real(cmd, *args, **kwargs)

        patcher = mock.patch.object(bootcache.subprocess, 'run', counting)
        patcher.start()
        self.addCleanup(patcher.stop)

    def root(self, name):
        root = self.base / name
        root.mkdir()
        return root

    def cached_entries(self):
        return sorted(p for p in self.cache.iterdir() if not p.name.endswith('.sha256'))

    def test_second_prepare_reuses_compiled_boot(self):
        first, second = self.root('one'), self.root('two')
        bootcache.compiled_boot(first, LIB_VM)
        bootcache.compiled_boot(second, LIB_VM)
        self.assertEqual(len(compiles(self.calls)), 0)
        self.assertEqual(len(signs(self.calls)), 0)
        self.assertEqual((first / 'boot').read_bytes(), self.warm_binary)
        self.assertEqual((first / 'boot').read_bytes(), (second / 'boot').read_bytes())
        self.assertTrue((first / 'boot').stat().st_mode & stat.S_IXUSR)

    def test_cold_cache_compiles_once_then_hits(self):
        shutil.rmtree(self.cache)
        first, second = self.root('one'), self.root('two')
        bootcache.compiled_boot(first, LIB_VM)
        bootcache.compiled_boot(second, LIB_VM)
        self.assertEqual(len(compiles(self.calls)), 1)
        self.assertEqual(len(signs(self.calls)), 1)
        self.assertEqual((first / 'boot').read_bytes(), (second / 'boot').read_bytes())

    def test_source_change_recompiles(self):
        here = self.base / 'sources'
        (here / 'boot').mkdir(parents=True)
        for name in ('OfflineLinux.swift', 'boot/main.swift', 'validation.plist'):
            shutil.copyfile(LIB_VM / name, here / name)
        bootcache.compiled_boot(self.root('one'), here)
        self.assertEqual(len(compiles(self.calls)), 0)
        with (here / 'OfflineLinux.swift').open('ab') as fd:
            fd.write(b'\n// cache-bust\n')
        bootcache.compiled_boot(self.root('two'), here)
        self.assertEqual(len(compiles(self.calls)), 1)

    def test_corrupt_cache_rebuilds(self):
        first = self.root('one')
        bootcache.compiled_boot(first, LIB_VM)
        entry, = self.cached_entries()
        data = bytearray(entry.read_bytes())
        data[len(data) // 2] ^= 0xFF
        entry.write_bytes(bytes(data))
        second = self.root('two')
        bootcache.compiled_boot(second, LIB_VM)
        self.assertEqual(len(compiles(self.calls)), 1)
        self.assertEqual((second / 'boot').read_bytes(), self.warm_binary)

    def test_cache_is_private(self):
        bootcache.compiled_boot(self.root('one'), LIB_VM)
        self.assertEqual(self.cache.stat().st_mode & 0o777, 0o700)

    @unittest.skipUnless(os.environ.get('WAVE_TEST_IMAGE_DIR'), 'requires verified local image files')
    def test_prepare_compiles_once_across_roots(self):
        from vm import transfer
        images = Path(os.environ['WAVE_TEST_IMAGE_DIR'])
        first, second = self.root('one'), self.root('two')
        transfer.prepare(first, images)
        transfer.prepare(second, images)
        self.assertEqual(len(compiles(self.calls)), 0)
        self.assertEqual(len(signs(self.calls)), 0)
        self.assertEqual((first / 'boot').read_bytes(), self.warm_binary)
        self.assertEqual((first / 'boot').read_bytes(), (second / 'boot').read_bytes())


if __name__ == '__main__':
    unittest.main()
