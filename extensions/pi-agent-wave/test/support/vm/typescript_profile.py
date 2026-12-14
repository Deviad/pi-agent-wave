"""Build the offline TypeScript smoke profile from an independently checked npm tarball."""
import argparse
import base64
import hashlib
import io
from pathlib import Path
import tarfile
import zipfile

INTEGRITY = 'jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw=='
SMOKE = b'''from pathlib import Path
import subprocess
assert subprocess.check_output(['tsc', '--version']).strip() == b'Version 5.9.3'
Path('fixture.ts').write_text('const n: number = 42; console.log(n);')
subprocess.run(['tsc', '--strict', '--target', 'es2020', 'fixture.ts'], check=True)
assert subprocess.check_output(['node', 'fixture.js']).strip() == b'42'
'''


def build(archive, directory):
    data = archive.read_bytes()
    if hashlib.sha512(data).digest() != base64.b64decode(INTEGRITY):
        raise ValueError('unexpected TypeScript distribution')
    entries = {'profile.json': b'{"name":"typescript","version":"5.9.3"}',
               'smoke.py': SMOKE,
               'bin/tsc': b'#!/bin/sh\nexec /usr/bin/node /opt/wave/typescript/lib/tsc.js "$@"\n'}
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as source:
        for entry in source:
            if entry.isfile() and entry.name.startswith('package/lib/'):
                entries[entry.name.removeprefix('package/')] = source.extractfile(entry).read()
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as bundle:
        for name, content in sorted(entries.items()):
            bundle.writestr(zipfile.ZipInfo(name), content)
    payload = buffer.getvalue()
    pin = hashlib.sha256(payload).hexdigest()
    directory.mkdir(mode=0o700, exist_ok=True)
    with (directory / (pin + '.zip')).open('xb') as output:
        output.write(payload)
    return pin


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('tarball', type=Path)
    parser.add_argument('profiles', type=Path)
    args = parser.parse_args()
    print(build(args.tarball, args.profiles))
