"""Offline coordinator. One trusted invocation per activation; no graph transitions."""
from enum import Enum

from .chain_verifier import ChainVerifier, capacity, proof
from .checkpoint_store import CheckpointStore, digest
from .step_scheduler import StepScheduler
from .replay_verifier import authority, select_prefix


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
        auto = authority(self.spec) if 'adaptive' in self.spec else {}
        if auto and not control:
            raise ValueError('adaptive_control_required')
        replay = []
        if 'replay' in auto:
            inherited, replay = select_prefix(self.spec)
            debit(inherited)
            ordinal, checks = inherited['activations'], inherited['checks']
            control.inherit(inherited)
            preview = StepScheduler(self.plan['steps'])
            for item in replay:
                if 'reason' in item:
                    preview.split_remaining(item['step'], item['reason'], capacity(self.plan, 0, 0))
                else:
                    checks += len(preview.next_ready()['checks'])
                    preview.complete(item['step'])
            remaining = preview.pending()
            repeats = sum('source' in item for item in replay)
            if (ordinal + repeats + len(remaining) > self.plan['maxSteps']
                    or checks + sum(len(item['checks']) for item in remaining) > 3
                    or not control.admit(remaining, extra=repeats)):
                raise ValueError('adaptive_insufficient_replay_capacity')
            checks = inherited['checks']
        recheck = auto.get('repair', {}).get('recheck', [])
        if recheck:
            if (len(recheck) + sum(len(item['checks']) for item in queue.pending()) > 3
                    or not control.fits_context(queue.pending(), base)
                    or not control.admit(queue.pending(), extra=len(recheck))):
                raise ValueError('adaptive_insufficient_repair_capacity')
            path = self.root / 'repair'
            path.mkdir(mode=0o700)
            keys = iter(recheck)
            facts = self.executor.checks(path, recheck, base, lambda: debit(dict(kind='recheck', key=next(keys), base=digest(base))))
            control.guard()
            debit(dict(kind='rechecked', checks=facts))
            checks += len(recheck)
        fresh = 0
        while not queue.is_complete():
            step = queue.next_ready()
            restored = replay.pop(0) if replay else None
            if restored and 'reason' in restored:
                queue.split_remaining(step['id'], restored['reason'], capacity(self.plan, 0, checks))
                debit(restored)
                continue
            ordinal += 1
            limits = capacity(self.plan, ordinal, checks)
            if auto:
                limits['calls'] = self.plan['maxProviderCalls'] - control.calls - 1
            pending = queue.pending()
            if not restored and (len(pending) > min(limits['calls'], limits['activations']) + 1
                    or sum(len(item['checks']) for item in pending) > limits['checks']
                    or not admit(pending)
                    or (control and (not control.fits_context(pending, base) or not admit(pending)))):
                raise ValueError('adaptive_insufficient_capacity')
            debit(dict(kind='replay' if restored else 'activate', ordinal=ordinal, step=step['id'], base=digest(base)))
            if control:
                control.begin(step, ordinal)
            proposal = dict(program='pass', answer='Reverified owned edits') if restored else propose(step, base)
            if control:
                control.guard()
                limits['calls'] = self.plan['maxProviderCalls'] - control.calls
            if isinstance(proposal, LocalStop):
                if auto and not step['fallback']:
                    raise ValueError(f"adaptive_split_ineligible step={step['id']} reason={proposal.value}; request smaller scope")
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

            try:
                result = self.executor.execute(self.root / f'step-{ordinal}', step, base, proposal, reserve_check,
                                               overlay=restored['source'] if restored else None)
                if control:
                    control.guard()
            except Exception as error:
                if restored:
                    raise ValueError(f"adaptive_replay_failed step={step['id']} prefix={fresh}") from error
                raise
            if queue.pending() == [step] and not any(check['status'] == 0 for check in result['checks'].values()):
                raise ValueError('adaptive_terminal_green_required')
            head = store.append(head, proof(step, base, result))
            if control:
                control.verified(step)
            queue.complete(step['id'])
            base = result['source']
            fresh += 1
        return ChainVerifier(self.root, self.spec, self.plan, self.executor).collect()
