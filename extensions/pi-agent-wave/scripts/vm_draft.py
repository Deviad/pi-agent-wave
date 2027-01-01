"""Lossy display-only transcript pipe. Never route its contents to ACP or to a provider."""
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from itertools import chain
import json
import os
import re
import select
import threading
import time

import vm_evidence as evidence
from vm_progress import _write, provider_call

_pipe = ContextVar('draft_pipe', default=None)
_CAPS = {'request': 16384, 'proposal': 16384, 'tool': 16384, 'text': 8192, 'reasoning': 8192,
         'check': 4096, 'check_return': 4096, 'service': 4096, 'service_return': 4096}
_KINDS = frozenset(_CAPS)
_TOTAL = 48000
_RAW = 65536
_BYTES = 104000
_FRAGMENTS = 256
# ECMAScript trimEnd, after control removal.
_TRAILING = ('\ufeff \n\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006'
             '\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000')
_STREAMING = frozenset(('text', 'reasoning'))
_EOF = object()
_IDLE_SECONDS = 0.25
_UNSAFE = re.compile(r'[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]')
_SURROGATE = re.compile(r'[\ud800-\udfff]')
_KEY_END = re.compile(r'-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----\Z', re.I)
# Match the shared sanitizer's assignment grammar, but distinguish open quotes
# (including backslash-newline) from completed values at a streaming boundary.
_FIELD = r'''\b[\w-]{0,80}(?:password|passwd|secret|token|api[-_]?key|private[-_]?key|session[-_]?id)['"]?'''
_QUOTED = re.compile(_FIELD + r'''\s*[:=]\s*(?:"(?:\\.|[^"\\])*(?:"|\\?\Z)|'(?:\\.|[^'\\])*(?:'|\\?\Z))''', re.I | re.S)
_DANGLING = re.compile(r'''(?:\bbearer|\b(?:proxy-authorization|authorization|cookie|set-cookie)['"]?|''' +
                       _FIELD + r'''(?:\s*[:=])?)\s*\Z''', re.I)


# An internal tab may separate words or splice a credential. Mask that line
# and its possible header folds, without treating indentation alone as suspect.
_TAB_RECORD = re.compile(r'^[ \t]*[^ \t\n][^\t\n]*\t[^\n]*(?:\n[ \t][^\n]*)*', re.M)


def _normalize(value):
    return _UNSAFE.sub('', _SURROGATE.sub('\ufffd', value))


def _unfinished(value, multiline):
    if _DANGLING.search(value):
        return True
    if any(not _KEY_END.search(m[0]) for m in evidence._KEY.finditer(value)):
        return True
    if any(m.end() == len(value) for m in _QUOTED.finditer(value)):
        return True
    # A header may consume any following indented lines. Wait for a complete
    # non-continuation, even when the first token of that line spans frames.
    if any(m.end() == len(value) - 1 for pattern in (evidence._HEADER, _TAB_RECORD)
           for m in pattern.finditer(value)):
        return True
    for secret in multiline:
        first = secret[:secret.index('\n') + 1]
        start = value.find(first)
        while start >= 0:
            if secret.startswith(value[start:]) and len(value) - start < len(secret):
                return True
            start = value.find(first, start + 1)
    return False


def _sanitize(value, clean, known):
    # Broker envelopes can encode delimiters, newlines and controls inside JSON
    # strings. Inspect decoded fields too, retaining original formatting when safe.
    if value.lstrip().startswith(('{', '[')):
        try:
            parsed = json.loads(value)
        except (ValueError, RecursionError):
            pass  # Free-form text or program, not a complete envelope.
        else:
            def redact(item):
                if isinstance(item, dict):
                    result = {}
                    for key, field in item.items():
                        name = _normalize(key).replace('\t', '')
                        # A header consumes the rest of a plain line. Mask the
                        # header name too so sibling JSON fields survive.
                        if evidence._HEADER.search(name + ':'):
                            result[evidence.MASK] = evidence.MASK
                        else:
                            result[redact(key)] = evidence.MASK if evidence._FIELD.search(name) else redact(field)
                    return result
                if isinstance(item, list):
                    return [redact(v) for v in item]
                if isinstance(item, str):
                    return _mask(_normalize(item), clean, known)
                return item
            safe = redact(parsed)
            if safe != parsed:
                value = json.dumps(safe, ensure_ascii=False)
    return _mask(value, clean, known)


