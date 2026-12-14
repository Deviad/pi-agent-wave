"""Synthetic read-only VM boundary for supervisor tests; no guest is booted."""
import os
from pathlib import Path
import subprocess

import vm_dispatch


def returned_read_only(resource):
    assert resource['read_only'] and resource['vm_request']
    resource['vm_checks'] = []
    return [], None


def prepare(base: Path):
    os.environ['PI_WAVE_VM_IMAGES'] = str(base.parent / 'unused-images')
    vm_dispatch.checked = lambda *args: None
    vm_dispatch.collect = returned_read_only
    subprocess.run(['git', 'init', '-q'], cwd=base, check=True)
    (base / 'fixture.txt').write_text('offline')
    subprocess.run(['git', 'add', 'fixture.txt'], cwd=base, check=True)
    subprocess.run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
                    'commit', '-q', '-m', 'base'], cwd=base, check=True)
