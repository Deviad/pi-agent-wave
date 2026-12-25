"""Codex CLI file-store renewal. Only dispatch may call access_for_dispatch."""
from __future__ import annotations

import base64
import http.client
import json
import os
import stat
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlencode


# Public Codex application ID, matching pi-ai's OpenAI Codex OAuth provider.
CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'


def _token(value: Any) -> str:
    if not isinstance(value, str) or not value.isascii() or not value.isprintable() or ' ' in value or not value:
        raise ValueError('invalid token')
    return value


def _claims(access: str) -> dict[str, Any]:
    # Expiry is a scheduling hint only; authentication remains server-side.
    _, segment, _ = access.split('.')
    claims = json.loads(base64.b64decode(segment + '=' * (-len(segment) % 4), altchars=b'-_', validate=True))
    if not isinstance(claims, dict) or type(claims.get('exp')) is not int or not 0 < claims['exp'] < 2**53:
        raise ValueError('invalid expiry')
    return claims


def refresh_required(tokens: dict[str, Any]) -> bool:
    access = _token(tokens['access_token'])
    if '.' not in access or _claims(access)['exp'] > time.time() + 60:
        return False
    provenance = tokens.get('oauth_provenance')
    if provenance is not None and (not isinstance(provenance, dict)
            or provenance.get('issuer') != 'https://auth.openai.com' or provenance.get('client_id') != CLIENT_ID):
        raise ValueError('unsupported OAuth provenance')
    _token(tokens.get('refresh_token'))
    return True


def _request(refresh: str) -> dict[str, Any]:
    body = urlencode({'grant_type': 'refresh_token', 'client_id': CLIENT_ID, 'refresh_token': refresh})
    connection = http.client.HTTPSConnection('auth.openai.com', timeout=10)
    try:
        connection.request('POST', '/oauth/token', body, {'Content-Type': 'application/x-www-form-urlencoded'})
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError('renewal refused')
        raw = response.read(65537)
        if len(raw) > 65536:
            raise ValueError('oversized response')
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ValueError('invalid response')
        return result
    finally:
        connection.close()


def _rotate(tokens: dict[str, Any]) -> str:
    result = _request(_token(tokens['refresh_token']))
    access = _token(result['access_token'])
    claims = _claims(access)
    prior = _claims(tokens['access_token']).get('https://api.openai.com/auth', {}).get('chatgpt_account_id')
    account = claims.get('https://api.openai.com/auth', {}).get('chatgpt_account_id')
    if claims['exp'] <= time.time() + 60 or not account or any(
            expected and account != expected for expected in (prior, tokens.get('account_id'))):
        raise ValueError('invalid renewal')
    tokens['access_token'] = access
    for key in ('refresh_token', 'id_token'):
        if key in result:
            tokens[key] = _token(result[key])
    return access


def _renew_locked(source: Path) -> str:
    info = source.lstat()
    before = source.read_bytes()
    payload = json.loads(before)
    tokens = payload['tokens']
    if not refresh_required(tokens):
        return _token(tokens['access_token'])
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o077 or not info.st_mode & stat.S_IWUSR or info.st_nlink != 1):
        raise ValueError('unsafe credential file')
    with tempfile.NamedTemporaryFile(dir=source.parent, delete=False) as out:
        temporary = Path(out.name)
        try:
            access = _rotate(tokens)
            payload['last_refresh'] = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
            out.write(json.dumps(payload, allow_nan=False).encode())
            out.flush()
            os.fsync(out.fileno())
            out.close()
            current = source.lstat()
            if (not os.path.samestat(current, info) or current.st_ctime_ns != info.st_ctime_ns
                    or source.read_bytes() != before):
                raise ValueError('concurrent credential change')
            os.replace(temporary, source)
            return access
        finally:
            temporary.unlink(missing_ok=True)


def access_for_dispatch(source: Path) -> str:
    tokens = json.loads(source.read_bytes())['tokens']
    if not refresh_required(tokens):
        return _token(tokens['access_token'])
    # Coordinate refresh-token rotation with other dispatches and the CLI.
    import fcntl
    fd = os.open(source.with_name('auth.lock'), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        deadline = time.monotonic() + 12
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError('credential lock busy') from None
                time.sleep(0.05)
        return _renew_locked(source)
    finally:
        os.close(fd)