def _views(value):
    yield value, None
    if '\t' not in value:
        return
    # Still match known and multiline secrets across removed tabs.
    yield value.replace('\t', ''), [i for i, char in enumerate(value) if char != '\t']


def _spans(value, known):
    spans = []
    for pattern in (_TAB_RECORD, evidence._KEY, evidence._HEADER, evidence._ASSIGN, _QUOTED, evidence._TOKEN):
        spans.extend((m.start(), m.end(), evidence.MASK) for m in pattern.finditer(value))
    for secret in known:
        start = value.find(secret)
        while start >= 0:
            spans.append((start, start + len(secret), evidence.MASK))
            start = value.find(secret, start + 1)
    spans.extend((m.end(1), m.end() - 1, evidence.MASK) for m in evidence._URL.finditer(value))
    spans.extend((m.start(), m.end(), '[host-path]') for m in evidence._HOST.finditer(value))
    return spans


def _mask(value, clean, known):
    # Replacing a partial match first can destroy the prefix of a longer secret.
    spans = []
    for view, offsets in _views(value):
        for start, stop, mask in _spans(view, known):
            if offsets is not None:
                start, stop = offsets[start], offsets[stop - 1] + 1
            spans.append((start, stop, mask))
    pieces, end = [], 0
    for start, stop, mask in sorted(spans):
        if start >= end:
            pieces.extend((value[end:start], mask))
        end = max(end, stop)
    pieces.append(value[end:])
    return _normalize(clean(''.join(pieces).replace('\t', '')))


def _units(text):
    return len(text.encode('utf-16-le')) // 2


def _suffix(text, budget, measure):
    """Find the first scalar boundary that fits, preferring complete lines."""
    low, high = 0, len(text)
    while low < high:
        mid = (low + high) // 2
        if measure(text[mid:]) > budget:
            low = mid + 1
        else:
            high = mid
    if low and text[low - 1] != '\n':
        newline = text.find('\n', low)
        if 0 <= newline < len(text) - 1:
            low = newline + 1
    return text[low:]


class _Window:
    def __init__(self, call):
        self.call = call
        self.fragments = []
        self.rolled = self.omitted = False
        self.visible = None
        self.body = ()

    def append(self, identity, kind, text):
        if not text:
            return
        if self.fragments and self.fragments[-1][0] is identity:
            text = self.fragments.pop()[2] + text
        self.fragments.append((identity, kind, text))
        self._trim(_CAPS[kind], identity)
        self._trim(_TOTAL)
        if len(self.fragments) > _FRAGMENTS:
            del self.fragments[:-_FRAGMENTS]
            self.rolled = True

    def _trim(self, budget, identity=None):
        kept = []
        for entry, kind, text in reversed(self.fragments):
            if identity is None or entry is identity:
                size = _units(text)
                if size > budget:
                    text = _suffix(text, budget, _units) if budget else ''
                    self.rolled = True
                    budget = 0  # Never backfill a whole-line cut with older fragments.
                else:
                    budget -= size
            if text:
                kept.append((entry, kind, text))
        self.fragments = kept[::-1]

    def snapshot(self, digest, sequence):
        now = int(time.time() * 1000)
        while True:
            body = tuple((kind, text.rstrip(_TRAILING)) for _, kind, text in self.fragments)
            visible = now if body and body != self.body else self.visible
            state = dict(attempt=digest, call=self.call, sequence=sequence,
                         entries=[dict(kind=k, text=t) for _, k, t in self.fragments],
                         rolled=self.rolled, omitted=self.omitted, truncated=self.rolled or self.omitted,
                         visibleAt=visible)
            excess = len(json.dumps(state).encode()) - _BYTES
            if excess <= 0:
                self.body, self.visible = body, visible
                return state
            self.rolled = True
            entry, kind, text = self.fragments.pop(0)
            budget = len(json.dumps(text)) - excess
            if budget > 2:
                tail = _suffix(text, budget, lambda s: len(json.dumps(s)))
                if tail:
                    self.fragments.insert(0, (entry, kind, tail))


