"""Rebuild the serial result from private journals, without a provider or VM launch."""
from .checkpoint_store import CheckpointStore, digest
from .step_scheduler import StepScheduler
from .replay_verifier import authority, owned, postimage, select_prefix


def capacity(plan, ordinal, checks):
    return dict(activations=plan['maxSteps'] - ordinal, calls=plan['maxProviderCalls'] - ordinal,
                checks=3 - checks, depth=plan['maxDepth'], context=True, time=True)


def proof(step, base, result):
    receipt = dict(kind='verified', step=step['id'], criteria=step['criteria'], base=digest(base),
                   result=digest(result), answer=digest(result['answer']), checks=result['checks'])
    if 'owned' in result:
        receipt.update(owned=digest(result['owned']), tree=digest(result['source']))
    return receipt


def _files(path, expected):
    if (path.is_symlink() or not path.is_dir() or {p.name for p in path.iterdir()} != expected
            or any(p.is_symlink() or not p.is_file() or p.stat().st_nlink != 1 for p in path.iterdir())):
        raise ValueError('adaptive_journal_mismatch')


class UnfinishedProviderCall(ValueError):
    """The validated journal ends on a call reservation, before any guest claim."""

    def __init__(self, *, automatic):
        super().__init__('adaptive_unfinished_call')
        self.automatic = automatic


