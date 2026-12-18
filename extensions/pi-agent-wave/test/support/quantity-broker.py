"""One fresh real proposal loop. Simulate inference and stopped guest output, never run proposals on the host."""
import hashlib
import json
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import vm_broker

case = json.load(sys.stdin)
context = case['capsule']
node = context['node']
workflow = dict(version=1, graph='build')
evidence = Path.cwd() / 'evidence'
if case['skills']:
    assert node == 'implement'
    raw = json.dumps(case['skills']).encode()
    bundle = evidence.with_name('workflow-skills.json')
    bundle.write_bytes(raw)
    bundle.chmod(0o600)
    workflow['skillsDigest'] = hashlib.sha256(raw).hexdigest()
verdicts = {'review': ['PASS', 'FAIL'], 'test': ['GREEN', 'NOT_OK'], 'audit': ['PASS', 'FAIL']}
spec = dict(workflow=workflow, graphNode=node, readOnly=context['readOnly'], owned=context['ownedPaths'],
            source=case['source'], verdicts=verdicts.get(node))
paths = ['quantity.py', 'test_quantity.py']
feedback = 'quantity.py accepts zero; require a strict positive comparison.'
edits = {}


def scripted_provider(_, request, system, deadline, policy):
    payload = json.loads(request)
    assert f'build/{node}' in system and not policy['services']
    assert bool(policy.get('skills')) == (node == 'implement')
    assert not policy['reads'] and not policy['check']
    if node == 'thinker_plan':
        answer = json.dumps(dict(slices=[dict(id='quantity', name='Quantity', task=context['objective'], ownedPaths=paths)]))
    elif node == 'implement':
        repairing = 'quantity.py' in payload['source']
        if repairing:
            assert feedback in json.dumps(payload['task'])
            if not payload['guidance']:
                assert 'Check zero and positive boundaries.' not in request
                return {'skill': {'name': 'testing', 'key': 'main'}}
            assert payload['guidance'][0]['text'] == 'Check zero and positive boundaries.'
        comparison = '>' if repairing else '>='
        edits['quantity.py'] = f'def valid(value):\n    return value {comparison} 0\n'
        edits['test_quantity.py'] = 'from quantity import valid\nassert valid(1)\n' + ('assert not valid(0)\n' if repairing else '')
        program = 'from pathlib import Path\n' + ''.join(f'Path({p!r}).write_text({text!r})\n' for p, text in edits.items())
        return dict(answer='Boundary implementation; checks simulated.', program=program)
    elif node == 'review' and '>= 0' in payload['source']['quantity.py']:
        answer = feedback + '\nVERDICT: FAIL'
    else:
        assert 'value > 0' in payload['source']['quantity.py']
        assert 'assert not valid(0)' in payload['source']['test_quantity.py']
        if node == 'test' and case['scenario'] == 'missing prerequisite':
            answer = 'Blocked: missing test runtime; no checks ran.\nVERDICT: NOT_OK'
        else:
            answer = 'Scripted gate on repaired files.\nVERDICT: ' + verdicts[node][0]
    return dict(answer=answer, program='')


with patch.object(vm_broker, 'ask', side_effect=scripted_provider):
    result = vm_broker.proposal(spec, [context], evidence_path=evidence)
print(json.dumps(dict(answer=result['answer'], edits=edits)))
