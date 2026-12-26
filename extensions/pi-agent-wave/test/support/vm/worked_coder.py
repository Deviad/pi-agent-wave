"""M30 scripted model; only the extracted package supplies broker and guest code."""
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

root = Path.cwd()
package = root / 'package'
sys.path[:0] = [str(package / 'scripts'), str(package / 'lib')]
import vm_broker as broker
from adaptive.checkpoint_store import digest
from capabilities import attempt_binding
from capabilities.checkpoint_verifier import CheckpointVerifier
from capabilities.guest_workspace import GuestWorkspace
from vm.transfer import boot, node_runtime, prepare


TEST = 'test_previous.py'
CHECK = dict(argv=['python3', TEST], cwd='.', timeoutMs=10000)


def worked_flow(trace):
    payload = yield
    sequence = 0

    def call(method, history='workspaceReplies', **args):
        nonlocal sequence, payload
        sequence += 1
        identity = f'worked-{sequence}'
        payload = yield {method: dict(version=2, id=identity, **args)}
        reply = payload[history][-1]
        assert reply['id'] == identity and reply['kind'] == 'ok', reply
        assert reply['remaining']['checks'] == 5 - len(trace['statuses'])
        return reply['data']

    inventory = payload['inputInventory']
    assert sorted(row['key'] for row in inventory) == ['performance.md', 'previous.py']
    trace['inputChecks'] = [len(trace['statuses'])]
    texts = {}
    for row in inventory:
        key = row['key']
        pages = []
        cursor = None
        while True:
            page = yield from call('readInput', 'inputPages', key=key, cursor=cursor, maxBytes=16)
            pages.append(page['text'])
            cursor = page['nextCursor']
            if page['complete']:
                assert cursor is None and len(pages) > 1
                break
            assert cursor
        texts[key] = ''.join(pages)
        raw = texts[key].encode()
        assert len(raw) == row['bytes'] and sha256(raw).hexdigest() == row['sha256']
        trace[key] = dict(pages=len(pages), sha256=row['sha256'])
    trace['inputChecks'].append(len(trace['statuses']))

    expected = int(texts['performance.md'].split('Expected result: ')[1].split()[0])
    broken = texts['previous.py'] + f"assert previous() == 0, 'expected {expected}'\n"
    current = yield from call('workspaceRead', path=TEST, offset=0)
    edit = yield from call('workspaceEdit', path=TEST, expectedDigest=current['digest'],
                           replacements=[dict(old=current['text'], new=broken)])
    failed = yield from call('workspaceRun', **CHECK)
    assert failed['status'] == 1
    trace['tailChecks'] = [len(trace['statuses'])]
    stderr = yield from call('readOutput', 'outputPages', handle=failed['handle'], stream='stderr', cursor=None)
    assert stderr['complete'] and stderr['omittedBytes'] == 0
    trace['tail'] = stderr['text'].splitlines()[-1]
    assert trace['tail'] == f'AssertionError: expected {expected}'
    trace['tailChecks'].append(len(trace['statuses']))
    repair = dict(old='== 0', new=f'== {expected}')
    yield from call('workspaceEdit', path=TEST, expectedDigest=edit['digest'], replacements=[repair])
    passed = yield from call('workspaceRun', **CHECK)
    assert passed['status'] == 0
    fixed = broken.replace(repair['old'], repair['new'])
    trace['expectedDelta'] = digest({TEST: fixed})
    yield dict(answer='ready', program=f"open({TEST!r}, 'w').write({fixed!r})")


def main():
    spec = dict(json.load(sys.stdin), attempt='run:op:coder', revision='fixture-revision',
                buildInput=dict(revision='fixture-revision'), graphNode='implement', workflow=dict(graph='build', inputBudget=100000),
                workspaceTools=True, readOnly=False, owned=[TEST], source={TEST: 'pass\n'})
    request = root / 'request'
    request.write_text(json.dumps(spec))
    pin = attempt_binding.issue(request, dict(run_id='run', operation_id='op',
                                            acpx_attempt_key=spec['attempt'], workspace_tools=True))
    trace = dict(statuses=[])
    script = worked_flow(trace)
    next(script)

    def provider(_, payload, instructions, deadline, policy):
        assert policy['workspace'] and policy['inspectionV2']
        return script.send(json.loads(payload))

    def guard(method=None):
        attempt_binding.authorize(request, spec, pin, method)

    def authorize(attempt, method):
        assert attempt == spec['attempt']
        guard({'open': 'workspaceRead', 'read': 'workspaceRead', 'edit': 'workspaceEdit',
               'run': 'workspaceRun', 'observe': 'workspaceRun', 'seal': 'workspaceEdit'}[method])

    guest = root / 'guest'
    guest.mkdir()
    prepare(guest, Path(os.environ['WAVE_TEST_IMAGE_DIR']), node_runtime(Path(os.environ['WAVE_TEST_RUNTIME_DIR'])))

    def run(job):
        guard('workspaceRun')
        assert job['kind'] == 'check' and not job.get('network')
        result = boot(guest, **job)
        trace['statuses'].append(result['status'])
        trace['lastDelta'] = digest({TEST: job['source'][TEST]})
        return result

    workspace = GuestWorkspace(spec, authorize, run)
    with patch.object(broker, 'ask', provider):
        reply = broker.proposal(spec, 'Repair the test.', lambda _: sys.exit('unexpected runCheck'),
                                evidence_path=request, guard=guard, workspace=workspace)
    assert reply['answer'] == 'ready'
    delta = workspace.seal()
    assert digest(delta) == trace['expectedDelta'] == trace['lastDelta']
    verifier = CheckpointVerifier(spec, [CHECK], run)
    manifest = verifier.seal(delta)
    trace['sealedDelta'] = manifest['deltaSha256']
    proof = verifier.verify(manifest, delta, digest(manifest))
    assert proof['checks'][0]['status'] == 0
    trace['verifiedDelta'] = trace.pop('lastDelta')
    print(json.dumps(trace))


if __name__ == '__main__':
    main()
