"""Exercise the fixture overlay with the real proposal loop, without a provider or VM."""

import runpy
import shutil
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent


def verify(broker):
    final = {'answer': 'submitted', 'program': 'pass'}
    client = {'workflow': {'graph': 'build'}, 'graphNode': 'implement', 'readOnly': False,
              'owned': ['client.txt'], 'source': {}}
    executed = []

    def probe(program):
        executed.append(program)
        return {'status': 0, 'output': 'stable\n'}

    def offer(spec, limit):
        def ask(_, payload, system, deadline, policy):
            available = limit - len(executed)
            assert policy['check'] == (available > 0), (available, policy)
            if available:
                assert f'run_check(check="<Python>"): {available} remaining' in system, system
                return {'check': 'import slow_client'}
            assert 'run_check(' not in system
            return final

        executed.clear()
        with patch.object(broker, 'ask', ask):
            assert broker.proposal(spec, ['fixture'], probe) == final
        assert executed == ['import slow_client'] * limit

    offer(client, 2)
    offer(dict(client, owned=['journeys.txt']), 3)
    offer(dict(client, owned=['client.txt', 'journeys.txt']), 3)
    offer(dict(client, owned=['nested/client.txt']), 3)
    offer(dict(client, graphNode='review'), 3)
    assert broker.fixture_check_limit(dict(client, readOnly=True)) == 3
    assert broker.fixture_check_limit(dict(client, workflow={'graph': 'research'})) == 3

    # Bypass tool selection deliberately: even a stale validated request must not execute.
    executed.clear()
    with patch.object(broker, 'ask', return_value={'check': 'import slow_client'}):
        try:
            broker.proposal(client, ['fixture'], probe)
        except ValueError as error:
            assert str(error) == 'invalid or exhausted check'
        else:
            raise AssertionError('third check accepted')
    assert executed == ['import slow_client'] * 2


if __name__ == '__main__':
    runner = runpy.run_path(str(HERE / 'run.py'))
    package = runner['PACKAGE']
    with tempfile.TemporaryDirectory() as tmp:
        scripts = Path(tmp) / 'scripts'
        scripts.mkdir()
        shutil.copyfile(package / 'scripts/vm_broker.py', scripts / 'vm_broker.py')
        runner['apply_client_budget'](Path(tmp))
        sys.path[:0] = [str(scripts), str(package / 'scripts'), str(package / 'lib')]
        import vm_broker

        verify(vm_broker)