class ChainVerifier:
    def __init__(self, root, spec, plan, executor):
        self.root = root
        self.spec = spec
        self.plan = plan
        self.executor = executor

    def prefix(self, grant):
        self.current = 'archive'
        self.trace = []
        try:
            return self.collect(grant)
        except (ValueError, KeyError, TypeError, OSError) as error:
            verified = sum('source' in item for item in self.trace)
            raise ValueError(f'adaptive_invalid_prefix step={self.current} prefix={verified}') from error

    def collect(self, grant=None):
        if not (self.root / 'ledger').is_dir():
            raise ValueError('adaptive_missing_ledger')
        store = CheckpointStore(self.root / 'ledger', dict(spec=self.spec, plan=self.plan))
        auto = authority(self.spec) if 'adaptive' in self.spec else {}
        if grant:
            head, records = grant['head'], store.committed(grant['head'])
        else:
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
        inherited_checks = 0
        replay = []
        if 'replay' in auto:
            if grant:
                # Even one more proof plus a remaining step exceeds the three-check ceiling.
                raise ValueError('adaptive_replay_budget_exceeded')
            debit, replay = select_prefix(self.spec)
            if next(events, None) != debit:
                raise ValueError('adaptive_inheritance_mismatch')
            spent.update(debit['spent'])
            ordinal = debit['activations']
            inherited_checks = debit['checks']
        recheck = auto.get('repair', {}).get('recheck', [])
        if recheck:
            expected.add('repair')
            files = set()
            for index, key in enumerate(recheck):
                files.update({f'check-{index}.db', f'check-{index}.lock'})
                if next(events, None) != dict(kind='recheck', key=key, base=digest(source)):
                    raise ValueError('adaptive_recheck_mismatch')
            _files(self.root / 'repair', files)
            facts = self.executor.checks(self.root / 'repair', recheck, source)
            if next(events, None) != dict(kind='rechecked', checks=facts):
                raise ValueError('adaptive_repair_mismatch')
            proofs.extend(facts.values())
        while not queue.is_complete():
            step = queue.next_ready()
            self.current = step['id']
            event = next(events, None)
            if grant and event is None:
                break
            restored = replay.pop(0) if replay else None
            if restored and 'reason' in restored:
                if event != restored:
                    raise ValueError('adaptive_split_mismatch')
                queue.split_remaining(step['id'], event['reason'], capacity(self.plan, 0, inherited_checks + len(proofs)))
                continue
            ordinal += 1
            limits = capacity(self.plan, ordinal, inherited_checks + len(proofs))
            claim = dict(kind='replay' if restored else 'activate', ordinal=ordinal, step=step['id'], base=digest(source))
            if limits['activations'] < 0 or (not auto and limits['calls'] < 0) or event != claim:
                raise ValueError('adaptive_activation_mismatch')
            event = next(events, None)
            if 'adaptive' in self.spec and not restored:
                before = spent['calls']
                last_resource = None
                while event and event.get('kind') == 'debit':
                    key = event.get('resource')
                    count = event.get('count')
                    if (not isinstance(key, str) or key not in ceilings or type(count) is not int or count < 1
                            or (auto and key == 'calls' and count != 1)
                            or (auto and key == 'reads' and last_resource != 'calls')
                            or (auto and key == 'corrections' and last_resource not in ('calls', 'reads'))
                            or event != dict(kind='debit', resource=key, count=count, step=step['id'])):
                        raise ValueError('adaptive_debit_mismatch')
                    spent[key] += count
                    if spent[key] > ceilings[key]:
                        raise ValueError('adaptive_budget_exceeded')
                    event = next(events, None)
                    last_resource = key
                if grant and event is None:
                    break
                if before == spent['calls']:
                    raise ValueError('adaptive_unreserved_call')
                limits['calls'] = ceilings['calls'] - spent['calls']
                if (event is None and last_resource == 'calls' and count == 1
                        and {p.name for p in self.root.iterdir()} == expected and store.load()[0] == head):
                    raise UnfinishedProviderCall(automatic=bool(auto))
            if not restored and event and event.get('kind') == 'split':
                if event != dict(kind='split', step=step['id'], reason=event.get('reason')):
                    raise ValueError('adaptive_split_mismatch')
                queue.split_remaining(step['id'], event['reason'], limits)
                if grant:
                    self.trace.append(event)
                continue
            directory = f'step-{ordinal}'
            expected.add(directory)
            path = self.root / directory
            files = {'step.execution', 'step.db', 'step.lock'}
            if auto:
                files.add('owned.json')
            for index, key in enumerate(step['checks']):
                if grant and event is None:
                    break
                if index >= limits['checks'] or event != dict(kind='check', step=step['id'], key=key):
                    raise ValueError('adaptive_check_mismatch')
                files.update({f'check-{index}.db', f'check-{index}.lock'})
                event = next(events, None)
            if grant:
                if event is None:
                    break
                if (event['kind'] != 'verified' or event['step'] != step['id'] or event['base'] != digest(source)
                        or event['criteria'] != step['criteria'] or sorted(event['checks']) != sorted(step['checks'])):
                    raise ValueError('adaptive_invalid_receipt')
                for key, fact in event['checks'].items():
                    check = self.spec['adaptive']['checks'][key]
                    if fact['programSha256'] != check['digest'] or fact['status'] != check['expectedExit']:
                        raise ValueError('adaptive_invalid_check')
                source = postimage(path, self.spec, step, source, event)
                self.trace.append(dict(step=step['id'], source=source))
                proofs.extend(event['checks'].values())
                queue.complete(step['id'])
                continue
            _files(path, files)
            result = self.executor.verify_stopped(path, step, source, restored['source'] if restored else None)
            if auto and result['owned'] != owned(path):
                raise ValueError('adaptive_owned_mismatch')
            if event != proof(step, source, result):
                raise ValueError('adaptive_proof_mismatch')
            queue.complete(step['id'])
            if queue.is_complete() and not any(check['status'] == 0 for check in result['checks'].values()):
                raise ValueError('adaptive_terminal_green_required')
            answers.append((step['id'], result['answer']))
            proofs.extend(result['checks'].values())
            source, delta = result['source'], result['delta']
        if grant:
            if not proofs or list(events):
                raise ValueError('adaptive_no_verified_prefix')
            debit = dict(kind='inherit', attempt=grant['attempt'], head=head, spent=spent,
                         activations=ordinal, checks=sum(r['kind'] == 'check' for r in records), elapsedMs=grant['elapsedMs'])
            return debit, self.trace
        if (replay or list(events) or {p.name for p in self.root.iterdir()} != expected or store.load()[0] != head
                or sum(len(answer.encode()) for _, answer in answers) > 32768):
            raise ValueError('adaptive_settlement_conflict')
        return dict(delta=delta, answers=answers, checks=proofs)
