"""Private host-side storage for a readable-input attempt's authority."""

import hashlib
import json
import os
import secrets
import stat
import time
from pathlib import Path

from .attempt_policy import AttemptPolicy, attempt_methods


_MANIFEST = 'attempt-manifest.json'
_EPOCH = 'attempt.epoch'


def _create(path: Path, data: bytes) -> None:
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as stream:
        stream.write(data)


def _read(path: Path, *, private: bool = True) -> bytes:
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
                raise ValueError('invalid attempt file')
            if private and stat.S_IMODE(info.st_mode) != 0o600:
                raise ValueError('attempt authority is not private')
            return stream.read()
    except OSError as exc:
        raise ValueError('attempt file unavailable') from exc


def issue(path: Path, resource: dict) -> str:
    request = _read(path, private=False)
    spec = json.loads(request)
    if (not spec.get('readableInputs') or spec.get('evidenceOnly')
            or not isinstance(spec.get('workflow'), dict) or not spec['workflow'].get('graph')
            or ('workspaceTools' in spec) != (resource.get('workspace_tools') is True)
            or spec['attempt'] != resource.get('acpx_attempt_key')):
        raise ValueError('ineligible attempt binding')
    epoch = secrets.token_hex(16)
    manifest = dict(version=2, run=resource['run_id'], operation=resource['operation_id'],
                    attempt=spec['attempt'], graph=spec['workflow']['graph'], node=spec['graphNode'],
                    owned=spec['owned'], methods=list(attempt_methods(spec)),
                    epoch=epoch, expires=int(time.time()) + 3300, requestDigest=hashlib.sha256(request).hexdigest())
    data = json.dumps(manifest).encode()
    pin = hashlib.sha256(data).hexdigest()
    _create(path.with_name(_MANIFEST), data)
    _create(path.with_name(_EPOCH), epoch.encode())
    try:
        authorize(path, spec, pin)
    except Exception:
        revoke(path)
        raise
    return pin


def authorize(path: Path, spec: dict, pin: str, method: str | None = None) -> None:
    data = _read(path.with_name(_MANIFEST))
    if hashlib.sha256(data).hexdigest() != pin:
        raise ValueError('attempt manifest pin mismatch')
    request = _read(path, private=False)
    if json.dumps(json.loads(request), sort_keys=True) != json.dumps(spec, sort_keys=True):
        raise ValueError('attempt request mismatch')
    policy = AttemptPolicy(json.loads(data), spec, hashlib.sha256(request).hexdigest())
    epoch = _read(path.with_name(_EPOCH)).decode('ascii')
    policy.require(method, epoch, time.time())


def revoke(path: Path) -> None:
    path.with_name(_EPOCH).unlink(missing_ok=True)
