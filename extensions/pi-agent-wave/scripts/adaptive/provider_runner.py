"""One adaptive invocation. Only complete, in-budget replies reach the broker decoder."""
import os
import selectors
import signal
import subprocess
import time

from call_policy import CallStop


_OUTPUT_LIMIT = 4 * 1024 * 1024


def _alive(group):
    try:
        os.killpg(group, 0)
    except ProcessLookupError:
        return False
    return True


def _reap(child, max_grace_s=None):
    if max_grace_s is None:
        schedule = ((signal.SIGTERM, .1), (signal.SIGKILL, .5))
    else:
        budget_s = max(.05, float(max_grace_s))
        schedule = ((signal.SIGTERM, budget_s * .25), (signal.SIGKILL, budget_s * .75))
    for sig, grace in schedule:
        if child.poll() is not None and not _alive(child.pid):
            return
        try:
            os.killpg(child.pid, sig)
        except ProcessLookupError:
            pass
        until = time.monotonic() + grace
        while time.monotonic() < until:
            if child.poll() is not None and not _alive(child.pid):
                return
            time.sleep(.005)
    raise ValueError('adaptive_provider_liveness_unknown')


def _boundary(budget, cancelled, emit, lease=None, clock=time.monotonic_ns):
    if cancelled():
        return 'cancelled'
    action = budget.observe()
    if action['events']:
        emit(action['events'])  # in-memory events only; never render on this thread
    if action['stop']:
        return action['stop']
    if lease is not None and clock() >= lease['deadline_ns']:
        return 'lease_timeout'
    return None


class ProviderRunner:
    def run(self, argv, payload, env, pass_fds, budget, cancelled, emit, *, instruction=None, lease=None):
        clock = getattr(budget, '_clock', None) or time.monotonic_ns
        reap_s = None
        if lease is not None:
            if (not isinstance(lease, dict) or type(lease.get('deadline_ns')) is not int
                    or type(lease.get('reap_max_ns')) is not int or lease['reap_max_ns'] <= 0):
                raise ValueError('adaptive_lease_invalid')
            reap_s = lease['reap_max_ns'] / 1e9
        stop = _boundary(budget, cancelled, emit, lease, clock)
        if stop:
            return stop
        if budget.pending() != instruction:
            return 'instruction_changed'
        child = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 start_new_session=True, env=env, pass_fds=pass_fds)
        try:
            if instruction:
                emit((budget.delivered(instruction),))
            reply = self._receive(child, payload.encode(), budget, cancelled, emit, lease, clock)
        finally:
            for pipe in (child.stdin, child.stdout, child.stderr):
                pipe.close()
            try:
                _reap(child, reap_s)
            except ValueError:
                if reap_s is not None:
                    raise CallStop('call.cleanup_unconfirmed') from None
                raise
        if reply == 'lease_timeout' and lease is not None:
            return 'cancelled' if cancelled() else 'lease_timeout'
        return _boundary(budget, cancelled, emit) or reply

    def _receive(self, child, payload, budget, cancelled, emit, lease=None, clock=time.monotonic_ns):
        output = {child.stdout: bytearray(), child.stderr: bytearray()}
        with selectors.DefaultSelector() as selector:
            for pipe in (*output, child.stdin):
                os.set_blocking(pipe.fileno(), False)
                selector.register(pipe, selectors.EVENT_WRITE if pipe is child.stdin else selectors.EVENT_READ)
            while True:
                stop = _boundary(budget, cancelled, emit, lease, clock)
                if stop:
                    return stop
                if not selector.get_map() and child.poll() is not None:
                    return subprocess.CompletedProcess(child.args, child.returncode,
                                                       output[child.stdout].decode(), output[child.stderr].decode())
                deadline_ns = min((budget.next_deadline_ns(), lease['deadline_ns']) if lease else (budget.next_deadline_ns(),))
                wait = (deadline_ns - clock()) / 1e9
                for key, _ in selector.select(max(0, min(.025, wait))):
                    pipe = key.fileobj
                    try:
                        if pipe is child.stdin:
                            payload = payload[os.write(key.fd, payload[:16384]):]
                            if payload:
                                continue
                        else:
                            data = os.read(key.fd, 65536)
                            if data:
                                output[pipe].extend(data)
                                if len(output[pipe]) > _OUTPUT_LIMIT:
                                    raise ValueError('adaptive_provider_output_limit')
                                continue
                    except BlockingIOError:
                        continue
                    except BrokenPipeError:
                        if pipe is not child.stdin:
                            raise
                    selector.unregister(pipe)
                    pipe.close()
