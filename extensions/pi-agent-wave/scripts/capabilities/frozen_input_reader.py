"""Read only verified, explicitly visible input blobs in one serialized attempt."""
import base64
import codecs
import hashlib
import re
import secrets

READ_BYTES = 128 * 1024
PAGE_BYTES = 8192
# Even one-byte pages can spend the allowance. Empty reads must also be bounded.
MAX_REQUESTS = READ_BYTES
_FIELDS = {'version', 'id', 'key', 'cursor', 'maxBytes'}
_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')


def _short(value):
    if not isinstance(value, str) or not 0 < len(value) <= 128:
        return False
    try:
        return len(value.encode('utf-8')) <= 128
    except UnicodeError:
        return False


def _valid(args):
    return (isinstance(args, dict) and args.keys() == _FIELDS
            and type(args['version']) is int and _short(args['id']) and _short(args['key'])
            and (args['cursor'] is None or _short(args['cursor']))
            and type(args['maxBytes']) is int and 1 <= args['maxBytes'] <= PAGE_BYTES)


def _verified(encoded, identity):
    if not isinstance(encoded, str) or not isinstance(identity, dict):
        return None
    size = identity.get('bytes')
    if type(size) is not int or not 0 <= size <= 10 * 1024 * 1024 or len(encoded) != 4 * ((size + 2) // 3):
        return None
    try:
        raw = base64.b64decode(encoded, validate=True)
        if len(raw) != size or hashlib.sha256(raw).hexdigest() != identity.get('sha256'):
            return None
        raw.decode('utf-8')
    except ValueError:
        return None
    return None if b'\0' in raw else raw


class FrozenInputReader:
    def __init__(self, spec):
        self._spec = spec
        self._attempt = spec.get('attempt')
        self._remaining = READ_BYTES
        self._requests = {}
        self._cursors = {}
        self._blobs = {}
        visible = spec.get('readableInputs')
        inputs = spec.get('inputs')
        if not isinstance(self._attempt, str) or not self._attempt:
            return
        if not isinstance(visible, dict) or not isinstance(inputs, dict):
            return
        for key, identity in visible.items():
            if not isinstance(key, str) or not _NAME.fullmatch(key):
                continue
            encoded = inputs.get(key)
            raw = _verified(encoded, identity)
            if raw is not None:
                self._blobs[key] = (raw, encoded, identity['sha256'])

    def resolved_range(self, args, count):
        """Private comparison descriptor for an already validated page; byte units."""
        key = args['key']
        offset = 0 if args['cursor'] is None else self._cursors[args['cursor']][2]
        return self._blobs[key][2], offset, count

    @property
    def remaining_bytes(self) -> int:
        return self._remaining

    def _visible(self, key):
        if key not in self._blobs or self._spec.get('attempt') != self._attempt:
            return False
        raw, encoded, digest = self._blobs[key]
        inputs = self._spec.get('inputs')
        visible = self._spec.get('readableInputs')
        identity = visible.get(key) if isinstance(visible, dict) else None
        return (isinstance(inputs, dict) and inputs.get(key) == encoded
                and isinstance(identity, dict) and type(identity.get('bytes')) is int
                and identity['bytes'] == len(raw) and identity.get('sha256') == digest)

    def inventory(self) -> list:
        return [{'key': key, 'bytes': len(raw), 'sha256': digest, 'mediaType': 'text/plain'}
                for key, (raw, _, digest) in self._blobs.items() if self._visible(key)]

    def invoke(self, args) -> dict:
        request_id = args.get('id') if isinstance(args, dict) else None
        envelope = {'version': 2, 'id': request_id if _short(request_id) else None}

        def blocked(code, detail, step):
            return dict(envelope, kind='blocked', code=code, safeDetail=detail, nextStep=step)

        if not _valid(args):
            return blocked('invalid_request', 'Invalid read_input arguments.', 'Use the v2 read_input schema.')
        if args['version'] != 2:
            return blocked('unsupported_version', 'Expected version 2.', 'Use the advertised version.')
        key, cursor, limit = args['key'], args['cursor'], args['maxBytes']
        params = (key, cursor, limit)
        cached = self._requests.get(request_id)
        if cached and cached[0] != params:
            return blocked('request_conflict', 'Request ID already committed.', 'Choose a new request ID.')
        if not self._visible(key):
            return blocked('input_not_visible', 'Input unavailable.', 'Choose a key from the input inventory.')
        if cached:
            _, page, remaining = cached
            return dict(envelope, kind='ok', data=page.copy(), remaining={'readBytes': remaining})

        raw, _, digest = self._blobs[key]
        offset = 0
        if cursor is not None:
            binding = self._cursors.get(cursor)
            if not binding or binding[:2] != (key, digest):
                return blocked('stale_cursor', 'Invalid input cursor.', 'Restart with a null cursor.')
            offset = binding[2]
        if len(self._requests) >= MAX_REQUESTS:
            return blocked('budget_exhausted', 'Input replay storage full.', 'Stop requesting new input pages.')

        # Non-final decoding leaves only a trailing partial character unconsumed.
        chunk = raw[offset:offset + min(limit, self._remaining)]
        text, count = codecs.utf_8_decode(chunk, 'strict', False)
        end = offset + count
        complete = end == len(raw)
        if not complete and not count:
            if limit < self._remaining:
                return blocked('budget_exhausted', 'Input page too small.', 'Increase maxBytes to at least 4.')
            return blocked('budget_exhausted', 'Input byte allowance exhausted.', 'Stop reading this input.')
        next_cursor = None
        if not complete:
            # This table belongs exclusively to this attempt and protocol version.
            next_cursor = secrets.token_urlsafe(24)
            self._cursors[next_cursor] = (key, digest, end)
        page = {'text': text, 'returnedBytes': count, 'nextCursor': next_cursor, 'complete': complete}
        self._remaining -= count
        self._requests[request_id] = (params, page, self._remaining)
        return dict(envelope, kind='ok', data=page.copy(), remaining={'readBytes': self._remaining})
