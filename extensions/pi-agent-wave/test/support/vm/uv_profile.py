"""Build the offline uv pack without installing the wheel on the host."""
import argparse
import hashlib
import io
from pathlib import Path
import zipfile

SHA256 = '7f8d136d62775710dbcf4b00b784ffbee59151d6f6a68e5dc832505290fb4086'
SMOKE = b'''import os, subprocess
os.chdir('/scratch')
assert subprocess.check_output(['uv','--version']).split()[:2] == [b'uv', b'0.13.15']
subprocess.run(['uv','venv','--offline','--no-python-downloads','--python','/usr/bin/python3.12','env'],check=True)
subprocess.run(['env/bin/python','-c','import sys; assert sys.prefix != sys.base_prefix'],check=True)
'''


def build(archive, directory):
    if archive.stat().st_size != 17477544:
        raise ValueError('unexpected uv distribution')
    data = archive.read_bytes()
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise ValueError('unexpected uv distribution')
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as bundle, zipfile.ZipFile(io.BytesIO(data)) as source:
        bundle.writestr(zipfile.ZipInfo('profile.json'), b'{"name":"uv","version":"0.13.15"}')
        bundle.writestr(zipfile.ZipInfo('smoke.py'), SMOKE)
        for tool in ('uv', 'uvx'):
            bundle.writestr(zipfile.ZipInfo('bin/' + tool), source.read('uv-0.13.15.data/scripts/' + tool))
        for name in ('LICENSE-MIT', 'LICENSE-APACHE'):
            bundle.writestr(zipfile.ZipInfo(name), source.read('uv-0.13.15.dist-info/licenses/' + name))
    payload = buffer.getbuffer()
    pin = hashlib.sha256(payload).hexdigest()
    directory.mkdir(mode=0o700, exist_ok=True)
    with (directory / (pin + '.zip')).open('xb') as output:
        output.write(payload)
    return pin


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('wheel', type=Path)
    parser.add_argument('profiles', type=Path)
    args = parser.parse_args()
    print(build(args.wheel, args.profiles))