class _Pipe:
    def __init__(self, fd):
        self.fd = fd
        self.lost_call = None

    def send(self, call, frames):
        if self.lost_call is not None and call <= self.lost_call:
            return False
        for frame in frames:
            data = frame.encode()
            try:
                if os.write(self.fd, data) == len(data):
                    continue
            except OSError:
                pass
            # Never let another envelope terminate a partially delivered one.
            self.lost_call = call
            return False
        return True


def _listen_events(reader, idle_seconds=_IDLE_SECONDS):
    """Yield pipe frame lines, None on an idle select timeout, and _EOF once."""
    try:
        fd = reader.fileno()
        os.fstat(fd)
    except Exception:
        fd = None
    if fd is None:
        yield from chain(reader, (_EOF,))
        return
    buffer = bytearray()
    try:
        while True:
            ready, _, _ = select.select([fd], [], [], idle_seconds)
            if not ready:
                yield None
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                yield _EOF
                return
            buffer.extend(chunk)
            while True:
                newline = buffer.find(b'\n')
                if newline < 0:
                    break
                line = bytes(buffer[:newline + 1])
                del buffer[:newline + 1]
                yield line
            if len(buffer) > 65536:
                yield _EOF
                return
    except (OSError, ValueError):
        return


def _listen(reader, target, digest, pipe=None):
    with reader:
        try:
            clean = evidence.sanitizer(target.parent)
            known = tuple(filter(None, map(_normalize, evidence._known(target.parent))))
            known += tuple(s.replace('\t', '') for s in known if '\t' in s and s.strip('\t'))
            multiline = [s for s in known if '\n' in s]
            window = _Window(0)
            pending, active = {}, {}
            partial_raw, partial_clean = {}, {}
            sequence = 0
            # Recheck loss at EOF even if the failed write was the last frame.
            for raw in _listen_events(reader):
                if raw is None:
                    changed = False
                    for mode in _STREAMING:
                        buffer = pending.get(mode)
                        identity = active.get(mode)
                        if not buffer or identity is None:
                            continue
                        flushed_raw = partial_raw.get(mode, 0)
                        remaining = buffer[flushed_raw:]
                        if '\n' in remaining or '\t' in remaining:
                            continue
                        ws = remaining.rfind(' ')
                        if ws <= 0:
                            continue
                        cut_local = ws
                        while cut_local > 0 and remaining[cut_local - 1] in ' \t=:\'"\\':
                            cut_local -= 1
                        cut = flushed_raw + cut_local
                        if cut <= flushed_raw:
                            continue
                        value = _normalize(buffer[:cut])
                        if any(_unfinished(view, multiline) for view, _ in _views(value)):
                            continue
                        clean_full = _sanitize(value, clean, known)
                        prior = partial_clean.get(mode, '')
                        if not clean_full.startswith(prior):
                            continue
                        window.append(identity, mode, clean_full[len(prior):])
                        partial_raw[mode] = cut
                        partial_clean[mode] = clean_full
                        changed = True
                    if changed:
                        sequence += 1
                        state = window.snapshot(digest, sequence)
                        try:
                            _write(target, state)
                        except OSError:
                            pass
                    continue
                call, mode, delta = json.loads(raw) if raw is not _EOF else (window.call, None, None)
                if call < window.call:
                    continue
                changed = call > window.call
                if changed:
                    window = _Window(call)
                    pending.clear()
                    active.clear()
                    partial_raw.clear()
                    partial_clean.clear()
                if pipe is not None and pipe.lost_call == call and not window.omitted:
                    window.omitted = changed = True
                if mode in _KINDS and isinstance(delta, str):
                    buffer = pending.get(mode, '')
                    if delta == '':
                        pending.pop(mode, None)
                        identity = active.pop(mode, None)
                        prior_raw = partial_raw.pop(mode, 0)
                        prior = partial_clean.pop(mode, '')
                        if buffer:
                            clean_full = _sanitize(_normalize(buffer), clean, known)
                            if prior_raw == 0:
                                window.append(identity, mode, clean_full)
                            elif clean_full.startswith(prior):
                                window.append(identity, mode, clean_full[len(prior):])
                            else:
                                window.omitted = True
                            changed = True
                    elif buffer is not None:
                        identity = active.setdefault(mode, object())
                        parts = delta.split('\n') if mode in _STREAMING else [delta]
                        for i, part in enumerate(parts):
                            complete = i < len(parts) - 1
                            if len(buffer) + len(part) + complete > _RAW:
                                # A missing delimiter could be anywhere in the discarded
                                # region. Only this mode's terminator is now definitive.
                                buffer = None
                                partial_raw[mode] = 0
                                partial_clean[mode] = ''
                                changed = changed or not window.omitted
                                window.omitted = True
                                break
                            buffer += part
                            if complete:
                                buffer += '\n'
                                value = _normalize(buffer)
                                if not any(_unfinished(view, multiline) for view, _ in _views(value)):
                                    prior_raw = partial_raw.get(mode, 0)
                                    prior = partial_clean.get(mode, '')
                                    clean_full = _sanitize(value, clean, known)
                                    if prior_raw == 0:
                                        window.append(identity, mode, clean_full)
                                    elif clean_full.startswith(prior):
                                        window.append(identity, mode, clean_full[len(prior):])
                                    else:
                                        window.omitted = True
                                    buffer = ''
                                    partial_raw[mode] = 0
                                    partial_clean[mode] = ''
                                    changed = True
                        pending[mode] = buffer
                if changed:
                    sequence += 1
                    state = window.snapshot(digest, sequence)
                    try:
                        _write(target, state)
                    except OSError:
                        pass
                if raw is _EOF:
                    break
        except (OSError, ValueError, TypeError, RecursionError, RuntimeError):
            return


