"""Monotonic budget for one operation. Report crossings separately from delivery."""

_EVENTS = ('warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted')
_NS_PER_MS = 1_000_000
STEP_MS = 3 * 60 * 60 * 1000


def attempt_seconds(step_ms):
    # Mirror build-policy-resolver.ts; old frozen policies keep the old ceiling.
    return 8 * STEP_MS // 1000 + 600 if step_ms == STEP_MS else 3300


def debit_ceilings(plan):
    budget = plan.get('readBudgetBytes')
    read_ceiling = budget if type(budget) is int and budget > 0 else 8
    return dict(calls=plan['maxProviderCalls'], reads=read_ceiling, corrections=1)


class BudgetController:
    def __init__(self, policy, clock, meter):
        self._clock = clock
        self._meter = meter
        self._thresholds = tuple(policy['thresholds'])
        self._step_ns = policy['stepWallMs'] * _NS_PER_MS
        self._reserve = policy['reserveMs'] * _NS_PER_MS
        self._step_tokens = policy.get('stepOutputTokens')
        self._last = clock()
        self._parent_end = self._last + attempt_seconds(policy['stepWallMs']) * 1_000_000_000 - self._reserve

    def _time(self, now):
        if type(now) is not int or now < self._last:
            raise ValueError('adaptive_clock_invalid')
        self._last = now
        return now

    def begin(self, step, remaining):
        now = self._time(self._clock())
        self._parent_end = min(self._parent_end, remaining['deadline_ns'] - self._reserve)
        if now >= self._parent_end:
            raise ValueError('parent_time')
        self.step = step
        self._start = now
        self._duration = min(self._step_ns, self._parent_end - now)
        self._parent_tokens = remaining.get('tokens')
        limits = [n for n in (self._parent_tokens, self._step_tokens) if n is not None]
        self._limit = min(limits, default=None)
        self._used = None
        self._crossed = 0
        self._pending = None
        self._stop = None

    def window(self):
        return dict(step_end_ns=self._start + self._duration, outer_end_ns=self._parent_end + self._reserve,
                    reserve_ns=self._reserve)

    def next_deadline_ns(self):
        if self._stop:
            return self._last
        percentage = self._thresholds[self._crossed]
        return self._start + (self._duration * percentage + 99) // 100

    def observe(self, now_ns=None, usage=None):
        now = self._time(self._clock() if now_ns is None else now_ns)
        tokens = self._meter() if usage is None else usage
        if tokens is not None:
            if type(tokens) is not int or tokens < (self._used or 0):
                raise ValueError('adaptive_usage_invalid')
            self._used = tokens
        elapsed = now - self._start
        previous = self._crossed
        while self._crossed < len(self._thresholds):
            percent = self._thresholds[self._crossed]
            by_time = elapsed * 100 >= self._duration * percent
            by_tokens = self._limit is not None and self._used is not None and self._used * 100 >= self._limit * percent
            if not (by_time or by_tokens):
                break
            self._crossed += 1
        # Crossings are all reported once in `events`; `pending()` holds only the latest
        # undelivered instruction because a newer crossing supersedes a weaker prompt suffix.
        events = _EVENTS[previous:self._crossed]
        if events:
            self._pending = events[-1]
        if self._crossed == len(_EVENTS) and not self._stop:
            self._pending = None
            if now >= self._parent_end:
                self._stop = 'parent_time'
            elif self._parent_tokens is not None and self._used is not None and self._used >= self._parent_tokens:
                self._stop = 'parent_tokens'
            else:
                self._stop = 'step_time' if elapsed >= self._duration else 'step_tokens'
        # Bridge record for the caller's projection; accounting and the returned action are unchanged.
        self.last_stop = self._stop
        return dict(events=events, stop=self._stop)

    def pending(self):
        return self._pending

    def delivered(self, instruction):
        if not instruction or instruction != self._pending:
            raise ValueError('adaptive_delivery_mismatch')
        # The only delivery evidence the bridge may project: a matched acknowledgement.
        self.last_delivery = instruction
        self._pending = None
        return 'instruction_delivered'

    def remaining(self):
        return self._balances(self._time(self._clock()))

    def observed_remaining(self):
        """Last measured balances without sampling or advancing the controller clock."""
        return self._balances(self._last)

    def _balances(self, now):
        tokens = None if self._limit is None or self._used is None else max(0, self._limit - self._used)
        return dict(time_ns=max(0, self._start + self._duration - now),
                    parent_ns=max(0, self._parent_end - now), tokens=tokens)
