"""Lossy display-only transcript pipe. Never route its contents to ACP or to a provider."""
from contextlib import contextmanager
from contextvars import ContextVar
import json
import os
import re
import threading

from vm_evidence import sanitizer
from vm_progress import _write, provider_call

_pipe = ContextVar('draft_pipe', default=None)
_KINDS = frozenset('request reasoning text tool proposal check check_return service service_return'.split())
_CAPS = {'request': 16384, 'proposal': 16384, 'tool': 16384, 'text': 8192, 'reasoning': 8192,
         'check': 4096, 'check_return': 4096, 'service': 4096, 'service_return': 4096}
_TOTAL = 48000
_BIDI = re.compile(r'[\u202a-\u202e\u2066-\u2069]')
# Streaming modes grow an entry line by line; entry modes flush once on the empty-chunk terminator.
_STREAMING = frozenset(('text', 'reasoning'))


def _listen(reader, target, digest):
    with reader:
        try:
            clean = sanitizer(target.parent)
            current = sequence = total = 0
            entries, pending, live, rawbuf = [], {}, {}, {}
            capped = set()
            truncated = blocked = False

            def sanitize(value):
                return _BIDI.sub('', clean(value))

            def append(kind, text):
                nonlocal total, truncated, blocked
                cap = _CAPS[kind]
                if len(text) > cap:
                    text = text[:cap]
                    truncated = True
                if total + len(text) > _TOTAL:
                    text = text[:max(0, _TOTAL - total)]
                    truncated = blocked = True
                total += len(text)
                entries.append(dict(kind=kind, text=text))

            for raw in reader:
                call, mode, delta = json.loads(raw)
                if call < current:
                    continue
                if call > current:
                    current, total = call, 0
                    entries, pending, live, rawbuf = [], {}, {}, {}
                    capped = set()
                    truncated = blocked = False
                if mode in ('native', 'cli'):
                    pass
                elif blocked or mode not in _KINDS or not isinstance(delta, str):
                    continue
                elif delta == '':
                    buffer = pending.pop(mode, '')
                    live.pop(mode, None)
                    if buffer and mode not in capped:
                        append(mode, sanitize(buffer))
                elif mode in _STREAMING:
                    if mode in capped:
                        continue
                    pending[mode] = pending.get(mode, '') + delta
                    if len(pending[mode]) > _CAPS[mode]:
                        truncated = True
                        capped.add(mode)
                        pending[mode] = pending[mode][:_CAPS[mode]]
                    while '\n' in pending[mode]:
                        line, pending[mode] = pending[mode].split('\n', 1)
                        entry = live.get(mode)
                        if entry is None:
                            entry = dict(kind=mode, text='')
                            live[mode] = entry
                            entries.append(entry)
                            rawbuf[mode] = ''
                        rawbuf[mode] += line + '\n'
                        entry['text'] = sanitize(rawbuf[mode])
                        if len(entry['text']) > _CAPS[mode]:
                            entry['text'] = entry['text'][:_CAPS[mode]]
                            truncated = True
                            capped.add(mode)
                        total = sum(len(item['text']) for item in entries)
                        if total > _TOTAL:
                            truncated = blocked = True
                else:
                    if mode in capped:
                        continue
                    pending[mode] = pending.get(mode, '') + delta
                    if len(pending[mode]) > _CAPS[mode]:
                        pending[mode] = pending[mode][:_CAPS[mode]]
                        truncated = True
                        capped.add(mode)
                sequence += 1
                _write(target, dict(attempt=digest, call=current, sequence=sequence,
                                    entries=entries, truncated=truncated))
        except (OSError, ValueError, TypeError, RecursionError):
            return


@contextmanager
def preview(path, digest):
    reader = writer = None
    thread = None
    try:
        fd, writer = os.pipe()
        reader = os.fdopen(fd, 'rb')
        os.set_blocking(writer, False)
        thread = threading.Thread(target=_listen, args=(reader, path.with_name('vm-draft.json'), digest), daemon=True)
        thread.start()
    except (OSError, RuntimeError):
        if reader is not None:
            reader.close()
        if writer is not None:
            os.close(writer)
        yield
        return
    token = _pipe.set(writer)
    try:
        yield
    finally:
        _pipe.reset(token)
        os.close(writer)
        if thread is not None:
            thread.join(2)


def _frames(call, mode, text):
    for start in range(0, len(text), 64):
        yield json.dumps([call, mode, text[start:start + 64]]) + '\n'
    yield json.dumps([call, mode, '']) + '\n'


def _write_frames(frames):
    fd = _pipe.get()
    if fd is None:
        return
    for frame in frames:
        data = frame.encode()
        try:
            if os.write(fd, data) != len(data):
                return
        except OSError:
            return


def publish(mode, text):
    """Broker-side transcript entry. Lossy: a full pipe drops the rest, never waits."""
    call = provider_call()
    if not call or mode not in _KINDS or not isinstance(text, str):
        return
    _write_frames(_frames(call, mode, text))


def begin(call, native, env):
    fd = _pipe.get()
    if fd is None:
        return {}
    try:
        os.write(fd, (json.dumps([call, 'native' if native else 'cli', '']) + '\n').encode())
    except OSError:
        return {}
    if not native:
        return {}
    env.update(WAVE_DRAFT_FD=str(fd), WAVE_DRAFT_CALL=str(call))
    return {'pass_fds': (fd,)}
