"""One adaptive invocation. Only complete, in-budget replies reach the broker decoder."""
import os
import selectors
import signal
import subprocess
import time


_OUTPUT_LIMIT = 4 * 1024 * 1024


def _alive(group):
    try:
        os.killpg(group, 0)
    except ProcessLookupError:
        return False
    return True


def _reap(child):
    for sig, grace in ((signal.SIGTERM, .1), (signal.SIGKILL, .5)):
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


def _boundary(budget, cancelled, emit):
    if cancelled():
        return 'cancelled'
    action = budget.observe()
    if action['events']:
        emit(action['events'])  # in-memory events only; never render on this thread
    return action['stop']


class ProviderRunner:
    def run(self, argv, payload, env, pass_fds, budget, cancelled, emit, *, instruction=None):
        stop = _boundary(budget, cancelled, emit)
        if stop:
            return stop
        if budget.pending() != instruction:
            return 'instruction_changed'
        child = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 start_new_session=True, env=env, pass_fds=pass_fds)
        try:
            if instruction:
                emit((budget.delivered(instruction),))
            reply = self._receive(child, payload.encode(), budget, cancelled, emit)
        finally:
            for pipe in (child.stdin, child.stdout, child.stderr):
                pipe.close()
            _reap(child)
        return _boundary(budget, cancelled, emit) or reply

    def _receive(self, child, payload, budget, cancelled, emit):
        output = {child.stdout: bytearray(), child.stderr: bytearray()}
        with selectors.DefaultSelector() as selector:
            for pipe in (*output, child.stdin):
                os.set_blocking(pipe.fileno(), False)
                selector.register(pipe, selectors.EVENT_WRITE if pipe is child.stdin else selectors.EVENT_READ)
            while True:
                stop = _boundary(budget, cancelled, emit)
                if stop:
                    return stop
                if not selector.get_map() and child.poll() is not None:
                    return subprocess.CompletedProcess(child.args, child.returncode,
                                                       output[child.stdout].decode(), output[child.stderr].decode())
                wait = (budget.next_deadline_ns() - time.monotonic_ns()) / 1e9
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
