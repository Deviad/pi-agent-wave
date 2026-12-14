"""Build Linux ARM64 profiles from pinned archives. No extraction to the host."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import stat
import struct
import tarfile
import urllib.request
import zipfile

SOURCES = json.loads(Path(__file__).with_name('language-sources.json').read_text())
GENERAL = json.loads(Path(__file__).with_name('general-sources.json').read_text())
# Upstream release labels for manifests; source digests pin the exact distribution builds.
VERSIONS = {
    'node-tools': 'nvm0.40.3-pnpm10.18.3-tsx4.20.6',
    'native': 'gcc12.2.0-clang14.0.6-make4.3-cmake3.25.1',
    'rust': 'rustc1.63.0-cargo0.66.0',
    'jvm': 'jdk17.0.19+10-kotlin2.1.21-maven3.9.9-gradle8.14.3',
    'general': 'git2.39.5-bash5.2.15-curl7.88.1-jq1.6-rg13.0.0',
}
TRIPLE = 'aarch64-linux-gnu'
LIB = 'usr/lib/' + TRIPLE
JDK = 'usr/lib/jvm/java-17-openjdk-arm64'


def checked(path, sources=SOURCES):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != sources[path.name][0]:
        raise ValueError('bad source digest: ' + path.name)
    return data


def validate(name):
    if (name in ('bin/sh', 'bin/node', 'bin/python3', 'bin/python3.12', 'bin/busybox')
            or any(not re.fullmatch('[a-zA-Z0-9_@.+-]{1,160}', p) or p in ('.', '..') for p in name.split('/'))):
        raise ValueError('invalid member: ' + name)


def publish(out, name, files, commands):
    files = dict(files)
    files['profile.json'] = json.dumps(dict(name=name, version=VERSIONS[name])).encode()
    files['smoke.py'] = Path(__file__).with_name('smoke-' + name + '.py').read_bytes()
    for key, command in commands.items():
        files['bin/' + key] = ('#!/bin/sh\nset -e\n' + command + ' "$@"\n').encode()
    if len(files) > 16384 or sum(map(len, files.values())) > 512 << 20:
        raise ValueError(('profile size', len(files), sum(map(len, files.values()))))
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w') as archive:
        for path, content in sorted(files.items()):
            validate(path)
            item = zipfile.ZipInfo(path)
            executable = path.startswith('bin/') or content.startswith((b'\x7fELF', b'#!'))
            item.external_attr = (stat.S_IFREG | (0o755 if executable else 0o644)) << 16
            archive.writestr(item, content)
    pin = hashlib.sha256(data.getbuffer()).hexdigest()
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = out / (pin + '.zip')
    try:
        with target.open('xb') as dest:
            dest.write(data.getbuffer())
    except FileExistsError:
        if target.is_symlink() or hashlib.sha256(target.read_bytes()).hexdigest() != pin:
            raise ValueError('existing profile mismatch') from None
    return pin


def payload(data):
    if not data.startswith(b'!<arch>\n'):
        raise ValueError('bad deb')
    offset = 8
    while offset + 60 <= len(data):
        size = int(data[offset + 48:offset + 58])
        if data.startswith(b'data.tar.', offset):
            return data[offset + 60:offset + 60 + size]
        offset += 60 + size + size % 2
    raise ValueError('missing deb payload')


def project(files, data, select):
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        for member in archive:
            if member.isreg():
                dest = select(member.name.removeprefix('./'))
                if dest:
                    validate(dest)
                    files[dest] = archive.extractfile(member).read()


def node_tools(load, files):
    for key in SOURCES:
        if key.endswith('.tgz'):
            module = '@esbuild/linux-arm64' if key == 'linux-arm64.tgz' else key[:-4]
            project(files, load(key), lambda p: 'node_modules/' + module + '/' + p.removeprefix('package/'))
    files['nvm.sh'] = load('nvm.sh')
    base = '/opt/wave/node-tools'
    files['versions/node/v24.21.0/bin/node'] = b'#!/bin/sh\nexec /usr/bin/node "$@"\n'
    return {'pnpm': f'exec node {base}/node_modules/pnpm/bin/pnpm.cjs',
            'tsx': f'exec node {base}/node_modules/tsx/dist/cli.mjs',
            'nvm': f'''export NVM_DIR={base}
export PATH=/scratch/nvm-bin:$PATH
/busybox mkdir -p /scratch/nvm-bin
/bin/busybox --install -s /scratch/nvm-bin 2>/dev/null || :
/bin/busybox ln -sf /bin/busybox /scratch/nvm-bin/head
. "$NVM_DIR/nvm.sh" --no-use
nvm'''}


def jvm(load, files):
    def select(p):
        if p.startswith('etc/java-17-openjdk/'):
            tail = p.split('/', 2)[2]
            return 'jdk/' + (tail if tail.startswith('jvm-') else 'conf/' + tail)
        if p.startswith(JDK + '/') and not p.endswith(('.jsa', '.zip')):
            tail = p[len(JDK)+1:]
            if not tail.startswith(('jmods/', 'man/', 'include/')):
                return 'jdk/' + tail
        if p.endswith('/copyright'):
            return p
    for part in ('jre', 'jdk'):
        project(files, payload(load('openjdk-17-' + part + '-headless.deb')), select)
    for key in SOURCES:
        if key.endswith('.jar'):
            files['kotlin/lib/' + key] = load(key)
    for name in ('gradle', 'maven'):
        with zipfile.ZipFile(io.BytesIO(load(name + '.zip'))) as archive:
            for item in archive.infolist():
                if not item.is_dir():
                    files[name + '/' + item.filename.split('/', 1)[1]] = archive.read(item)
    root = '/opt/wave/jvm'
    env = f'export JAVA_HOME={root}/jdk\nexport PATH=$JAVA_HOME/bin:$PATH\n'
    java = env + 'exec "$JAVA_HOME/bin/java" -Xmx384m '
    return {'java': java, 'javac': env + 'exec "$JAVA_HOME/bin/javac"',
            'jar': env + 'exec "$JAVA_HOME/bin/jar"',
            'gradle': java + f'-classpath "{root}/gradle/lib/*" org.gradle.launcher.GradleMain',
            'mvn': java + f'-Dmaven.home={root}/maven -Dmaven.multiModuleProjectDirectory="$PWD" -Dclassworlds.conf={root}/maven/bin/m2.conf -classpath "{root}/maven/boot/*" org.codehaus.plexus.classworlds.launcher.Launcher',
            'kotlinc': java + f'-Dkotlin.home={root}/kotlin -classpath "{root}/kotlin/lib/*" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler'}


def soname(data):
    """Use DT_SONAME, not a guessed major version, for ARM64 shared objects."""
    if data[:6] != b'\x7fELF\x02\x01':
        raise ValueError('ELF64 little endian required')
    table, = struct.unpack_from('<Q', data, 40)
    width, count = struct.unpack_from('<HH', data, 58)
    sections = [struct.unpack_from('<IIQQQQIIQQ', data, table + i * width) for i in range(count)]
    for section in sections:
        if section[1] == 6:  # SHT_DYNAMIC
            strings = sections[section[6]][4]
            for offset in range(section[4], section[4] + section[5], 16):
                tag, index = struct.unpack_from('<QQ', data, offset)
                if tag == 14:
                    start = strings + index
                    return data[start:data.index(b'\0', start)].decode('ascii')
    return None


def native(load, files, name):
    root = '/opt/wave/' + name
    rust = name == 'rust'
    gcc = f'usr/lib/gcc/{TRIPLE}/12'
    def select(p):
        if p.endswith('/copyright'):
            return p
        if p.startswith('usr/include/linux/netfilter') or (rust and (p.startswith('usr/include/') or p.endswith('/cc1'))):
            return None
        if p.startswith(('usr/include/', gcc + '/include/', 'usr/lib/llvm-14/lib/clang/', 'usr/share/cmake-3.25/Modules/')):
            return p
        if p.startswith(('usr/lib/rustlib/', 'usr/lib/llvm-14/bin/clang')):
            return p
        if p.startswith('usr/bin/') and p.split('/')[-1].removeprefix(TRIPLE + '-') in (
                'make', 'cmake', 'rustc', 'rustdoc', 'cargo', 'gcc-12', 'g++-12', 'as', 'ld.bfd', 'ar', 'ranlib'):
            return p
        if p.startswith(gcc + '/') and p.split('/')[-1] in ('cc1', 'cc1plus', 'collect2', 'liblto_plugin.so', 'lto-wrapper'):
            return p
        if p.startswith((LIB + '/', gcc + '/', 'lib/' + TRIPLE + '/', 'usr/lib/llvm-14/lib/')):
            leaf = p.split('/')[-1]
            if leaf.endswith('.o') or leaf in ('libc_nonshared.a', 'libgcc.a', 'libgcc_eh.a', 'libpthread.a', 'libdl.a', 'librt.a', 'libutil.a'):
                return p
            if rust and leaf.startswith(('libasan', 'liblsan', 'libubsan', 'libtsan', 'libhwasan', 'libicuio', 'libicui18n', 'libicutest', 'libicutu', 'libtest-')):
                return None
            if '.so' in leaf and not leaf.startswith(('libc.', 'ld-linux', 'libm.', 'libgcc_s.', 'libstdc++.', 'libzstd.', 'liblzma.')):
                return LIB + '/' + leaf
    for key in SOURCES:
        pkg = key.removesuffix('.deb')
        if not key.endswith('.deb') or pkg.startswith(('openjdk', 'coreutils', 'gawk', 'sed', 'grep')):
            continue
        if rust and pkg.startswith(('clang', 'libclang', 'cmake', 'g++', 'libstdc++', 'libarchive')):
            continue
        if not rust and pkg.startswith(('rustc', 'cargo', 'libstd-rust', 'libgit2', 'libmbed')):
            continue
        project(files, payload(load(key)), select)
    for key, data in list(files.items()):
        if key.startswith(LIB + '/') and '.so.' in key and data.startswith(b'\x7fELF'):
            alias = soname(data)
            if alias and LIB + '/' + alias != key:
                files[LIB + '/' + alias] = files.pop(key)
    for lib, target in [('c', '-l:libc.so.6 -l:libc_nonshared.a AS_NEEDED ( -l:ld-linux-aarch64.so.1 )'), ('m', '-l:libm.so.6'),
                        ('gcc_s', '-l:libgcc_s.so.1 -lgcc'), ('stdc++', '-l:libstdc++.so.6')]:
        files[LIB + '/lib' + lib + '.so'] = f'INPUT ( {target} )\n'.encode()
    env = f'export LD_LIBRARY_PATH={root}/{LIB}\n'
    commands = {c: env + 'exec ' + root + '/usr/bin/' + TRIPLE + '-' + exe
                for c, exe in [('as','as'), ('ld','ld.bfd'), ('ar','ar'), ('ranlib','ranlib')]}
    for cmd in ('gcc', 'cc') if rust else ('gcc', 'cc', 'g++', 'c++', 'clang', 'clang++'):
        if cmd.startswith('clang'):
            exe = 'usr/lib/llvm-14/bin/clang --gcc-toolchain=' + root + '/usr' + (' --driver-mode=g++' if cmd.endswith('++') else '')
        else:
            exe = f'usr/bin/{TRIPLE}-' + ('g++' if cmd.endswith('++') else 'gcc') + '-12'
        commands[cmd] = env + f'exec {root}/{exe} --sysroot={root} -B/opt/wave/bin/ -B{root}/{LIB}/ -L/lib' + (' -Wl,-S' if rust else '')
    for cmd in ('rustc', 'rustdoc', 'cargo') if rust else ('make', 'cmake'):
        commands[cmd] = env + ('export CARGO_NET_OFFLINE=true CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0\n' if rust else '') + f'exec {root}/usr/bin/{cmd}'
    return commands


def general(load, files):
    tools = ('git', 'bash', 'curl', 'jq', 'rg')
    def select(path):
        if path.endswith('/copyright'):
            return path
        if path in {prefix + cmd for cmd in tools for prefix in ('bin/', 'usr/bin/')}:
            return 'tools/' + path.split('/')[-1]
        if path.startswith((LIB + '/', 'lib/' + TRIPLE + '/')) and '.so.' in path:
            return 'libs/' + path.split('/')[-1]
    for key in sorted(GENERAL):
        project(files, payload(load(key)), select)
    project(files, payload(load('libc6.deb')), lambda p: 'libs/libresolv.so.2' if p.endswith('/libresolv.so.2') else None)
    for path in list(files):
        if path.startswith('libs/'):
            alias = soname(files[path])
            if alias:
                files['libs/' + alias] = files.pop(path)
    root = '/opt/wave/general'
    return {cmd: f'export LD_LIBRARY_PATH={root}/libs\nexec {root}/tools/{cmd}' for cmd in tools}


def build(name, source, out, fetch):
    sources = {**GENERAL, 'libc6.deb': SOURCES['libc6.deb']} if name == 'general' else SOURCES
    def load(key):
        path = source / key
        if not path.exists() and fetch:
            with urllib.request.urlopen(sources[key][1], timeout=60) as response:
                data = response.read(160 << 20)
            if hashlib.sha256(data).hexdigest() != sources[key][0]:
                raise ValueError('download digest mismatch: ' + key)
            with path.open('xb') as stream:
                stream.write(data)
        return checked(path, sources)
    files = {}
    if name == 'general':
        commands = general(load, files)
    elif name == 'jvm':
        commands = jvm(load, files)
    elif name == 'node-tools':
        commands = node_tools(load, files)
    else:
        commands = native(load, files, name)
    return publish(out, name, files, commands)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', choices=('general', 'node-tools', 'jvm', 'native', 'rust'))
    parser.add_argument('source', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--fetch', action='store_true')
    args = parser.parse_args()
    print(build(args.profile, args.source, args.out, args.fetch))
