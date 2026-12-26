"""Private sealed progress only. The caller supplies graph state and the independent head pin."""
from hashlib import sha256

from adaptive.checkpoint_store import CheckpointStore, digest
from .checkpoint_verifier import CheckpointVerifier
from .guest_workspace import GuestWorkspace


def _binding(base, required):
    return dict(kind='workspace-v1', base=digest(base), required=digest(required))


def _no_execution(_):
    raise ValueError('seal cannot execute')


def retain(path, base, required, workspace):
    workspace.require_assignment(base)
    delta = workspace.seal()
    manifest = CheckpointVerifier(base, required, _no_execution).seal(delta)
    journal = CheckpointStore(path, _binding(base, required), exclusive=True)
    return journal.append(journal.binding, dict(manifest=manifest, delta=delta))


def recover(path, replacement, required, head_pin, recovery_source, authorize, boot_check):
    current = replacement['attempt']
    previous = recovery_source(current)
    if not previous or previous == current or not path.is_dir():
        raise ValueError('no eligible interrupted predecessor')
    original = dict(replacement, attempt=previous)
    head, records = CheckpointStore(path, _binding(original, required)).load()
    if head != head_pin or len(records) != 1:
        raise ValueError('workspace journal mismatch')
    record, = records
    manifest, delta = record['manifest'], record['delta']

    def recheck():
        if recovery_source(current) != previous:
            raise ValueError('stale recovery')
        authorize(current, 'recover')

    def fresh_boot(request):
        recheck()
        return boot_check(dict(request, attempt=current))

    recheck()
    CheckpointVerifier(original, required, fresh_boot).verify(manifest, delta, digest(manifest))
    recheck()
    workspace = GuestWorkspace(replacement, authorize, boot_check)
    for key, text in delta.items():
        old = replacement['source'].get(key)
        expected = 'absent' if old is None else sha256(old.encode()).hexdigest()
        workspace.edit(key, expected, [dict(old=old or '', new=text)])
    recheck()
    return workspace
