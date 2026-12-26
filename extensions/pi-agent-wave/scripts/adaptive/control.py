"""One attempt's broker-only authority. The progress sink cannot grant work."""
import time

from .budget_controller import BudgetController


class Control:
    def __init__(self, path, envelope, report, fits_context):
        self.fits_context = fits_context
        self.path = path
        self.deadline = envelope['deadline']
        self.plan = envelope['plan']
        self.budget = BudgetController(self.plan, time.monotonic_ns, lambda: None)
        self.calls = self.reads = self.corrections = 0
        self.completed = []
        self.verified_at = None
        self.report = report
        self.reader = None
        self.reserve = None
        self.step = None

    def cancelled(self):
        return self.path.with_suffix('.cancel').exists()

    def guard(self):
        if self.cancelled():
            raise ValueError('adaptive_cancelled')
        if time.monotonic_ns() >= self.deadline - self.plan['reserveMs'] * 1_000_000:
            raise ValueError('adaptive_parent_time')

    def admit(self, pending):
        self.guard()
        available = self.deadline - time.monotonic_ns() - self.plan['reserveMs'] * 1_000_000
        return (len(pending) + self.calls <= self.plan['maxProviderCalls'] and
                available >= len(pending) * self.plan['stepWallMs'] * 1_000_000)

    def begin(self, step, ordinal):
        self.guard()
        self.step = step
        self.budget.begin(step['id'], dict(deadline_ns=self.deadline))
        self.emit('step_started')

    def emit(self, event):
        self.report(dict(step=self.step['id'], event=event, verified=len(self.completed),
                         verifiedAt=self.verified_at, callsLeft=self.plan['maxProviderCalls'] - self.calls,
                         queued=self.budget.pending(), timeLeft=self.budget.remaining()['time_ns'] // 1_000_000))

    def extend(self, events):
        for event in events:
            self.emit(event)

    def verified(self, step):
        self.completed.extend(step['criteria'])
        self.verified_at = time.time_ns() // 1_000_000
        self.emit('step_verified')

    def debit(self, resource, count=1):
        self.guard()
        ceilings = dict(calls=self.plan['maxProviderCalls'], reads=8, corrections=1)
        used = getattr(self, resource) + count
        if used > ceilings[resource]:
            raise ValueError('adaptive_exhausted_' + resource)
        self.reserve(dict(kind='debit', resource=resource, count=count, step=self.step['id']))
        setattr(self, resource, used)
