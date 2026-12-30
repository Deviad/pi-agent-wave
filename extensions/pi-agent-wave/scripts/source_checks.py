"""Trusted suffix policy. No paths, tool commands or project settings enter the checker VM."""
import hashlib
from pathlib import Path
import tempfile
from typing import NamedTuple

from stopped_tree import source_bytes
from vm.transfer import NODE, ROOTFS, boot, node_runtime, prepare


class Checker(NamedTuple):
    language: str
    dialect: str
    runtime: str
    mode: str
    suffixes: tuple[str, ...]
    markers: tuple[str, ...] = ()


# Explicit defaults, independent of package.json, startup scripts and shebangs.
CATALOG = (
    Checker('Python', 'python312', 'cpython-3.12-exec', 'compile', ('.py', '.pyi')),
    Checker('JavaScript', 'module', 'node-vm', 'parse', ('.js', '.mjs')),
    Checker('JavaScript', 'commonjs', 'node-vm', 'parse', ('.cjs',)),
    Checker('TypeScript', 'module-typescript', 'node-vm', 'transform-parse', ('.ts', '.mts')),
    Checker('TypeScript', 'commonjs-typescript', 'node-vm', 'transform-parse', ('.cts',)),
    Checker('Shell', 'ash', 'busybox-sh-n-s', 'syntax-only', ('.sh',)),
)
DIALECTS = {suffix: checker.dialect for checker in CATALOG for suffix in checker.suffixes}


def checker_identity(checker, spec):
    return dict(language=checker.language, mode=checker.mode, runtime=checker.runtime, dialect=checker.dialect, rootfs=ROOTFS,
                node=NODE if checker.runtime == 'node-vm' else None, generation=spec.get('generation'),
                implementation=hashlib.sha256((Path(__file__).resolve().parents[1] / 'lib/vm/guest.py').read_bytes()).hexdigest())


def inspect_delta(root, spec, edits):
    reports = []
    pending = []
    for name, value in sorted(edits.items()):
        data = source_bytes(value)
        path = Path(name)
        matches = [c for c in CATALOG if path.suffix in c.suffixes or path.name in c.markers]
        dialect = matches[0].dialect if len(matches) == 1 else None
        report = dict(path=name, revision=spec['revision'], attempt=spec['attempt'], dialect=dialect,
                      sha256=hashlib.sha256(data).hexdigest(), status='unchecked', version=1)
        reports.append(report)
        if len(matches) > 1:
            report.update(status='unavailable', reason='ambiguous')
        elif dialect is None:
            report['reason'] = 'binary' if value.startswith('\0') else 'unidentified'
        elif value.startswith('\0'):
            report.update(status='unavailable', reason='binary')
        else:
            pending.append((report, value, matches[0]))
    if not pending:
        return reports
    need_node = any(checker.runtime == 'node-vm' for _, _, checker in pending)
    images = Path(spec['images'])
    request = dict(kind='sourceChecks', attempt=spec['attempt'], revision=spec['revision'],
                   files=[[r['dialect'], text] for r, text, _ in pending])
    try:
        if 'generation' in spec:
            from vm.prepared import boot_generation
            result = boot_generation(images, spec['generation'], **request)
        else:
            with tempfile.TemporaryDirectory(dir=root) as folder:
                prepare(Path(folder), images, node_runtime(images) if need_node else None)
                result = boot(Path(folder), **request)
        if not isinstance(result, list) or len(result) != len(pending):
            raise ValueError('invalid checker frame')
        for (report, _, checker), row in zip(pending, result):
            if (not isinstance(row, list) or len(row) != 3 or row[0] not in ('valid', 'invalid', 'unavailable')
                    or not all(type(n) is int and 0 <= n <= 16777216 for n in row[1:])):
                raise ValueError('invalid checker frame')
            report.update(status=row[0], line=row[1], column=row[2],
                          checker=checker_identity(checker, spec))
    except Exception:
        for report, _, _ in pending:
            report.update(status='unavailable')
    return reports
