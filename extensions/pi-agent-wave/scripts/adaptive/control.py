"""One attempt's broker-only authority. The progress sink cannot grant work."""
import time

from .budget_controller import BudgetController, debit_ceilings
from call_policy import call_policy_digest, validate_call_policy
from call_session import CallSession

_CROSSINGS = ('warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted')


class Control:
    def __init__(self, path, envelope, report, fits_context):
        self.fits_context = fits_context
        self.path = path
        self.deadline = envelope['deadline']
        self.plan = envelope['plan']
        self.read_budget = self.plan.get('readBudgetBytes') if type(self.plan.get('readBudgetBytes')) is int else None
        self.budget = BudgetController(self.plan, time.monotonic_ns, lambda: None)
        self.calls = self.reads = self.corrections = 0
        self.completed = []
        self.verified_at = None
        self.report = report
        self.reader = None
        self.reserve = None
        self.step = None
        self.ordinal = 0
        self._crossed = []
        self._delivered = None
        self._stop = None
        self.envelope = envelope
        self.call_policy = None
        self.call_session = None
        if envelope.get('callPolicy') is not None:
            policy = validate_call_policy(envelope['callPolicy'])
            if envelope.get('callPolicyDigest') != call_policy_digest(policy):
                raise ValueError('call_policy_invalid')
            self.call_policy = policy

    def cancelled(self):
        return self.path.with_suffix('.cancel').exists()

    def guard(self):
        if self.cancelled():
            raise ValueError('adaptive_cancelled')
        if time.monotonic_ns() >= self.deadline - self.plan['reserveMs'] * 1_000_000:
            raise ValueError('adaptive_parent_time')

    def inherit(self, debit):
        spent = debit['spent']
        self.calls, self.reads, self.corrections = spent['calls'], spent['reads'], spent['corrections']
        self.deadline -= debit['elapsedMs'] * 1_000_000
        self.guard()

    def admit(self, pending, *, extra=0):
        self.guard()
        available = self.deadline - time.monotonic_ns() - self.plan['reserveMs'] * 1_000_000
        return (len(pending) + self.calls <= self.plan['maxProviderCalls'] and
                available >= (len(pending) + extra) * self.plan['stepWallMs'] * 1_000_000)

    def begin(self, step, ordinal):
        self.guard()
        self.step = step
        # A step identity change resets step state only; operation totals persist.
        self.ordinal = ordinal
        self._crossed = []
        self._delivered = None
        self._stop = None
        self.budget.begin(step['id'], dict(deadline_ns=self.deadline))
        self.call_session = (CallSession(self.call_policy, ordinal, getattr(self.budget, '_clock', time.monotonic_ns))
                             if self.call_policy is not None else None)
        self.emit('step_started')

    def emit(self, event):
        # Consume the controller's existing events; never re-derive budget state.
        if event in _CROSSINGS:
            self._crossed.append(event)
        if event == 'instruction_delivered':
            self._delivered = getattr(self.budget, 'last_delivery', None)
        if event == 'budget_exhausted':
            self._stop = getattr(self.budget, 'last_stop', None)
        remaining = self.budget.remaining()
        self.report(dict(step=self.step['id'], event=event, verified=len(self.completed),
                         verifiedAt=self.verified_at, callsLeft=self.plan['maxProviderCalls'] - self.calls,
                         queued=self.budget.pending(), timeLeft=remaining['time_ns'] // 1_000_000,
                         ordinal=self.ordinal, thresholds=list(self.plan['thresholds']),
                         crossed=list(self._crossed), delivered=self._delivered, stop=self._stop,
                         tokens=remaining['tokens']))

    def observed_balances(self):
        remaining = self.budget.observed_remaining()
        return dict(callsLeft=self.plan['maxProviderCalls'] - self.calls,
                    timeLeft=remaining['time_ns'] // 1_000_000, tokens=remaining['tokens'])

    def extend(self, events):
        for event in events:
            self.emit(event)

    def verified(self, step):
        self.completed.extend(step['criteria'])
        self.verified_at = time.time_ns() // 1_000_000
        self.emit('step_verified')

    def debit(self, resource, count=1):
        self.guard()
        ceilings = debit_ceilings(self.plan)
        used = getattr(self, resource) + count
        if used > ceilings[resource]:
            raise ValueError('adaptive_exhausted_' + resource)
        self.reserve(dict(kind='debit', resource=resource, count=count, step=self.step['id']))
        setattr(self, resource, used)
