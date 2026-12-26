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


class _Activity:
    """One latest sample per attempt. Only the publisher waits for filesystem I/O."""

    def __init__(self, path, state):
        self.path = path.with_name('vm-activity.json')
        self.state = state
        self.changed = threading.Condition()
        self.latest = None
        self.closed = False

    def observe(self, call, timestamp):
        with self.changed:
            if self.closed or self.state['calls'] != call or self.state['phase'] != 'provider':
                return
            self.latest = dict(attempt=self.state['attempt'], call=call, lastEventAt=timestamp)
            self.changed.notify()

    def listen(self, reader, call):
        try:
            self.observe(call, None)
            while data := os.read(reader, 4096):
                if b'.' in data:
                    self.observe(call, time.time_ns() // 1_000_000)
        except OSError:
            pass
        finally:
            os.close(reader)

    def publish(self):
        while True:
            with self.changed:
                self.changed.wait_for(lambda: self.closed or self.latest is not None)
                if self.closed:
                    return
                sample, self.latest = self.latest, None
            if sample['call'] == self.state['calls']:
                try:
                    _write(self.path, sample)
                except OSError:
                    pass

    def close(self):
        with self.changed:
            self.closed = True
            self.changed.notify()


@contextmanager
def activity(native, env):
    active = _active.get()
    observer = active[2] if active and native else None
    if observer is None:
        yield None
        return
    reader = writer = None
    try:
        reader, writer = os.pipe()
        os.set_blocking(writer, False)
        threading.Thread(target=observer.listen, args=(reader, provider_call()), daemon=True).start()
    except (OSError, RuntimeError):
        if reader is not None:
            os.close(reader)
        if writer is not None:
            os.close(writer)
        yield None
        return
    try:
        env['WAVE_ACTIVITY_FD'] = str(writer)
        yield writer
    finally:
        # EOF releases the reader even on timeout; never join a telemetry thread.
        os.close(writer)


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
    observer = _Activity(path, state)
    try:
        threading.Thread(target=observer.publish, daemon=True).start()
    except (RuntimeError, OSError):
        observer = None
    token = _active.set((state, pending, observer))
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
        if observer is not None:
            observer.close()
        pending.put_nowait(None)


def adaptive_progress(snapshot):
    active = _active.get()
    if active:
        state, pending, _ = active
        if state['sequence'] < 96:
            state.update(adaptive=snapshot, sequence=state['sequence'] + 1, at=time.time_ns() // 1_000_000)
            pending.put_nowait(state.copy())


def provider_call():
    active = _active.get()
    return active[0]['calls'] if active else 0


def mark(phase, *, reads=0, repeats=0, reason=None):
    active = _active.get()
    if active is None or phase not in _PHASES:
        return
    state, pending, _ = active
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
