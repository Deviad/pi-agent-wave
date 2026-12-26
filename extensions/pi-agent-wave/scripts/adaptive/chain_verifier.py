"""Rebuild the serial result from private journals, without a provider or VM launch."""
from .checkpoint_store import CheckpointStore, digest
from .step_scheduler import StepScheduler


def capacity(plan, ordinal, checks):
    return dict(activations=plan['maxSteps'] - ordinal, calls=plan['maxProviderCalls'] - ordinal,
                checks=3 - checks, depth=plan['maxDepth'], context=True, time=True)


def proof(step, base, result):
    return dict(kind='verified', step=step['id'], criteria=step['criteria'], base=digest(base),
                result=digest(result), answer=digest(result['answer']), checks=result['checks'])


class UnfinishedProviderCall(ValueError):
    """The validated journal ends on a call reservation, before any guest claim."""


class ChainVerifier:
    def __init__(self, root, spec, plan, executor):
        self.root = root
        self.spec = spec
        self.plan = plan
        self.executor = executor

    def collect(self):
        if not (self.root / 'ledger').is_dir():
            raise ValueError('adaptive_missing_ledger')
        store = CheckpointStore(self.root / 'ledger', dict(spec=self.spec, plan=self.plan))
        head, records = store.load()
        queue = StepScheduler(self.plan['steps'])
        source = self.spec['source']
        answers = []
        proofs = []
        expected = {'ledger'}
        ordinal = 0
        spent = dict(calls=0, reads=0, corrections=0)
        ceilings = dict(calls=self.plan['maxProviderCalls'], reads=8, corrections=1)
        delta = None
        events = iter(records)
        while not queue.is_complete():
            step = queue.next_ready()
            ordinal += 1
            limits = capacity(self.plan, ordinal, len(proofs))
            claim = dict(kind='activate', ordinal=ordinal, step=step['id'], base=digest(source))
            if min(limits['calls'], limits['activations']) < 0 or next(events, None) != claim:
                raise ValueError('adaptive_activation_mismatch')
            event = next(events, None)
            if 'adaptive' in self.spec:
                before = spent['calls']
                while event and event.get('kind') == 'debit':
                    key = event.get('resource')
                    count = event.get('count')
                    if (key not in ceilings or type(count) is not int or count < 1
                            or event != dict(kind='debit', resource=key, count=count, step=step['id'])):
                        raise ValueError('adaptive_debit_mismatch')
                    spent[key] += count
                    if spent[key] > ceilings[key]:
                        raise ValueError('adaptive_budget_exceeded')
                    event = next(events, None)
                    last_resource = key
                if before == spent['calls']:
                    raise ValueError('adaptive_unreserved_call')
                limits['calls'] = ceilings['calls'] - spent['calls']
                if (event is None and last_resource == 'calls' and count == 1
                        and {p.name for p in self.root.iterdir()} == expected and store.load()[0] == head):
                    raise UnfinishedProviderCall('adaptive_unfinished_call')
            if event and event.get('kind') == 'split':
                if event != dict(kind='split', step=step['id'], reason=event.get('reason')):
                    raise ValueError('adaptive_split_mismatch')
                queue.split_remaining(step['id'], event['reason'], limits)
                continue
            directory = f'step-{ordinal}'
            expected.add(directory)
            path = self.root / directory
            files = {'step.execution', 'step.db', 'step.lock'}
            for index, key in enumerate(step['checks']):
                if index >= limits['checks'] or event != dict(kind='check', step=step['id'], key=key):
                    raise ValueError('adaptive_check_mismatch')
                files.update({f'check-{index}.db', f'check-{index}.lock'})
                event = next(events, None)
            if (path.is_symlink() or not path.is_dir() or {p.name for p in path.iterdir()} != files
                    or any(p.is_symlink() or not p.is_file() or p.stat().st_nlink != 1 for p in path.iterdir())):
                raise ValueError('adaptive_journal_mismatch')
            result = self.executor.verify_stopped(path, step, source)
            if event != proof(step, source, result):
                raise ValueError('adaptive_proof_mismatch')
            queue.complete(step['id'])
            if queue.is_complete() and not any(check['status'] == 0 for check in result['checks'].values()):
                raise ValueError('adaptive_terminal_green_required')
            answers.append((step['id'], result['answer']))
            proofs.extend(result['checks'].values())
            source, delta = result['source'], result['delta']
        if (list(events) or {p.name for p in self.root.iterdir()} != expected or store.load()[0] != head
                or sum(len(answer.encode()) for _, answer in answers) > 32768):
            raise ValueError('adaptive_settlement_conflict')
        return dict(delta=delta, answers=answers, checks=proofs)
