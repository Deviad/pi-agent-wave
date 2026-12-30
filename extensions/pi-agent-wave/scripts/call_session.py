"""Per-step call session state. Writer side of call_open / call_closed pairing."""
import time

from call_allocator import MS, allocate
from call_policy import CallStop, validate_call_policy, call_policy_digest


class CallSession:
    def __init__(self, policy, ordinal, clock=time.monotonic_ns):
        self.policy = validate_call_policy(policy)
        self.digest = call_policy_digest(self.policy)
        self.ordinal = ordinal
        self.clock = clock
        self.seq = 0
        self.mode = None
        self.force_final = False
        self.had_timeout = False
        self.final_launched = False
        self.open_record = None
        self.started_ns = None

    def secondary(self):
        return ('call.deadline',) if self.had_timeout else ()

    def plan(self, now_ns, balance, extra_force_final=False):
        if self.open_record is not None:
            raise ValueError('adaptive_call_sequence')
        if self.final_launched:
            return dict(action='stop', mode=None, duration_ns=0, deadline_ns=now_ns,
                        reason='call.insufficient_capacity')
        return allocate(self.policy, balance, now_ns, self.force_final or extra_force_final)

    def open(self, step_id, now_ns):
        if self.open_record is not None or self.mode not in ('normal', 'final'):
            raise ValueError('adaptive_call_sequence')
        self.seq += 1
        record = dict(kind='call_open', version=1, ordinal=self.ordinal, call=self.seq, mode=self.mode,
                      step=step_id, policy=self.digest)
        self.open_record = record
        self.started_ns = now_ns
        if self.mode == 'final':
            self.force_final = True
            self.final_launched = True
        return record

    def close(self, step_id, stop, response, now_ns=None, *, cleanup='confirmed'):
        if self.open_record is None:
            raise ValueError('adaptive_call_sequence')
        now_ns = self.clock() if now_ns is None else now_ns
        elapsed = max(0, (now_ns - self.started_ns) // MS)
        record = dict(kind='call_closed', version=1, ordinal=self.open_record['ordinal'],
                      call=self.open_record['call'], mode=self.open_record['mode'], step=step_id,
                      policy=self.digest, elapsedMs=elapsed, stop=stop, cleanup=cleanup, response=response)
        if stop == 'call.deadline' and self.mode == 'normal':
            self.had_timeout = True
            self.force_final = True
        self.open_record = None
        self.started_ns = None
        self.mode = None
        return record


def final_policy(policy):
    narrowed = dict(policy, reads=0, check=False, services=[], skills=False, noRetries=True)
    for key in ('workspace', 'readInput', 'readOutput'):
        narrowed.pop(key, None)
    return narrowed


FINAL_HINT = (' Submit the final proposal now through the terminal answer program tool only: '
              'no reads, checks, skills or services are offered or permitted, and the earlier timeout is recorded.')
