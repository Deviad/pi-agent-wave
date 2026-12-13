"""Offline graph fixture: only the fixed expected edit may reach the staging test."""
import os
from pathlib import Path
import sys
import tempfile

from replay import recover
from transfer import POLICY, boot, derive, prepare
from vm_snapshot import snapshot


def main(attempt, revision):
    source = snapshot(Path('repo'), revision)
    if source != {'screen.py': 'old', 'module.py': 'value = 42\n'}:
        raise ValueError('unexpected fixture preimage')
    request = dict(kind='execute', source=source, command='import sys; sys.dont_write_bytecode=False; import module, runpy; runpy.run_path("/worker.py")')
    binding = dict(attempt=attempt, revision=revision, request=request, owned=['screen.py'], policy=POLICY)
    journal = Path('worker.db')
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        prepare(root, Path(os.environ['WAVE_TEST_IMAGE_DIR']), Path(os.environ['WAVE_TEST_RUNTIME_DIR']))
        result = recover(journal, binding, lambda: boot(root, **request), lambda tree: derive(root, source, tree, binding['owned']))

    def forbidden(*args):
        raise RuntimeError('unexpected duplicate VM')

    if recover(journal, binding, forbidden, forbidden) != result:
        raise ValueError('inconsistent replay')
    if result['owned'] != {'screen.py': 'ACP edit'} or [p['source'] for p in result['excluded']] != ['module.py']:
        raise ValueError('unexpected edit or proof')
    print(result['owned']['screen.py'])


if __name__ == '__main__':
    main(*sys.argv[1:])
