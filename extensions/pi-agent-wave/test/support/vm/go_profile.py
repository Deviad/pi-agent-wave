"""Convert a verified Linux ARM64 Go distribution to a Wave offline profile."""
import argparse
import hashlib
import io
from pathlib import Path
import tarfile
import zipfile

SHA256 = '6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb'
SMOKE = b'''from pathlib import Path
import os, subprocess
os.chdir('/scratch')
assert subprocess.check_output(['go','version']).strip() == b'go version go1.27.5 linux/arm64'
Path('go.mod').write_text('module example.invalid/fixture\\ngo 1.27\\n')
Path('main.go').write_text('package main; func value() int {return 42}; func main(){println(value())}')
Path('main_test.go').write_text('package main; import "testing"; func TestValue(t *testing.T){if value()!=42 {t.Fail()}}')
subprocess.run(['go','build','-o','fixture','.'],check=True)
assert subprocess.check_output(['./fixture'],stderr=subprocess.STDOUT).strip()==b'42'
subprocess.run(['go','test','-vet=off','.'],check=True)
'''


def build(archive, directory):
    if archive.stat().st_size != 67208130:
        raise ValueError('unexpected Go distribution')
    data = archive.read_bytes()
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise ValueError('unexpected Go distribution')
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as bundle, tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as source:
        bundle.writestr(zipfile.ZipInfo('profile.json'), b'{"name":"go","version":"1.27.5"}')
        bundle.writestr(zipfile.ZipInfo('smoke.py'), SMOKE)
        for tool in ('go', 'gofmt'):
            wrapper = ('#!/bin/sh\nexport GOROOT=/opt/wave/go/sdk GOTOOLCHAIN=local GOPROXY=off CGO_ENABLED=0\n'
                       f'exec "$GOROOT/bin/{tool}" "$@"\n')
            bundle.writestr(zipfile.ZipInfo('bin/' + tool), wrapper)
        for item in source:
            parts = item.name.split('/')
            if not item.isfile() or 'testdata' in parts or parts[1] not in {
                    'src', 'pkg', 'bin', 'lib', 'VERSION', 'LICENSE', 'PATENTS', 'go.env'}:
                continue
            info = zipfile.ZipInfo('sdk/' + '/'.join(parts[1:]))
            info.external_attr = (0o755 if item.mode & 0o111 else 0o644) << 16
            bundle.writestr(info, source.extractfile(item).read())
    payload = buffer.getbuffer()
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
