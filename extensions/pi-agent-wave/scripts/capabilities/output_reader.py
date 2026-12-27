"""Private check output for one serialized v2 broker attempt."""
import base64
import math
import re
import secrets
import time
from typing import Callable

from .frozen_input_reader import _short

STREAM_BYTES = 64 * 1024
PAGE_BYTES = 4096
MAX_REQUESTS = 65536
_STREAMS = {'stdout', 'stderr'}
_FIELDS = {'version', 'id', 'handle', 'stream', 'cursor'}
_CONTROLS = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x09\x0b-\x1f\x7f-\x9f]')


def _decode(value):
    if not isinstance(value, str) or len(value) > 4 * ((STREAM_BYTES + 2) // 3):
        raise ValueError('Invalid output encoding')
    raw = base64.b64decode(value, validate=True)
    if base64.b64encode(raw).decode() != value:
        raise ValueError('Invalid output encoding')
    return raw


def _prepare(stream, clean):
    if (not isinstance(stream, dict) or stream.keys() != {'head', 'tail', 'omitted', 'binary'}
            or type(stream['binary']) is not bool or type(stream['omitted']) is not int
            or not 0 <= stream['omitted'] < 2**63):
        raise ValueError('Invalid output stream')
    head, tail = _decode(stream['head']), _decode(stream['tail'])
    size = len(head) + len(tail)
    if size > STREAM_BYTES:
        raise ValueError('Output stream too large')
    omitted = stream['omitted']
    parts = (head, tail) if omitted else (head + tail,)
    binary = stream['binary'] or any(b'\0' in part for part in parts)
    try:
        texts = [] if binary else [part.decode() for part in parts if part]
    except UnicodeDecodeError:
        binary, texts = True, []
    # Never join across loss or split a secret across pages before redaction.
    texts = [_CONTROLS.sub('', clean(_CONTROLS.sub('', text))) for text in texts]
    if sum(len(text.encode()) for text in texts) > STREAM_BYTES:
        raise ValueError('Sanitized output stream too large')
    return dict(retainedBytes=size, omittedBytes=omitted, binary=binary), texts


def _chunks(text):
    start = used = 0
    for index, char in enumerate(text):
        # Bound both JSON transports, reserving room for metadata, IDs and budgets.
        width = 2 if char in ('"', '\\', '\n') else 1 if char.isascii() else 6 if ord(char) <= 0xffff else 12
        if used + width > PAGE_BYTES - 768:
            yield text[start:index]
            start, used = index, 0
        used += width
    yield text[start:]


class OutputReader:
    def __init__(self, attempt: str, deadline: float, clean: Callable[[str], str]):
        if not isinstance(attempt, str) or not attempt or not math.isfinite(deadline):
            raise ValueError('Invalid output attempt')
        self._deadline = deadline
        self._clean = clean
        self._pages = {}
        self._requests = {}

    def retain(self, streams) -> dict:
        if not isinstance(streams, dict) or streams.keys() != _STREAMS:
            raise ValueError('Expected stdout and stderr')
        prepared = {name: _prepare(value, self._clean) for name, value in streams.items()}
        handle = secrets.token_urlsafe(24)
        result: dict = {'handle': handle}
        for name, (metadata, texts) in prepared.items():
            result[name] = metadata
            remaining = sum(len(text.encode()) for text in texts)
            pieces = [(segment, piece) for segment, text in enumerate(texts) for piece in _chunks(text)] or [(0, '')]
            cursor = None
            offset = 0
            for index, (segment, piece) in enumerate(pieces):
                if index and segment != pieces[index - 1][0]:
                    offset = 0
                following = secrets.token_urlsafe(24) if index + 1 < len(pieces) else None
                count = len(piece.encode())
                remaining -= count
                lost = metadata['binary'] or metadata['omittedBytes'] > 0
                page = dict(metadata, returnedBytes=count, nextCursor=following,
                            complete=not lost and following is None)
                if not metadata['binary']:
                    page['text'] = piece
                # The attempt-local handle fixes immutable content; each cursor names one position.
                self._pages[handle, name, cursor] = ('partial' if lost else 'ok', page, remaining, (segment, offset))
                offset += count
                cursor = following
        return result

    def resolved_range(self, args, count):
        """Position in sanitized retained bytes, never joining across omission."""
        segment, offset = self._pages[args['handle'], args['stream'], args['cursor']][3]
        return segment, offset, count

    def invoke(self, args) -> dict:
        request_id = args.get('id') if isinstance(args, dict) else None
        envelope = {'version': 2, 'id': request_id if _short(request_id) else None}

        def blocked(code, detail, step):
            return dict(envelope, kind='blocked', code=code, safeDetail=detail, nextStep=step)

        if (not isinstance(args, dict) or args.keys() != _FIELDS or type(args['version']) is not int
                or not _short(request_id) or not _short(args['handle'])
                or not isinstance(args['stream'], str) or args['stream'] not in _STREAMS
                or not (args['cursor'] is None or _short(args['cursor']))):
            return blocked('invalid_request', 'Invalid output arguments.', 'Use the v2 output schema.')
        if args['version'] != 2:
            return blocked('unsupported_version', 'Expected version 2.', 'Use the advertised version.')
        if time.monotonic() >= self._deadline:
            return blocked('output_expired', 'Output expired.', 'Report the evidence gap.')
        params = args['handle'], args['stream'], args['cursor']
        if request_id in self._requests and self._requests[request_id] != params:
            return blocked('request_conflict', 'Request ID already committed.', 'Choose a new request ID.')
        if params not in self._pages:
            if args['cursor'] is not None:
                return blocked('stale_cursor', 'Invalid output cursor.', 'Restart with a null cursor.')
            return blocked('stale_handle', 'Output unavailable.', 'Use a retained check handle.')
        if request_id not in self._requests and len(self._requests) >= MAX_REQUESTS:
            return blocked('budget_exhausted', 'Output replay storage full.', 'Stop requesting output pages.')
        self._requests[request_id] = params
        kind, page, remaining, _ = self._pages[params]
        return dict(envelope, kind=kind, data=page.copy(), remaining={'outputBytes': remaining})
