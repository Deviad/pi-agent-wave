"""Private clone and integrity tests. No host launcher is executed here."""
import hashlib
import json
import os
import platform
import subprocess
import zipfile
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'lib'))
from vm import prepared


@unittest.skipUnless(platform.system() == 'Darwin' and platform.machine() == 'arm64', 'requires Darwin arm64 clonefile')
class Prepared(unittest.TestCase):
    def test_compressed_overlay_is_reproducible_and_preserves_core(self):
        import gzip
        with tempfile.TemporaryDirectory() as tmp:
            ram = Path(tmp) / 'ram'
            ram.mkdir()
            (ram / 'tool').write_bytes(b'test')
            plain = Path(tmp) / 'plain'
            prepared.pack(ram, plain)
            outputs = []
            for i in range(2):
                archive = Path(tmp) / str(i)
                archive.write_bytes(b'core')
                prepared.profiles.append_profile(ram, archive, threshold=4)
                outputs.append(archive.read_bytes())
            self.assertEqual(outputs[0], outputs[1])
            self.assertEqual(outputs[0][:4], b'core')
            self.assertEqual(gzip.decompress(outputs[0][4:]), plain.read_bytes())
            self.assertEqual(len(outputs[0]) % 4, 0)

    def test_reproducible_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            archives = []
            for i in range(2):
                ram = Path(tmp) / str(i)
                ram.mkdir()
                f = ram / 'tool'
                f.write_bytes(b'payload')
                os.utime(f, (100 + i, 100 + i))
                target = ram.with_suffix('.cpio')
                prepared.pack(ram, target)
                archives.append(target.read_bytes())
            self.assertEqual(*archives)

    def test_profile_composition(self):
        with tempfile.TemporaryDirectory() as tmp:
            images = Path(tmp)
            gens = images / 'generations'
            core = gens / 'core'
            core.mkdir(parents=True, mode=0o700)
            gens.chmod(0o700)
            for name in prepared.FILES:
                (core / name).write_bytes(b'fixture')
            pin = prepared.seal(core)
            core.rename(gens / pin)
            packs = images / 'profiles'
            packs.mkdir()

            def profile(name, path):
                file = packs / 'build.zip'
                with zipfile.ZipFile(file, 'w') as archive:
                    archive.writestr('profile.json', json.dumps(dict(name=name, version='1.0')))
                    archive.writestr('smoke.py', 'raise AssertionError("never run on host")')
                    archive.writestr(path, b'fixture')
                digest = hashlib.sha256(file.read_bytes()).hexdigest()
                file.rename(packs / (digest + '.zip'))
                return digest

            a, b = profile('a', 'bin/alpha'), profile('b', 'bin/beta')
            with patch.object(prepared, 'smoke') as smoke:
                result = prepared.compose(images, pin, [b, a])
                self.assertEqual(result, prepared.compose(images, pin, [a, b]))
                with prepared.allocate(gens, result) as root:
                    data = json.loads((root / 'manifest.json').read_bytes())
                    self.assertEqual(data['core'], pin)
                    self.assertEqual([p['name'] for p in data['profiles']], ['a', 'b'])
                for invalid in [[a, a], [profile('bad', '../init')], [profile('bad', 'bin/sh')],
                                [a, profile('other', 'bin/alpha')], [profile('bad', 'data/link/../../x')]]:
                    with self.assertRaises(ValueError):
                        prepared.compose(images, pin, invalid)
                with self.assertRaises(ValueError):
                    prepared.compose(images, result, [a])
                smoke.side_effect = ValueError('failed smoke')
                with self.assertRaisesRegex(ValueError, 'failed smoke'):
                    prepared.compose(images, pin, [a])
                (packs / (a + '.zip')).write_bytes(b'tamper')
                with self.assertRaisesRegex(ValueError, 'digest'):
                    prepared.compose(images, pin, [a])
            self.assertEqual(set(p.name for p in gens.iterdir()), {pin, result})

    def test_interrupted_publication_preserves_previous_generation(self):
        def fixture(work, *_):
            (work / 'ram/npm').mkdir(parents=True)
            (work / 'ram/pip.whl').write_bytes(b'fixture')
            (work / 'boot').write_bytes(b'never executed')
            (work / 'Image').write_bytes(b'fixture')

        def archive(_, target):
            target.write_bytes(b'fixture')

        with tempfile.TemporaryDirectory() as tmp, patch.object(prepared.transfer, 'prepare', fixture), \
                patch.object(prepared, 'pack', archive), patch.object(prepared, 'smoke') as smoke:
            images = Path(tmp)
            pin = prepared.prepare(images)
            self.assertEqual(prepared.prepare(images), pin)
            smoke.side_effect = ValueError('interrupted')
            with self.assertRaisesRegex(ValueError, 'interrupted'):
                prepared.prepare(images)
            directory = images / 'generations'
            self.assertEqual([p.name for p in directory.iterdir()], [pin])
            with prepared.allocate(directory, pin) as root:
                self.assertEqual((root / 'ram.cpio').read_bytes(), b'fixture')

    def test_recover_after_crash_without_touching_live_or_foreign_directories(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            staged = directory / 'staging'
            staged.mkdir()
            for name in prepared.FILES:
                (staged / name).write_bytes(b'fixture')
            pin = prepared.seal(staged)
            staged.rename(directory / pin)
            crash = '''import os,sys,pathlib
sys.path.insert(0,sys.argv[1])
from vm import prepared
with prepared.allocate(pathlib.Path(sys.argv[2]),sys.argv[3]) as root:
    (root/'ram/wave-key').write_bytes(b'synthetic')
    (root/'ram/wave-fixture').write_bytes(b'synthetic')
    os._exit(73)
'''
            with prepared.allocate(directory, pin) as live:
                def abandon():
                    result = subprocess.run([sys.executable, '-IBc', crash, prepared.HERE.parent, directory, pin], timeout=10)
                    self.assertEqual(result.returncode, 73)
                    orphan, = set(directory.glob('.private-*')) - {live}
                    return orphan

                orphan = abandon()
                with prepared.allocate(directory, pin):
                    self.assertFalse(orphan.exists())
                    self.assertTrue((live / 'ram.cpio').is_file())
                orphan = abandon()
                sentinel = directory / 'keep'
                sentinel.write_text('safe')
                (orphan / 'ram/wave-key').unlink()
                (orphan / 'ram/wave-key').symlink_to(sentinel)
                self.assertEqual(prepared.reap(directory), 0)
                self.assertTrue((orphan / 'ram/wave-fixture').exists())
                self.assertEqual(sentinel.read_text(), 'safe')
                (orphan / 'ram/wave-key').unlink()
                self.assertEqual(prepared.reap(directory), 1)
                self.assertEqual(prepared.reap(directory), 0)

    def test_surviving_launcher_holds_allocation_until_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            with prepared.private_directory(directory) as root:
                with prepared.directory_fd(root) as lease:
                    child = subprocess.Popen([sys.executable, '-IBc', 'import sys; sys.stdin.read()'],
                                             pass_fds=(lease,), stdin=subprocess.PIPE)
            try:
                self.assertTrue(root.exists())
                self.assertEqual(prepared.reap(directory), 0)
            finally:
                child.communicate(timeout=5)
            self.assertEqual(child.returncode, 0)
            self.assertEqual(prepared.reap(directory), 1)
            self.assertFalse(root.exists())

    def test_validate_clone_before_use(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            staged = directory / 'staging'
            staged.mkdir()
            for name in prepared.FILES:
                (staged / name).write_bytes(b'fixture')
            pin = prepared.seal(staged)
            published = directory / pin
            staged.rename(published)
            with prepared.allocate(directory, pin) as first, prepared.allocate(directory, pin) as second:
                self.assertNotEqual(first, second)
                (first / 'ram.cpio').write_bytes(b'changed')
                self.assertEqual((second / 'ram.cpio').read_bytes(), b'fixture')
                self.assertEqual((published / 'base.cpio').read_bytes(), b'fixture')
            self.assertFalse(first.exists())
            lease = directory / 'lease'
            lease.hardlink_to(published / 'manifest.json')
            with self.assertRaisesRegex(ValueError, 'leased'):
                prepared.retire(directory, pin)
            lease.unlink()
            with patch.object(prepared, 'identity', return_value={'incompatible': True}), self.assertRaises(ValueError):
                with prepared.allocate(directory, pin):
                    self.fail('accepted incompatible generation')
            for name in (*prepared.FILES, 'manifest.json'):
                file = published / name
                saved = file.read_bytes()
                file.chmod(0o600)
                file.write_bytes(b'corrupted')
                with self.assertRaises(ValueError):
                    with prepared.allocate(directory, pin):
                        self.fail('accepted corrupt clone')
                file.write_bytes(saved)
            with self.assertRaises(ValueError):
                with prepared.allocate(directory, '../outside'):
                    self.fail('accepted path as generation')
            prepared.retire(directory, pin)
            self.assertFalse(published.exists())


    def test_concurrent_prepare_publishes_once_and_cleans_staging(self):
        import base64
        from concurrent.futures import ThreadPoolExecutor

        def fake_prepare(root, images_dir, runtime):
            (root / 'Image').write_bytes(b'fake-image')
            (root / 'boot').write_bytes(b'fake-boot')
            (root / 'ram').mkdir()
            (root / 'ram' / 'pip.whl').write_bytes(b'fake-pip')
            (root / 'ram' / 'npm').mkdir()

        def fake_decode(stopped, stream, key, request):
            self.assertEqual(stopped, b'VZ_STOPPED true\n')
            marker = base64.b64decode(json.loads(request)['inputs']['marker']).decode()
            return dict(status=0, output=marker + '\n', tree={})

        with tempfile.TemporaryDirectory(prefix='wave-concurrent-') as tmp:
            images = Path(tmp)
            with patch.object(prepared.transfer, 'prepare', side_effect=fake_prepare), \
                    patch.object(prepared.transfer, 'node_runtime', return_value=None), \
                    patch.object(prepared, 'pack', side_effect=lambda ram, out: Path(out).write_bytes(b'packed-cpio')), \
                    patch.object(prepared.subprocess, 'run', return_value=type('R', (), {'stdout': b'VZ_STOPPED true\n', 'stderr': b''})()), \
                    patch.object(prepared.transfer, 'decode', side_effect=fake_decode):
                with ThreadPoolExecutor(max_workers=4) as pool:
                    results = list(pool.map(lambda _: prepared.prepare(images), range(4)))
                self.assertEqual(len(set(results)), 1, f'all concurrent callers receive the same pin: {results}')
                pin = results[0]
                self.assertEqual(os.listdir(images / 'generations'), [pin], 'only final pin remains; staging cleaned')
                with prepared.allocate(images / 'generations', pin):
                    pass

    def test_corrupt_or_preexisting_directory_never_exposes_partial_generation(self):
        import base64

        def fake_prepare(root, images_dir, runtime):
            (root / 'Image').write_bytes(b'fake-image')
            (root / 'boot').write_bytes(b'fake-boot')
            (root / 'ram').mkdir()
            (root / 'ram' / 'pip.whl').write_bytes(b'fake-pip')
            (root / 'ram' / 'npm').mkdir()

        def fake_decode(stopped, stream, key, request):
            marker = base64.b64decode(json.loads(request)['inputs']['marker']).decode()
            return dict(status=0, output=marker + '\n', tree={})

        with tempfile.TemporaryDirectory(prefix='wave-corrupt-') as tmp:
            images = Path(tmp)
            with patch.object(prepared.transfer, 'prepare', side_effect=fake_prepare), \
                    patch.object(prepared.transfer, 'node_runtime', return_value=None), \
                    patch.object(prepared, 'pack', side_effect=lambda ram, out: Path(out).write_bytes(b'packed-cpio')), \
                    patch.object(prepared.subprocess, 'run', return_value=type('R', (), {'stdout': b'VZ_STOPPED true\n', 'stderr': b''})()), \
                    patch.object(prepared.transfer, 'decode', side_effect=fake_decode):
                pin = prepared.prepare(images)
                base_cpio = images / 'generations' / pin / 'base.cpio'
                os.chmod(base_cpio, 0o600)
                base_cpio.write_bytes(b'tampered-base')
                with self.assertRaises(ValueError):
                    with prepared.allocate(images / 'generations', pin):
                        pass
                with self.assertRaises(ValueError):
                    prepared.prepare(images, reuse=pin)
                # Fresh prepare cannot silently replace a corrupt pre-existing published directory.
                with self.assertRaises(ValueError):
                    prepared.prepare(images)
                self.assertEqual(base_cpio.read_bytes(), b'tampered-base', 'foreign/corrupt cache not clobbered')

        with tempfile.TemporaryDirectory(prefix='wave-preexist-') as tmp:
            images = Path(tmp)
            # Pre-create the exact target directory with unrelated partial bytes before any build.
            expected_pin = '0' * 64
            prepared.generation_directory(images)
            target = images / 'generations' / expected_pin
            target.mkdir(mode=0o700)
            (target / 'partial-file').write_bytes(b'partial')
            with self.assertRaises((ValueError, OSError)):
                prepared.allocate(images / 'generations', expected_pin).__enter__()
            self.assertTrue((target / 'partial-file').exists())


if __name__ == '__main__':
    unittest.main()
