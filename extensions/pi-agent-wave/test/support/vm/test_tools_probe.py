import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))


class ToolProbe(unittest.TestCase):
    def test_untrusted_archive(self):
        import go_profile
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / 'bad'
            archive.write_bytes(b'not a tarball')
            with self.assertRaisesRegex(ValueError, 'unexpected Go distribution'):
                go_profile.build(archive, Path(tmp) / 'profiles')
            self.assertFalse((Path(tmp) / 'profiles').exists())

    def test_untrusted_wheel(self):
        import uv_profile
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / 'bad'
            archive.write_bytes(b'not a wheel')
            with self.assertRaisesRegex(ValueError, 'unexpected uv distribution'):
                uv_profile.build(archive, Path(tmp) / 'profiles')
            self.assertFalse((Path(tmp) / 'profiles').exists())

    def test_ready_is_request_bound(self):
        from ready_probe import ready_tag
        key = bytes(32)
        self.assertNotEqual(ready_tag(key, b'a'), ready_tag(key, b'b'))
        self.assertNotEqual(ready_tag(key, b'a'), ready_tag(bytes(range(32)), b'a'))
        self.assertTrue(ready_tag(key, b'a').startswith(b'WAVE_READY:'))


if __name__ == '__main__':
    unittest.main()
