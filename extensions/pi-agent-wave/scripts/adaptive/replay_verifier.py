"""Read only committed owned postimages. No prior database, program or answer is imported."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat

from stopped_tree import MAX_DISPATCH_SPEC, MAX_SERIALIZED_SOURCE, derive_delta
from .budget_controller import attempt_seconds
from .checkpoint_store import digest
from .step_executor import StepExecutor, _inventory, _unique


def _hex(value):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value)


def _validate_checks(spec, envelope):
    checks = envelope['checks']
    for check in checks.values():
        fixture = spec['inputs'].get(check['fixture'])
        if fixture is None or hashlib.sha256(base64.b64decode(fixture, validate=True)).hexdigest() != check['digest']:
            raise ValueError('adaptive_fixture_mismatch')
        if (type(check['expectedExit']) is not int or check['expectedExit'] not in (0, 1)
                or not check['assertions'] or (check['expectedExit'] and not any(
                    item['key'] in ('assertion', 'missing-target') for item in check['assertions']))):
            raise ValueError('adaptive_invalid_assertions')
    terminal = envelope['plan']['steps']
    while terminal:
        last = terminal[-1]
        if not last['checks'] or any(checks[key]['expectedExit'] != 0 for key in last['checks']):
            raise ValueError('adaptive_terminal_green_required')
        terminal = last['fallback']
    if {key for step in envelope['plan']['steps'] for key in step['checks']} != checks.keys():
        raise ValueError('adaptive_check_coverage')


def authority(spec):
    envelope = spec['adaptive']
    if 'automatic' not in envelope:
        return {}
    auto = envelope['automatic']
    if (not isinstance(auto, dict) or set(auto) - {'replay', 'repair'} != {'version', 'binding', 'slice', 'recovery'}
            or type(auto['version']) is not int or auto['version'] != 2 or not _hex(auto['binding'])
            or not isinstance(auto['slice'], str) or not auto['slice'].strip() or type(auto['recovery']) is not bool
            or spec['graphNode'] != 'implement' or spec['readOnly'] or spec['workflow']['graph'] != 'build'
            or any(spec.get(key) for key in ('network', 'interactive', 'operation', 'workspaceTools', 'evidenceOnly'))):
        raise ValueError('adaptive_invalid_authority')
    _validate_checks(spec, envelope)
    if 'repair' in auto:
        repair = auto['repair']
        if not isinstance(repair, dict) or set(repair) != {'recheck'} or not isinstance(repair['recheck'], list):
            raise ValueError('adaptive_invalid_repair')
        keys = repair['recheck']
        if (len(keys) > 3 or any(not isinstance(key, str) or key not in envelope['checks']
                                 or envelope['checks'][key]['expectedExit'] != 0 for key in keys)
                or len(set(keys)) != len(keys)):
            raise ValueError('adaptive_invalid_recheck')
    if 'replay' in auto:
        grant = auto['replay']
        if (not auto['recovery'] or 'repair' in auto or not isinstance(grant, dict)
                or set(grant) != {'attempt', 'directory', 'head', 'elapsedMs'}
                or not _hex(grant['attempt']) or not _hex(grant['head']) or not isinstance(grant['directory'], str)
                or type(grant['elapsedMs']) is not int or not 0 < grant['elapsedMs'] <= attempt_seconds(envelope['plan']['stepWallMs']) * 1000):
            raise ValueError('adaptive_invalid_replay_authority')
    return auto


def _private(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('adaptive_unsafe_archive')


def _read(path, limit, *, private=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), 'rb') as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit
                or info.st_uid != os.getuid() or (private and info.st_mode & 0o077)):
            raise ValueError('adaptive_unsafe_artifact')
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError('adaptive_artifact_overflow')
        return json.loads(data, object_pairs_hook=_unique)


def owned(path):
    _private(path)
    return _read(path / 'owned.json', MAX_SERIALIZED_SOURCE, private=True)


def postimage(path, spec, step, source, event):
    edits = owned(path)
    if not isinstance(edits, dict) or digest(edits) != event['owned']:
        raise ValueError('adaptive_edit_mismatch')
    trial = {**source, **edits}
    if len(json.dumps(trial)) > MAX_SERIALIZED_SOURCE or digest(trial) != event['tree']:
        raise ValueError('adaptive_result_mismatch')
    for base, paths in ((source, step['paths']), (spec['source'], spec['owned'])):
        delta = derive_delta(base, paths, _inventory(trial), lambda *_: False, protected=spec.get('protected', []))
        if base is source and delta['owned'] != edits:
            raise ValueError('adaptive_edit_mismatch')
    return trial


def _identity(spec):
    envelope = spec['adaptive']
    auto = authority(spec)
    if not auto or not auto['recovery'] or 'repair' in auto:
        raise ValueError('adaptive_replay_disabled')
    # The frozen binding covers all routes. A replacement may have tighter route limits.
    return digest(dict(run=envelope['run'], operation=envelope['operation'], binding=auto['binding'],
                       slice=auto['slice'], steps=envelope['plan']['steps'], checks=envelope['checks'],
                       manifest={key: envelope.get(key) for key in ('digest', 'policyDigest', 'required', 'owned')},
                       environment={key: spec.get(key) for key in ('source', 'owned', 'protected', 'revision', 'policy',
                                    'inputs', 'readableInputs', 'images', 'generation', 'node', 'pip', 'npm', 'buildInput')}))


def select_prefix(spec):
    from .chain_verifier import ChainVerifier
    grant = authority(spec)['replay']
    archive = Path(grant['directory'])
    if (not archive.is_absolute() or '..' in archive.parts or archive.name != 'adaptive-' + grant['attempt']
            or archive.parent.name != spec['adaptive']['run'] or archive.parent.parent.name != 'evidence'):
        raise ValueError('adaptive_archive_location')
    root = archive / 'adaptive'
    for directory in (archive, root, root / 'ledger'):
        _private(directory)
    if archive.parent.is_symlink() or archive.parent.parent.is_symlink():
        raise ValueError('adaptive_archive_location')
    prior = _read(archive / 'vm.json', MAX_DISPATCH_SPEC, private=True)
    if (prior['attempt'] == spec['attempt'] or hashlib.sha256(prior['attempt'].encode()).hexdigest() != grant['attempt']
            or _identity(prior) != _identity(spec)):
        raise ValueError('adaptive_archive_authority_mismatch')
    verifier = ChainVerifier(root, prior, prior['adaptive']['plan'], StepExecutor(prior, prior['adaptive']['checks'], None, None))
    return verifier.prefix(grant)
