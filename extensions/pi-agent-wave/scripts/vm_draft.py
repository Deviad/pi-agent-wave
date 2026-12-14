"""Lossy display-only pipe. Never route its contents to ACP or to a provider."""
from contextlib import contextmanager
from contextvars import ContextVar
import json
import os
import re
import threading

from vm_evidence import sanitizer
from vm_progress import _write

_pipe = ContextVar('draft_pipe', default=None)
# Ambiguous proposal, wire format, terminal escape or credential: suppress the rest of the call.
_UNSAFE = re.compile(r'(?i)[{}\[\]<>`\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|^\s*(?:data:|["\']|---)|\b(?:bearer|password|authorization|cookie|secret|token|api.key|credential|private.key)\b')


def _listen(reader, target, digest):
    with reader:
        try:
            clean = sanitizer(target.parent)
            current = sequence = 0
            for raw in reader:
                call, mode, delta = json.loads(raw)
                if call < current:
                    continue
                if call > current:
                    current = call
                    text = pending = ''
                    blocked = truncated = False
                    cli = mode == 'cli'
                elif blocked or cli:
                    continue
                if mode == 'text':
                    pending += delta
                    if len(pending) > 8192:
                        blocked = truncated = True
                    while not blocked and '\n' in pending:
                        line, pending = pending.split('\n', 1)
                        if _UNSAFE.search(line) or clean(line) != line:
                            blocked = True
                            break
                        text += line + '\n'
                        if len(text) > 8192:
                            text = text[:8192]
                            blocked = truncated = True
                sequence += 1
                _write(target, dict(attempt=digest, call=current, sequence=sequence, text=text,
                                    truncated=truncated, finalOnly=cli))
        except (OSError, ValueError, TypeError, RecursionError):
            return


@contextmanager
def preview(path, digest):
    reader = writer = None
    try:
        fd, writer = os.pipe()
        reader = os.fdopen(fd, 'rb')
        os.set_blocking(writer, False)
        threading.Thread(target=_listen, args=(reader, path.with_name('vm-draft.json'), digest), daemon=True).start()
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
