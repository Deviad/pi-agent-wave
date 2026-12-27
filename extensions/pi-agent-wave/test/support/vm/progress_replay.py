"""Offline implementation worker. Replace inference only; never simulate a boot or a check."""
import json
import os
from pathlib import Path
import sys
import time
from unittest.mock import patch

PACKAGE = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(PACKAGE / 'scripts'), str(PACKAGE / 'lib')]
import vm_broker as broker
import vm_dispatch as dispatch


def run(folder, fixture):
    path = folder / 'vm.json'
    resource = dict(fixture['identity'], vm_request=str(path), read_only=False)
    spec = dict(agent='pi', graphNode='implement', attempt=resource['acpx_attempt_key'],
                revision=resource['base_revision'], model=fixture['model'], policy=dispatch.POLICY,
                readOnly=False, source=fixture['source'], owned=['result.txt'], inputs={},
                images=os.environ['WAVE_TEST_IMAGE_DIR'], node=True, thinking=None)
    path.write_text(json.dumps(spec))
    rows = 250000
    quiet_seconds = 124
    expression = f'sum(i*i for i in range({rows}))'
    replies = [dict(check=f'assert {expression} == {rows}*({rows}-1)*(2*{rows}-1)//6; print({i})')
               for i in range(3)]
    replies.append(dict(program=f"open('result.txt','w').write(str({expression}))", answer='computed'))
    calls, boots = [], []
    real_boot = broker.boot

    def observed_boot(*args, **kwargs):
        start = time.monotonic_ns()
        result = real_boot(*args, **kwargs)
        boots.append(dict(kind=kwargs['kind'], elapsedNs=time.monotonic_ns() - start, result=result))
        return result

    def scripted(spec, payload, system, deadline, policy):
        broker.mark('provider')
        reply = replies[len(calls)]
        calls.append(dict(policy=policy, payload=json.loads(payload), reply=reply))
        with broker.activity(True, {}) as writer:
            os.write(writer, b'.')
            if len(calls) == 1:
                time.sleep(quiet_seconds)
        broker.mark('returned')
        return reply

    with patch.object(broker, 'ask', scripted), patch.object(broker, 'boot', observed_boot):
        broker.execute(path, spec, [fixture['task']])
    _, delta = dispatch.collect(resource)
    execution = json.loads(path.with_suffix('.execution').read_bytes())
    print(json.dumps(dict(rows=rows, quietSeconds=quiet_seconds, calls=calls, boots=boots,
                          checks=execution['checks'], proofs=resource['vm_checks'], delta=delta)))


if __name__ == '__main__':
    os.umask(0o077)
    run(Path(sys.argv[1]), json.load(sys.stdin))
