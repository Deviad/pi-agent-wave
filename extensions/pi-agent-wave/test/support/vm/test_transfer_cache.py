"""Real-image integration tests for rootfs template caching in lib/vm/transfer.py."""
import hashlib
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
PKG = HERE.parents[2]
LIB_VM = PKG / 'lib' / 'vm'
sys.path.insert(0, str(LIB_VM))
sys.path.insert(0, str(PKG / 'lib'))
sys.path.insert(0, str(PKG / 'scripts'))

from vm import bootcache, transfer  # noqa: E402


def tree_digest(ram):
    files = {}
    links = {}
    dirs = []
    for entry in sorted(ram.rglob('*')):
        rel = entry.relative_to(ram).as_posix()
        if entry.is_symlink():
            links[rel] = os.readlink(entry)
        elif entry.is_dir():
            dirs.append((rel, entry.stat().st_mode & 0o777))
        else:
            files[rel] = (hashlib.sha256(entry.read_bytes()).hexdigest(), entry.stat().st_mode & 0o777)
    return files, links, dirs


@unittest.skipUnless(shutil.which('swiftc'), 'requires the macOS Swift toolchain')
class TransferTemplateCache(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.images = Path(os.environ['WAVE_TEST_IMAGE_DIR'])
        cls.runtime_dir = Path(os.environ['WAVE_TEST_RUNTIME_DIR'])
        # Pre-warm one Swift boot cache shared by this class so per-test isolated
        # PI_WAVE_VM_BOOT_CACHE dirs never trigger cold Swift compiles of their own.
        cls.warm_cache_tmp = tempfile.TemporaryDirectory(prefix='wave-tc-boot-warm-')
        cls.addClassCleanup(cls.warm_cache_tmp.cleanup)
        warm_cache = Path(cls.warm_cache_tmp.name) / 'boot-cache'
        dummy_root = Path(cls.warm_cache_tmp.name) / 'boot-root'
        dummy_root.mkdir()
        with mock.patch.dict(os.environ, {'PI_WAVE_VM_BOOT_CACHE': str(warm_cache)}):
            bootcache.compiled_boot(dummy_root, LIB_VM)
        cls.warm_boot_files = list(warm_cache.iterdir())

    def setUp(self):
        self.tmp_obj = tempfile.TemporaryDirectory(prefix='wave-tc-test-')
        self.addCleanup(self.tmp_obj.cleanup)
        self.base = Path(self.tmp_obj.name)
        self.boot_cache = self.base / 'boot-cache'
        self.boot_cache.mkdir(mode=0o700)
        for f in self.warm_boot_files:
            if f.is_file():
                shutil.copyfile(f, self.boot_cache / f.name)
                (self.boot_cache / f.name).chmod(f.stat().st_mode & 0o777)
        patcher = mock.patch.dict(os.environ, {'PI_WAVE_VM_BOOT_CACHE': str(self.boot_cache)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def do_prepare(self, name, node=True, images=None):
        root = self.base / name
        root.mkdir()
        imgs = images or self.images
        rt = transfer.node_runtime(imgs) if node else None
        t0 = time.monotonic()
        transfer.prepare(root, imgs, rt)
        return root, time.monotonic() - t0

    def template_dirs(self):
        root = self.boot_cache / 'rootfs-templates'
        return sorted(p for p in root.iterdir() if not p.name.startswith('.')) if root.exists() else []

    def test_cold_and_warm_match_clone_inodes_and_stay_fast(self):
        root_cold, t_cold = self.do_prepare('cold', node=True)
        root_warm, t_warm = self.do_prepare('warm', node=True)
        self.assertLess(t_warm, 3.0, f'warm prepare too slow: {t_warm:.2f}s (cold {t_cold:.2f}s)')
        self.assertLess(t_warm, t_cold / 2, f'warm prepare {t_warm:.2f}s not <half cold {t_cold:.2f}s')

        files_cold, links_cold, dirs_cold = tree_digest(root_cold / 'ram')
        files_warm, links_warm, dirs_warm = tree_digest(root_warm / 'ram')
        self.assertEqual(files_cold, files_warm)
        self.assertEqual(links_cold, links_warm)
        self.assertEqual(dirs_cold, dirs_warm)
        self.assertNotEqual(
            (root_cold / 'ram/lib/libc.so.6').stat().st_ino,
            (root_warm / 'ram/lib/libc.so.6').stat().st_ino,
            'clone must not share hardlinked inodes with earlier attempt',
        )
        # Mutation and chmod on a clone never affect the template or later attempts
        mutated = root_warm / 'ram/usr/lib/python3.12/os.py'
        original = mutated.read_bytes()
        mutated.write_bytes(b'corrupted by attempt')
        (root_warm / 'ram/usr/lib/python3.12').chmod(0o700)
        root_next, _ = self.do_prepare('after-mutation', node=True)
        self.assertEqual((root_next / 'ram/usr/lib/python3.12/os.py').read_bytes(), original)
        self.assertEqual((root_next / 'ram/usr/lib/python3.12').stat().st_mode & 0o777, 0o755)
        self.assertEqual((root_warm / 'ram').stat().st_mode & 0o777, (root_next / 'ram').stat().st_mode & 0o777)
        # Per-attempt fresh files match current source bytes
        self.assertEqual((root_next / 'ram/guest.py').read_bytes(), (LIB_VM / 'guest.py').read_bytes())

    def test_template_manifest_excludes_source_files_and_skips_runtime_hook_on_hit(self):
        self.do_prepare('seed-node', node=True)
        calls = []

        def spy_runtime(ram):
            calls.append(ram)
            (ram / 'sentinel').write_text('bad')

        root_hit = self.base / 'spy-hit'
        root_hit.mkdir()
        transfer.prepare(root_hit, self.images, spy_runtime)
        self.assertEqual(calls, [], 'caller runtime closure must not be executed on cached path')
        self.assertFalse((root_hit / 'ram/sentinel').exists())
        self.assertTrue((root_hit / 'ram/usr/bin/node').is_file())
        self.assertEqual((root_hit / 'ram/usr/bin/node').read_bytes(), (self.images / 'node').read_bytes())

        tdirs = self.template_dirs()
        self.assertEqual(len(tdirs), 1, f'expected 1 template variant, got {tdirs}')
        manifest = json.loads((tdirs[0] / 'manifest.json').read_text())
        listed = set(manifest['files']) | set(manifest.get('links', {}))
        for fresh_name in ('guest.py', 'bytecode_proof.py', 'init', 'dhcp', 'pip.whl'):
            self.assertNotIn(fresh_name, listed)
            self.assertFalse((tdirs[0] / 'ram-base' / fresh_name).exists())

        # Non-node variant has its own template without node libraries/binary
        root_plain, _ = self.do_prepare('plain', node=False)
        self.assertFalse((root_plain / 'ram/usr/bin/node').exists())
        self.assertFalse((root_plain / 'ram/lib/libstdc++.so.6').exists())
        self.assertFalse((root_plain / 'ram/lib/libstdc++.so.6.0.33').exists())
        self.assertTrue((root_plain / 'ram/usr/bin/python3.12').exists())
        self.assertEqual(len(self.template_dirs()), 2)

    def test_tampered_source_images_fail_even_on_warm_cache(self):
        self.do_prepare('warm-seed', node=True)
        tamper_dir = self.base / 'tamper-images'
        tamper_dir.mkdir()
        for f in self.images.iterdir():
            if f.is_file():
                os.symlink(f, tamper_dir / f.name)
        (tamper_dir / 'noble-server-cloudimg-arm64-root.tar.xz').unlink()
        (tamper_dir / 'noble-server-cloudimg-arm64-root.tar.xz').write_bytes(b'tampered rootfs')
        with self.assertRaisesRegex(ValueError, 'image digest mismatch'):
            self.do_prepare('should-fail-rootfs', node=True, images=tamper_dir)
        (tamper_dir / 'noble-server-cloudimg-arm64-root.tar.xz').unlink()
        os.symlink(self.images / 'noble-server-cloudimg-arm64-root.tar.xz', tamper_dir / 'noble-server-cloudimg-arm64-root.tar.xz')
        (tamper_dir / 'node').unlink()
        (tamper_dir / 'node').write_bytes(b'tampered node')
        with self.assertRaisesRegex(ValueError, 'image digest mismatch'):
            self.do_prepare('should-fail-node', node=True, images=tamper_dir)

    def test_corrupted_template_files_symlinks_or_extra_files_rebuild(self):
        root_seed, _ = self.do_prepare('seed', node=True)
        tdir = self.template_dirs()[0]
        real_libc = (root_seed / 'ram/lib/libc.so.6').read_bytes()

        # 1. Corrupted cached regular file
        (tdir / 'ram-base/lib/libc.so.6').write_bytes(b'corrupt')
        root_fix1, _ = self.do_prepare('rebuilt-file', node=True)
        self.assertEqual((root_fix1 / 'ram/lib/libc.so.6').read_bytes(), real_libc)

        # 2. Swapped symlink target in template
        zlink = tdir / 'ram-base/lib/libz.so.1'
        zlink.unlink()
        zlink.symlink_to('nonexistent.so')
        root_fix2, _ = self.do_prepare('rebuilt-link', node=True)
        self.assertEqual(os.readlink(root_fix2 / 'ram/lib/libz.so.1'), 'libz.so.1.3')

        # 3. Extra unexpected regular file in template
        extra = tdir / 'ram-base/extra-poison.bin'
        extra.write_bytes(b'poison')
        root_fix3, _ = self.do_prepare('rebuilt-extra', node=True)
        self.assertFalse((root_fix3 / 'ram/extra-poison.bin').exists())

        # 4. Corrupt manifest JSON
        (tdir / 'manifest.json').write_text('{broken json')
        root_fix4, _ = self.do_prepare('rebuilt-manifest', node=True)
        self.assertEqual((root_fix4 / 'ram/lib/libc.so.6').read_bytes(), real_libc)


if __name__ == '__main__':
    unittest.main()
