"""Scoped, expiring, revocable cross-project access grants for diagnostic history."""
import json
import os
import time
import uuid
from pathlib import Path

from diag_journal import _atomic_json

SCOPE_LEVEL = {'summary': 1, 'events': 2, 'all': 3, 'replay': 3}
ACTION_LEVEL = {
    'summary': 1, 'stats': 1,
    'events': 2, 'event': 2, 'diff': 2, 'report': 2,
    'replay': 3, 'replay-result': 3,
}


def _grant_path(diag_root, grant_id):
    return Path(diag_root) / 'grants' / f'{grant_id}.json'


def create_grant(diag_root, run_id, scope='summary', ttl_minutes=60, workspace_root=None, now_ms=None, max_pages=None):
    if scope not in SCOPE_LEVEL:
        raise ValueError(f'invalid grant scope: {scope}')
    minutes = int(ttl_minutes)
    if not (1 <= minutes <= 1440):
        raise ValueError('grant ttl_minutes must be 1..1440')
    now = int(now_ms if now_ms is not None else time.time() * 1000)
    grant = {
        'schema': 'wave-diag-grant/1', 'grantId': uuid.uuid4().hex,
        'runId': run_id, 'scope': scope, 'level': SCOPE_LEVEL[scope],
        'workspaceRoot': os.path.realpath(workspace_root) if workspace_root else None,
        'createdAt': now, 'expiresAt': now + minutes * 60_000, 'revokedAt': None,
        'maxPages': max_pages,
    }
    _atomic_json(_grant_path(diag_root, grant['grantId']), grant)
    return grant


def revoke_grant(diag_root, grant_id, now_ms=None):
    p = _grant_path(diag_root, grant_id)
    if not p.is_file():
        return {'revoked': False, 'reason': 'unknown grant'}
    grant = json.loads(p.read_text(encoding='utf-8'))
    grant['revokedAt'] = int(now_ms if now_ms is not None else time.time() * 1000)
    _atomic_json(p, grant)
    return {'revoked': True, 'grantId': grant_id, 'revokedAt': grant['revokedAt']}


def authorize_grant(diag_root, run_id, grant_id, action='summary', workspace_root=None, now_ms=None):
    if not grant_id:
        return False, 'diagnostics_grant_required'
    p = _grant_path(diag_root, grant_id)
    try:
        grant = json.loads(p.read_text(encoding='utf-8')) if p.is_file() else None
    except Exception:
        grant = None
    if not grant:
        return False, 'diagnostics_grant_unknown'
    now = int(now_ms if now_ms is not None else time.time() * 1000)
    if grant.get('revokedAt') is not None:
        return False, 'diagnostics_grant_revoked'
    if now >= int(grant.get('expiresAt', 0)):
        return False, 'diagnostics_grant_expired'
    if grant.get('runId') != run_id:
        return False, 'diagnostics_grant_run_mismatch'
    bound_ws = grant.get('workspaceRoot')
    if bound_ws:
        if not workspace_root or os.path.realpath(workspace_root) != os.path.realpath(bound_ws):
            return False, 'diagnostics_grant_workspace_mismatch'
    need = ACTION_LEVEL.get(action, 2)
    have = int(grant.get('level') or SCOPE_LEVEL.get(grant.get('scope', 'summary'), 1))
    if have < need:
        return False, 'diagnostics_grant_scope_insufficient'
    return True, 'ok'
