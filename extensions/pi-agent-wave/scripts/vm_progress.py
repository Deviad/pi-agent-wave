"""Best-effort latest broker milestone. Never serialize a provider or ACP event."""
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import json
import os
import queue
import tempfile
import threading
import time

from vm_diagnostic import HINTS

_active = ContextVar('progress', default=None)
_PHASES = frozenset('preparing inline indexed provider returned reads rejected correcting service service_return check check_return preparing_guest guest guest_return submitted finished failed'.split())


def _write(path, state):
    out = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with out:
            out.write(json.dumps(state).encode())
        os.replace(out.name, path)
    except OSError:
        os.unlink(out.name)
        raise


def _publish(path, pending):
    while True:
        item = pending.get()
        if item is None:
            return
        try:
            _write(path, item)
        except OSError:
            pass


@contextmanager
def tracking(path, key):
    # One producer, at most 96 transitions plus the stop marker. Never wait for I/O.
    pending = queue.Queue(maxsize=97)
    state = dict(attempt=hashlib.sha256(key.encode()).hexdigest(), sequence=0, calls=0,
                 snapshot='unknown', reads=0, repeats=0, reason=None, correction=False)
    thread = threading.Thread(target=_publish, args=(path.with_name('vm-progress.json'), pending), daemon=True)
    try:
        thread.start()
    except (RuntimeError, OSError):
        yield
        return
    token = _active.set((state, pending))
    try:
        mark('preparing')
        yield
    except Exception:
        mark('failed')
        raise
    else:
        mark('finished')
    finally:
        _active.reset(token)
        pending.put_nowait(None)


def provider_call():
    active = _active.get()
    return active[0]['calls'] if active else 0


def mark(phase, *, reads=0, repeats=0, reason=None):
    active = _active.get()
    if active is None or phase not in _PHASES:
        return
    state, pending = active
    if state['sequence'] >= 96:
        return
    if phase in ('inline', 'indexed'):
        state['snapshot'] = phase
    elif phase == 'provider':
        state['calls'] += 1
    elif phase == 'reads':
        state.update(reads=reads, repeats=repeats)
    elif phase == 'rejected' and reason in HINTS:
        if reads:
            state.update(reads=reads, repeats=repeats)
        state['reason'] = reason
    elif phase == 'correcting':
        state['correction'] = True
    state.update(sequence=state['sequence'] + 1, phase=phase, at=time.time_ns() // 1_000_000)
    pending.put_nowait(state.copy())
