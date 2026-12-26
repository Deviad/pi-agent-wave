"""Offline coordinator. One trusted invocation per activation; no graph transitions."""
from enum import Enum

from .chain_verifier import ChainVerifier, capacity, proof
from .checkpoint_store import CheckpointStore, digest
from .step_scheduler import StepScheduler


class LocalStop(Enum):
    TIME = 'step_time'
    TOKENS = 'step_tokens'
    LENGTH = 'length'


class AdaptiveSession:
    def __init__(self, root, spec, plan, executor):
        self.root = root
        self.spec = spec
        self.plan = plan
        self.executor = executor

    def run(self, propose, admit, *, control=None):
        # Never resume by reissuing a provider or execution claim.
        if any(self.root.iterdir()):
            raise ValueError('adaptive_recovery_required')
        store = CheckpointStore(self.root / 'ledger', dict(spec=self.spec, plan=self.plan), exclusive=True)
        head, records = store.load()
        if records:
            raise ValueError('adaptive_recovery_required')
        queue = StepScheduler(self.plan['steps'])
        base = self.spec['source']
        checks = ordinal = 0

        def debit(record):
            nonlocal head
            head = store.append(head, record)

        if control:
            control.reserve = debit
        while not queue.is_complete():
            step = queue.next_ready()
            ordinal += 1
            limits = capacity(self.plan, ordinal, checks)
            pending = queue.pending()
            if (len(pending) > min(limits['calls'], limits['activations']) + 1
                    or sum(len(item['checks']) for item in pending) > limits['checks']
                    or not admit(pending)
                    or (control and (not control.fits_context(pending, base) or not admit(pending)))):
                raise ValueError('adaptive_insufficient_capacity')
            head = store.append(head, dict(kind='activate', ordinal=ordinal, step=step['id'], base=digest(base)))
            if control:
                control.begin(step, ordinal)
            proposal = propose(step, base)
            if control:
                control.guard()
                limits['calls'] = self.plan['maxProviderCalls'] - control.calls
            if isinstance(proposal, LocalStop):
                pending = queue.after_split()
                limits['context'] = not control or control.fits_context(pending, base)
                if not admit(pending):
                    raise ValueError('adaptive_insufficient_capacity')
                queue.split_remaining(step['id'], proposal.value, limits)
                head = store.append(head, dict(kind='split', step=step['id'], reason=proposal.value))
                if control:
                    control.emit('step_split')
                continue
            keys = iter(step['checks'])

            def reserve_check():
                nonlocal head, checks
                head = store.append(head, dict(kind='check', step=step['id'], key=next(keys)))
                checks += 1

            result = self.executor.execute(self.root / f'step-{ordinal}', step, base, proposal, reserve_check)
            if control:
                control.guard()
            head = store.append(head, proof(step, base, result))
            if control:
                control.verified(step)
            queue.complete(step['id'])
            base = result['source']
        return ChainVerifier(self.root, self.spec, self.plan, self.executor).collect()
