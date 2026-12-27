"""Best-effort latest broker milestone. Never serialize a provider or ACP event."""
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import json
import os
import tempfile
import threading
import time

from progress_mailbox import END, LatestMailbox
from progress_accumulator import ProgressAccumulator
from vm_diagnostic import HINTS

_active = ContextVar('progress', default=None)
_work = ContextVar('progress_work', default=None)
_PHASES = frozenset('preparing inline indexed provider returned reads rejected correcting service service_return check check_return preparing_guest guest guest_return submitted finished failed'.split())
_TERMINAL = frozenset(('finished', 'failed'))
# Steady-state publishing cadence: at most four batches per second per attempt.
_INTERVAL = 0.25


def _atomic_write(path, state):
    out = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with out:
            out.write(json.dumps(state).encode())
        os.replace(out.name, path)
    except OSError:
        os.unlink(out.name)
        raise


def _write(path, state):
    # Base and activity samples keep this entry point; the work detail uses
    # _atomic_write directly so a base-writer double never sees a detail dict.
    _atomic_write(path, state)


def _snapshot(state):
    """An immutable copy of the bounded state, including its nested adaptive detail."""
    copy = dict(state)
    if isinstance(copy.get('adaptive'), dict):
        copy['adaptive'] = dict(copy['adaptive'])
    return copy


def _advance(state, mailbox, **changes):
    """The single sequence increment and freeze shared by ordinary and adaptive marks."""
    state.update(changes)
    state['sequence'] += 1
    state['at'] = time.time_ns() // 1_000_000
    if changes.get('phase') == 'provider':
        state['callStartedAt'] = state['at']
    item = _snapshot(state)
    work = _work.get()
    if work is not None:
        # The detail travels inside its base item so coalescing can never split the pair.
        item['_detail'] = work.freeze(state['sequence'])
    mailbox.offer(item)


def _publish(path, mailbox, work_path=None):
    last = 0.0
    while True:
        item = mailbox.take()
        if item is END:
            return
        if item.get('phase') not in _TERMINAL:
            # Coalesce newer samples until the cadence window opens; a terminal
            # value bypasses the delay. Waiting happens here, never on the producer.
            delay = last + _INTERVAL - time.monotonic()
            while delay > 0:
                newer = mailbox.take(delay)
                if newer is END:
                    return
                if newer is not None:
                    item = newer
                    if item.get('phase') in _TERMINAL:
                        break
                delay = last + _INTERVAL - time.monotonic()
        detail = item.pop('_detail', None)
        if detail is not None and work_path is not None:
            # The matching detail lands before its base; an oversized or mismatched
            # detail is dropped, never allowed to hide the base. Best effort only:
            # no detail failure may kill the publisher or delay the base.
            try:
                if (detail['attempt'] == item['attempt'] and detail['sequence'] == item['sequence']
                        and len(json.dumps(detail).encode()) <= 8192):
                    _atomic_write(work_path, detail)
            except Exception:
                pass
        try:
            _write(path, item)
        except OSError:
            pass
        last = time.monotonic()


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
    # One producer, one pending snapshot for the whole attempt. Never wait for I/O.
    mailbox = LatestMailbox()
    state = dict(attempt=hashlib.sha256(key.encode()).hexdigest(), sequence=0, calls=0,
                 snapshot='unknown', reads=0, repeats=0, reason=None, correction=False)
    # Work detail needs an identified private destination; a relative base path has none.
    work = ProgressAccumulator(state['attempt']) if path.is_absolute() else None
    thread = threading.Thread(target=_publish,
                              args=(path.with_name('vm-progress.json'), mailbox,
                                    path.with_name('vm-work.json') if work is not None else None), daemon=True)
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
    token = _active.set((state, mailbox, observer))
    work_token = _work.set(work)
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
        _work.reset(work_token)
        if observer is not None:
            observer.close()
        # The terminal mark already stored the final cumulative snapshot; seal so the
        # consumer drains it and then sees END. Never re-offer or wait on the writer.
        mailbox.close()


def adaptive_progress(snapshot):
    active = _active.get()
    if active:
        state, mailbox, _ = active
        work = _work.get()
        if work is not None:
            # Record before the freeze so the bridge detail and its base share one generation.
            work.adaptive(snapshot.get('event'), snapshot, time.time_ns() // 1_000_000)
        base = {key: snapshot.get(key) for key in ('step', 'event', 'verified', 'verifiedAt', 'callsLeft', 'queued', 'timeLeft')}
        _advance(state, mailbox, adaptive=base)


def work_inspection(mode):
    """Declare the inspection transport once the broker knows it."""
    work = _work.get()
    if work is not None and mode in ('legacy', 'v2'):
        work.inspection = mode


def work_offered(methods, balances=None):
    """Offered but unused tools keep zero counters; absent tools are not instrumented."""
    work = _work.get()
    if work is not None:
        work.offer(methods)
        work.balances(balances)


def work_begin(method, *, deadline_at=None):
    active, work = _active.get(), _work.get()
    if active is None or work is None:
        return
    state, mailbox, _ = active
    work.begin(method, time.time_ns() // 1_000_000, deadline_at=deadline_at)
    _advance(state, mailbox)


def work_complete(kind, outcome, novelty, balances):
    active, work = _active.get(), _work.get()
    if active is None or work is None:
        return
    state, mailbox, _ = active
    work.complete(kind, outcome, novelty, balances, time.time_ns() // 1_000_000)
    _advance(state, mailbox)


def work_adaptive(event, effective):
    """One bounded adaptive observation; the detail projects it only when complete and valid."""
    active, work = _active.get(), _work.get()
    if active is None or work is None:
        return
    state, mailbox, _ = active
    work.adaptive(event, effective, time.time_ns() // 1_000_000)
    _advance(state, mailbox)


def provider_call():
    active = _active.get()
    return active[0]['calls'] if active else 0


def mark(phase, *, reads=0, repeats=0, reason=None, controller=None):
    active = _active.get()
    if active is None or phase not in _PHASES:
        return
    state, mailbox, _ = active
    if controller is not None and 'adaptive' in state:
        balances = controller.observed_balances()
        state['adaptive'].update(callsLeft=balances['callsLeft'], timeLeft=balances['timeLeft'])
        work = _work.get()
        if work is not None:
            work.refresh_adaptive(balances)
    if phase in ('inline', 'indexed'):
        state['snapshot'] = phase
    elif phase == 'provider':
        state['calls'] += 1
    elif phase == 'returned' and state.get('phase') == 'provider':
        work = _work.get()
        if work is not None:
            work.completed_calls += 1
    elif phase == 'reads':
        state.update(reads=reads, repeats=repeats)
    elif phase == 'rejected' and reason in HINTS:
        if reads:
            state.update(reads=reads, repeats=repeats)
        state['reason'] = reason
    elif phase == 'correcting':
        state['correction'] = True
    if phase == 'submitted':
        work = _work.get()
        if work is not None:
            work.milestone('proposal_submitted', time.time_ns() // 1_000_000)
    _advance(state, mailbox, phase=phase)
