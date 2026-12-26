"""Private serial postimages. The only execution dependency is the VM boot adapter."""
import base64
import hashlib
import json
import os

from stopped_tree import MAX_DISPATCH_SPEC, MAX_SERIALIZED_SOURCE, derive_delta, parents, source_bytes
from vm.replay import recover


def _exclusive(path, record):
    with path.open('x') as out:
        json.dump(record, out, sort_keys=True)
        out.flush()
        os.fsync(out.fileno())
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _inventory(source):
    tree = {key: base64.b64encode(source_bytes(value)).decode() for key, value in source.items()}
    return {**tree, **dict.fromkeys(parents(set(tree)))}


def _unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError('adaptive_duplicate_assertion')
    return dict(pairs)


def _proof(check, result, source):
    status = result['status']
    output = result['output']
    if (type(status) is not int or status != check['expectedExit'] or result['tree'] != _inventory(source)
            or not isinstance(output, str) or len(output.encode()) > 4096):
        raise ValueError('adaptive_check_failed')
    facts = json.loads(output, object_pairs_hook=_unique)
    if (not isinstance(facts, dict) or facts.get('setup') != 'ok'
            or any(facts.get(a['key']) != a['equals'] for a in check['assertions'])):
        raise ValueError('adaptive_assertion_failed')
    return dict(status=status, programSha256=check['digest'], outputSha256=hashlib.sha256(output.encode()).hexdigest())


class StepExecutor:
    def __init__(self, spec, checks, boot, reproduce):
        self._spec = spec
        self._checks = checks
        self._boot = boot
        self._reproduce = reproduce

    def _request(self, source, paths, command, kind):
        request = dict(self._spec, source=source, owned=paths, kind=kind, command=command)
        if kind == 'check':
            request.pop('network', None)
            request.pop('resolver', None)
        if len(json.dumps(source)) > MAX_SERIALIZED_SOURCE or len(json.dumps(request)) > MAX_DISPATCH_SPEC:
            raise ValueError('adaptive_overlay_too_large')
        return request

    def execute(self, root, step, base, proposal, reserve_check):
        root.mkdir(mode=0o700)
        request = self._request(base, step['paths'], proposal['program'], 'execute')
        _exclusive(root / 'step.execution', dict(request=request, answer=proposal['answer'], step=step['id']))
        recover(root / 'step.db', request, lambda: self._boot(request), None)
        return self._verify(root, step, base, reserve_check)

    def verify_stopped(self, root, step, base):
        return self._verify(root, step, base, None)

    def _verify(self, root, step, base, reserve_check):
        record = json.loads((root / 'step.execution').read_bytes())
        request = self._request(base, step['paths'], record['request']['command'], 'execute')
        answer = record['answer']
        if (record != dict(request=request, step=step['id'], answer=answer)
                or not isinstance(answer, str) or not answer.strip()):
            raise ValueError('adaptive_execution_mismatch')
        tree = recover(root / 'step.db', request, None, lambda stopped: stopped)
        protected = self._spec.get('protected', [])
        edits = derive_delta(base, step['paths'], tree, self._reproduce, protected=protected)
        source = {**base, **edits['owned']}
        delta = derive_delta(self._spec['source'], self._spec['owned'], _inventory(source),
                             self._reproduce, protected=protected)
        proofs = {}
        for index, key in enumerate(step['checks']):
            check = self._checks[key]
            fixture = base64.b64decode(self._spec['inputs'][check['fixture']], validate=True)
            if hashlib.sha256(fixture).hexdigest() != check['digest']:
                raise ValueError('adaptive_fixture_mismatch')
            probe = self._request(source, [], fixture.decode(), 'check')
            probe['readOnly'] = True
            launch = None
            if reserve_check is not None:
                reserve_check()
                launch = lambda request=probe: self._boot(request)
            result = recover(root / f'check-{index}.db', probe, launch, lambda stopped: stopped)
            proofs[key] = _proof(check, result, source)
        return dict(source=source, delta=delta, checks=proofs, answer=answer, excluded=edits['excluded'])
