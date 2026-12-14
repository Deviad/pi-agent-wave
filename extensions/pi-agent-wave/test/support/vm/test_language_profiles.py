import json
import sys
import zipfile
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import language_profiles as profiles


class LanguageProfiles(unittest.TestCase):
    def test_general_rejects_bad_source_before_publication(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'bash.deb').write_bytes(b'wrong')
            with self.assertRaisesRegex(ValueError, 'bad source digest: bash'):
                profiles.build('general', root, root / 'profiles', False)
            self.assertFalse((root / 'profiles').exists())

    def test_digest_before_unpack(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'nvm.sh'
            path.write_bytes(b'wrong')
            with self.assertRaisesRegex(ValueError, 'digest'):
                profiles.checked(path)

    def test_unsafe_members(self):
        for name in ['../bin/test', '/lib/tool', 'a//b', 'bin/sh', 'data/link\\file']:
            with self.assertRaises(ValueError):
                profiles.validate(name)

    def test_deterministic(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            files = {'lib/a': b'abc', 'lib/b': b'def'}
            digest = profiles.publish(out, 'node-tools', files, {})
            with zipfile.ZipFile(out / (digest + '.zip')) as archive:
                version = json.loads(archive.read('profile.json'))['version']
                for release in ['0.40.3', '10.18.3', '4.20.6']:
                    self.assertIn(release, version)
            self.assertEqual(digest, profiles.publish(out, 'node-tools', dict(reversed(list(files.items()))), {}))
            (out / (digest + '.zip')).write_bytes(b'wrong')
            with self.assertRaises(ValueError):
                profiles.publish(out, 'node-tools', files, {})


if __name__ == '__main__':
    unittest.main()
