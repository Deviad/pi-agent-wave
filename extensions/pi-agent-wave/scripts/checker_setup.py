"""Interactive operator-only offline checker setup. Never invoked by workers."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'lib')]
from source_checks import DIALECTS
from vm import prepared
from vm.guest import NODE_PARSE

VERSIONS = {'python': 'CPython 3.12.3', 'node': 'Node 24.21.0', 'busybox': 'BusyBox 1.36.1 ash'}


def family(dialect):
    return {'python312': 'python', 'ash': 'busybox'}.get(dialect, 'node')


def manual(tool, target, dialect):
    prefix = ['/usr/bin/env', '-i', str(tool)]
    guard = ''
    if dialect == 'python312':
        options = ['-ISB', '-c', "import sys\nif sys.implementation.name != 'cpython' or sys.version_info[:3] != (3,12,3): sys.exit(125)\n"
                   "compile(sys.stdin.buffer.read().decode('utf8'), '<submission>', 'exec', dont_inherit=True)"]
    elif dialect == 'ash':
        guard = ('case "$(' + shlex.join(prefix + ['--help']) + ' 2>&1)" in "BusyBox v1.36.1 "*) :;; *) exit 125;; esac; ')
        options = ['sh', '-n', '-s']
    elif dialect in DIALECTS.values() and family(dialect) == 'node':
        options = ['--experimental-vm-modules', '-e', "if(process.version !== 'v24.21.0') process.exit(125);\n" + NODE_PARSE, dialect]
    else:
        raise ValueError('unsupported dialect')
    command = shlex.join(prefix + options)
    if guard:
        command = '( ' + guard + command + ' )'
    return command + ' < ' + shlex.quote(str(target))


def verified(path, digest):
    if not path.is_symlink() and path.is_file():
        with path.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() == digest:
                return
    raise ValueError('missing or changed checker')


def managed_path(path):
    home = Path.home()
    if path.resolve() != home.resolve() / path.relative_to(home) or path.is_symlink():
        raise ValueError('redirected checker installation')
    return path


def verify_generation(images, pin):
    if not re.fullmatch('[a-f0-9]{64}', pin):
        raise ValueError('invalid generation')
    root = images / 'generations' / pin
    if root.parent.is_symlink() or root.is_symlink():
        raise ValueError('unexpected generation link')
    verified(root / 'manifest.json', pin)
    manifest = json.loads((root / 'manifest.json').read_bytes())
    if manifest['identity'] != prepared.identity():
        raise ValueError('generation identity changed')
    for name in prepared.FILES:
        verified(root / name, manifest['files'][name])


class Store:
    def __init__(self, project, scope, tool):
        key = 'global' if scope == 'global' else hashlib.sha256(os.fsencode(project.resolve())).hexdigest()
        self.root = Path.home() / '.local/share/pi-wave-checkers' / key / tool
        directory = Path.home() / '.local/bin' if scope == 'global' else self.root
        # BusyBox uses argv[0] to choose its applet before reading arguments.
        self.cli = directory / ('busybox-wave-check' if tool == 'busybox' else 'wave-check-' + tool)
        self.version = VERSIONS[tool]

    def read(self, dest):
        path = managed_path(self.root / dest)
        return json.loads(path.read_bytes()) if path.exists() else None

    def save(self, dest, record):
        managed_path(self.root / dest)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=self.root, mode='w', delete=False) as out:
            json.dump(record, out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(out.name, self.root / dest)

    def install_host(self, package, digest, existing):
        if package.resolve().is_relative_to(Path.home() / '.local/share/pi-wave-checkers') or package.name.startswith(('wave-check-', 'busybox-wave-check')):
            raise ValueError('cannot register a managed checker as an independent package')
        verified(package, digest)
        target = package if existing else managed_path(self.cli)
        mode = package.stat().st_mode & 0o7777 if existing else 0o700
        if existing and (mode & 0o7022 or not os.access(package, os.X_OK)):
            raise ValueError('unsafe checker permissions')
        record = dict(path=str(target), source=str(package), digest=digest, managed=not existing, version=self.version, mode=mode)
        previous = self.read('host')
        if previous and previous != record:
            raise ValueError('remove previous registration first')
        if not existing and not previous:
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
                temp = Path(out.name)
                try:
                    out.write(package.read_bytes())
                    out.flush()
                    verified(temp, digest)
                    temp.chmod(0o700)
                    os.link(temp, target)
                finally:
                    temp.unlink()
        verified(target, digest)
        if not os.access(target, os.X_OK) or target.stat().st_mode & 0o7777 != mode:
            raise ValueError('checker permissions changed')
        self.save('host', record)
        return target

    def remove(self, dest):
        record = self.read(dest)
        if not record:
            return
        if dest == 'host' and record['managed']:
            verified(managed_path(self.cli), record['digest'])
            self.cli.unlink()
        # Shared leased generations are retired separately via prepared.py.
        (self.root / dest).unlink()


def lookup(project, tool, dest):
    for scope in ('project', 'global'):
        record = Store(project, scope, tool).read(dest)
        if record:
            if record['version'] != VERSIONS[tool]:
                raise ValueError('checker version changed')
            if dest == 'host':
                path = Path(record['path'])
                if record['managed'] and path != managed_path(Store(project, scope, tool).cli):
                    raise ValueError('checker destination changed')
                verified(path, record['digest'])
                mode = path.stat().st_mode & 0o7777
                if not os.access(path, os.X_OK) or mode & 0o7022 or mode != record.get('mode'):
                    raise ValueError('checker permissions changed')
            return record
    return None


def discover(project, tool, images):
    info = dict(host='missing', wave='missing', expected=VERSIONS[tool])
    try:
        host = lookup(project, tool, 'host')
        if host:
            info.update(host='approved-bytes', executable=host['path'])
        else:
            candidate = shutil.which('python3.12' if tool == 'python' else tool)
            if candidate:
                info.update(host='unverified', executable=candidate)
    except (OSError, ValueError, KeyError, TypeError):
        info['host'] = 'changed'
    try:
        wave = lookup(project, tool, 'wave')
        if wave:
            pin = wave['pin']
            if wave['images'] != str(images):
                raise ValueError('different generation')
            verify_generation(images, pin)
            info.update(wave='verified-generation', pin=pin)
    except (OSError, ValueError, KeyError, TypeError):
        info['wave'] = 'changed'
    return info


def checkout_revision(project):
    # Ignore inherited Git redirection and never resolve user-provided rev expressions.
    output = subprocess.check_output(
        ['git', 'rev-parse', '--show-toplevel', '--verify', 'HEAD'], cwd=project,
        env=dict(PATH=os.environ['PATH'], GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                 GIT_OPTIONAL_LOCKS='0', GIT_NO_LAZY_FETCH='1'), stderr=subprocess.DEVNULL, timeout=5)
    root, revision = output.rstrip(b'\n').rsplit(b'\n', 1)
    if root != os.fsencode(project):
        raise ValueError('run from repository root')
    return revision.decode('ascii')


def compare(path, project, hashes, revision):
    # Read evidence as data only. Never open a path supplied by the report.
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 16 * 1024 * 1024:
        raise ValueError('invalid review evidence')
    proof = json.loads(path.read_bytes())
    if isinstance(proof, dict) and 'vmProof' in proof:
        proof = json.loads(proof['vmProof'])
    if not isinstance(proof, dict) or not revision or proof.get('revision') != revision:
        raise ValueError('revision mismatch')
    reports = proof.get('sourceReports')
    if not isinstance(reports, list):
        raise ValueError('missing source reports')
    for name, digest in hashes.items():
        relative = Path(name).relative_to(project).as_posix()
        rows = [r for r in reports if isinstance(r, dict) and r.get('path') == relative]
        if (len(rows) != 1 or rows[0].get('revision') != revision or rows[0].get('sha256') != digest
                or rows[0].get('dialect') != DIALECTS[Path(name).suffix]):
            raise ValueError('revision mismatch')
    return revision


def install(args, project, tool, targets):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError('interactive approval required')
    images = Path(os.environ.get('PI_WAVE_VM_IMAGES', Path.home() / '.cache/pi-agent-wave'))
    if not images.is_absolute():
        raise ValueError('absolute image directory required')
    print('Requested syntax checker:', VERSIONS[tool], 'files:', json.dumps(list(map(str, targets))))
    print('Discovery (PATH alone does not establish compatibility):', json.dumps(discover(project, tool, images)))
    scope = input('Install for this project only, install globally, or not now? [project/global/no] ')
    if scope not in ('project', 'global'):
        return
    choice = input('Where: Wave only, host only for manual use, or both? [wave/host/both] ')
    if choice not in ('wave', 'host', 'both'):
        return
    store = Store(project, scope, tool)
    print('Offline, no elevation. Scope:', scope, 'registration:', repr(str(store.root)))
    if choice != 'host':
        print('Wave: prepare or verify pinned Python/Node core from', repr(str(images)), 'under generations; fresh run required.')
    if choice != 'wave':
        if not args.package or not args.package.is_absolute() or not args.sha256 or args.package.resolve().is_relative_to(project):
            raise ValueError('supply independently trusted absolute standalone package and SHA256 outside repository')
        print('Host: verify operator-provided package/version independently:', repr(str(args.package)), args.sha256,
              'register existing' if args.existing else 'install to ' + repr(str(store.cli)))
    if input('Confirm these exact changes and package provenance [yes/no] ') != 'yes':
        return
    for dest in (['wave', 'host'] if choice == 'both' else [choice]):
        try:
            if dest == 'host':
                print('Host bytes verified:', store.install_host(args.package, args.sha256, args.existing))
            else:
                prior = store.read('wave')
                if prior and (prior['images'] != str(images) or prior['version'] != store.version):
                    raise ValueError('remove previous registration first')
                pin = prepared.prepare(images, prior['pin'] if prior else None)
                verify_generation(images, pin)
                store.save('wave', dict(images=str(images), pin=pin, version=store.version))
                print('New run only: PI_WAVE_VM_GENERATION=' + pin)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            print(dest, 'unavailable:', type(error).__name__)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['discover', 'setup', 'list', 'remove', 'manual', 'report'])
    parser.add_argument('tool', choices=VERSIONS)
    parser.add_argument('files', nargs='*')
    parser.add_argument('--proof', type=Path)
    parser.add_argument('--revision')
    parser.add_argument('--package', type=Path)
    parser.add_argument('--sha256')
    parser.add_argument('--existing', action='store_true')
    parser.add_argument('--scope', choices=['project', 'global'], default='project')
    parser.add_argument('--destination', choices=['wave', 'host'])
    parser.add_argument('--result', choices=['valid', 'invalid'])
    args = parser.parse_args()
    project = Path.cwd()
    targets = list(dict.fromkeys(project / f for f in args.files))
    for target in targets:
        if target.suffix not in DIALECTS or family(DIALECTS[target.suffix]) != args.tool or not target.is_relative_to(project) or target.resolve() != target or (args.action in ('manual', 'report') and not target.is_file()):
            parser.error('unexpected target or dialect')
    if args.action == 'discover':
        images = Path(os.environ.get('PI_WAVE_VM_IMAGES', Path.home() / '.cache/pi-agent-wave'))
        if not images.is_absolute():
            parser.error('absolute image directory required')
        print(json.dumps(discover(project, args.tool, images)))
        return
    store = Store(project, args.scope, args.tool)
    lock = Path.home() / '.local/share/pi-wave-checkers'
    managed_path(lock / '.lock')
    lock.mkdir(parents=True, exist_ok=True)
    with (lock / '.lock').open('a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        if args.action == 'setup':
            return install(args, project, args.tool, targets)
        if args.action == 'list':
            print(json.dumps({key: store.read(key) for key in ('wave', 'host', 'manual')}))
            return
        if args.action == 'remove':
            if not args.destination or not sys.stdin.isatty() or input(f'Remove {args.scope} {args.destination} {args.tool}? [yes/no] ') != 'yes':
                return
            return store.remove(args.destination)
        host = lookup(project, args.tool, 'host')
        if not host or not targets:
            missing = [(DIALECTS[t.suffix], str(t)) for t in targets]
            parser.error('unchecked: missing approved host tool or targets ' + json.dumps(missing))
        print('Manual only; check from', repr(str(project)), 'expected', host['version'], 'verify with', shlex.join(['shasum', '-a', '256', host['path']]), host['digest'])
        hashes = {str(target): prepared.digest(target) for target in targets}
        if args.proof or args.revision:
            if not args.proof or not args.revision:
                parser.error('supply both --proof and --revision')
            try:
                if checkout_revision(project) != args.revision:
                    raise ValueError('revision mismatch')
                compare(args.proof, project, hashes, args.revision)
            except (OSError, ValueError, TypeError, subprocess.SubprocessError):
                parser.error('revision mismatch or missing proof: use a separate checkout with the reviewed postimages')
            print('Requested files match supplied evidence. Manual checks are not authenticated VM results.')
        else:
            print('Working tree only; reviewed revision unknown.')
        for target in targets:
            digest = hashes[str(target)]
            dialect = DIALECTS[target.suffix]
            print(dialect, digest, manual(host['path'], target, dialect))
        print('Compare with candidate SHA256 before use. If different, use an isolated checkout of the reviewed revision.')
        if args.action == 'report':
            if not args.result:
                parser.error('missing --result')
            Store(project, 'project', args.tool).save('manual', dict(origin='operator-reported', revision=args.revision, files=hashes, checker=host, result=args.result))


if __name__ == '__main__':
    os.umask(0o077)
    main()
