"""Run explicitly with the local pinned images. No provider or credential access."""
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'lib/vm'))
from transfer import boot, prepare, node_runtime


@unittest.skipUnless(os.getenv('WAVE_TEST_ONLINE_IMAGES'), 'requires network opt-in and pinned tools')
class OnlineGuest(unittest.TestCase):
    def test_network_and_installation_are_per_boot(self):
        images = Path(os.environ['WAVE_TEST_ONLINE_IMAGES'])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prepare(root, images, node_runtime(images))
            program = '''import pathlib, subprocess, sys, socket
assert socket.if_nametoindex('eth0')
subprocess.run([sys.executable,'-m','pip','install','--disable-pip-version-check','--target','/scratch/packages','six==1.17.0'],check=True)
assert pathlib.Path('/scratch/packages/six.py').is_file()
subprocess.run(['node','/npm/bin/npm-cli.js','install','--prefix','/scratch','--no-audit','--no-fund','is-number@7.0.0'],check=True)
assert pathlib.Path('/scratch/node_modules/is-number/index.js').is_file()
pathlib.Path('result').write_bytes(bytes([255,0]))'''
            self.assertEqual(boot(root, kind='execute', source={}, network=True, resolver='1.1.1.1', command=program), {'result': '/wA='})
            offline = '''import socket, pathlib
assert not pathlib.Path('/scratch/packages').exists()
assert all(name == 'lo' for index,name in socket.if_nameindex())
pathlib.Path('ok').write_text('ok')'''
            self.assertEqual(boot(root, kind='execute', source={}, command=offline), {'ok': 'b2s='})


if __name__ == '__main__':
    unittest.main()