@contextmanager
def preview(path, digest):
    fd = reader = writer = None
    try:
        fd, writer = os.pipe()
        reader = os.fdopen(fd, 'rb')
        os.set_blocking(writer, False)
        pipe = _Pipe(writer)
        thread = threading.Thread(target=_listen, args=(reader, path.with_name('vm-draft.json'), digest, pipe), daemon=True)
        thread.start()
    except (OSError, RuntimeError):
        with suppress(OSError, RuntimeError):
            if reader is not None:
                reader.close()
            elif fd is not None:
                os.close(fd)
        if writer is not None:
            with suppress(OSError, RuntimeError):
                os.close(writer)
        yield
        return
    token = _pipe.set(pipe)
    try:
        yield
    finally:
        _pipe.reset(token)
        with suppress(OSError, RuntimeError):
            os.close(writer)
        with suppress(OSError, RuntimeError):
            thread.join(2)


def _frames(call, mode, text):
    for start in range(0, len(text), 64):
        yield json.dumps([call, mode, text[start:start + 64]]) + '\n'
    yield json.dumps([call, mode, '']) + '\n'


def publish(mode, text):
    """Broker-side transcript entry. Lossy: a full pipe drops the rest, never waits."""
    call = provider_call()
    if not call or mode not in _KINDS or not isinstance(text, str):
        return
    pipe = _pipe.get()
    if pipe is not None:
        pipe.send(call, _frames(call, mode, text))


def begin(call, native, env):
    pipe = _pipe.get()
    if pipe is None:
        return {}
    marker = _frames(call, 'native' if native else 'cli', '')
    if not pipe.send(call, marker) or not native:
        return {}
    env.update(WAVE_DRAFT_FD=str(pipe.fd), WAVE_DRAFT_CALL=str(call))
    return {'pass_fds': (pipe.fd,)}
