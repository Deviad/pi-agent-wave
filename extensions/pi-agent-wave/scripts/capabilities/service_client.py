"""Unwired v2 port. Authentication and the live attachment belong to the launcher."""
import hashlib
import json
import re
import time

_FIELDS = {'version', 'run', 'operation', 'attempt', 'graph', 'node', 'epoch', 'expires', 'service', 'methods'}
_REPLIES = {'ok': {'data', 'remaining'}, 'partial': {'data', 'reason', 'remaining'},
            'blocked': {'code', 'safeDetail', 'nextStep'}, 'failed': {'code', 'retryable'}}


def _encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False)


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate key')
    return result


def _reply(raw, request_id):
    if not isinstance(raw, str) or len(raw.encode()) > 4096:
        raise ValueError('invalid service response')
    reply = json.loads(raw, object_pairs_hook=_unique)
    if (not isinstance(reply, dict) or type(reply.get('version')) is not int or reply['version'] != 2
            or reply.get('id') != request_id or not isinstance(reply.get('kind'), str)
            or reply['kind'] not in _REPLIES
            or reply.keys() != {'version', 'id', 'kind'} | _REPLIES[reply['kind']]):
        raise ValueError('invalid service response')
    for key in ('code', 'safeDetail', 'nextStep', 'reason'):
        if key in reply and not isinstance(reply[key], str):
            raise ValueError('invalid service detail')
    if 'retryable' in reply and type(reply['retryable']) is not bool:
        raise ValueError('invalid retry flag')
    if 'remaining' in reply and (not isinstance(reply['data'], dict) or not isinstance(reply['remaining'], dict)
                                 or not all(type(n) is int and n >= 0 for n in reply['remaining'].values())):
        raise ValueError('invalid service data')
    _encode(reply)  # Reject non-finite numbers, including overflowing exponents.
    return reply


def _handle(value):
    return isinstance(value, str) and re.fullmatch('[A-Za-z0-9_-]{1,128}', value)


class ServiceClient:
    def __init__(self, ledger, context, schemas, attached, *, replaces=None):
        """Trusted schemas map supported read methods to exact opaque handle fields.

        attached() must reauthorize and return (current v2 binding, authenticated
        exchange(name, message)) for this specific session, or raise on denial.
        Never supply a v1 attachment or derive these inputs from a tool call.
        """
        if (not isinstance(context, dict) or context.keys() != _FIELDS
                or type(context['version']) is not int or context['version'] != 2
                or context['run'] != ledger.run or context['attempt'] != ledger.attempt
                or not _handle(context['operation']) or not _handle(context['node'])
                or context['graph'] not in ('research', 'build')
                or not isinstance(context['service'], str)
                or not re.fullmatch('[A-Za-z0-9][A-Za-z0-9_-]{0,54}', context['service'])
                or not isinstance(context['epoch'], str) or not re.fullmatch('[0-9a-f]{32}', context['epoch'])
                or type(context['expires']) is not int or not isinstance(context['methods'], list)
                or not context['methods'] or not all(_handle(m) and m in schemas for m in context['methods'])
                or len(set(context['methods'])) != len(context['methods'])):
            raise ValueError('invalid service binding')
        coordinates = ledger.attempt.split(':', 2)
        if (len(coordinates) != 3 or not coordinates[2].strip() or not _handle(ledger.run)
                or coordinates[:2] != [ledger.run, context['operation']]):
            raise ValueError('service identity mismatch')
        self._ledger = ledger
        self._binding = _encode(context)
        self._service = context['service']
        self._expires = context['expires']
        self._methods = {m: frozenset(schemas[m]) for m in context['methods']}
        reserved = _FIELDS | {'id', 'method', 'params', 'url', 'secret', 'headers', 'token', 'authorization'}
        if any(not _handle(key) or key.lower() in reserved for fields in self._methods.values() for key in fields):
            raise ValueError('invalid service schema')
        operation, epoch = context['operation'], context['epoch']
        self._attached = attached
        self._send = self._authorize()
        ledger.bind_service(operation, epoch, self._binding, replaces)

    def _authorize(self):
        self._ledger.require_current()
        current, send = self._attached()
        if (not callable(send) or _encode(current) != self._binding
                or not self._expires - 3300 <= time.time() < self._expires
                or send is not getattr(self, '_send', send)):
            raise ValueError('inactive service attachment')
        self._ledger.require_current()  # The attachment callback may have retired this attempt.
        return send

    def exchange(self, method, payload, request_id):
        self._authorize()
        if (not _handle(method) or method not in self._methods or not _handle(request_id) or len(request_id) > 64
                or not isinstance(payload, dict) or payload.keys() != self._methods[method]
                or not all(map(_handle, payload.values()))):
            raise ValueError('invalid service request')
        envelope = {'version': 2, 'id': request_id}
        message = _encode(dict(envelope, method=method, params=payload))
        if len(message.encode()) > 4096:
            raise ValueError('service envelope too large')
        digest = hashlib.sha256((self._binding + message).encode()).hexdigest()

        def blocked(code):
            self._authorize()
            return dict(envelope, kind='blocked', code=code, safeDetail='service',
                        nextStep='Stop and reconcile before further requests.')

        try:
            token, cached = self._ledger.claim(request_id, 'service', 1, digest)
        except ValueError as exc:
            if str(exc) not in ('budget_exhausted', 'request_conflict', 'outcome_unknown'):
                raise
            return blocked(str(exc))
        if cached is not None:
            result = _reply(cached, request_id)
        else:
            self._authorize()
            try:
                raw = self._send(self._service, message)
                result = _reply(raw, request_id)
            except (OSError, ValueError, RecursionError):
                return blocked('outcome_unknown')
            self._authorize()
            self._ledger.finish(token, 1, reply=raw)
        self._authorize()
        return result
