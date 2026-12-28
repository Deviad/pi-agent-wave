"""Capture the broker's serialized request before either transport can open."""
import hashlib
import json
from tempfile import TemporaryDirectory
from pathlib import Path
import sys
import time
from types import SimpleNamespace
from unittest.mock import patch

installed = len(sys.argv) == 2
package_root = Path(sys.argv[1]).resolve() if installed else Path(__file__).resolve().parents[2]
sys.path.insert(0, str(package_root / 'scripts'))
import vm_broker as broker  # noqa: E402


def capture(kind, data):
    if kind == 'request':
        request = json.loads(data)
        if Path(broker.__file__).resolve() != package_root / 'scripts/vm_broker.py':
            raise AssertionError('unexpected broker source')
        print(json.dumps(dict(user=request['payload'], system=request['system'], tools=tools, installed=installed)))
        raise SystemExit(0)


def catalog(*args, **kwargs):
    result = schema(*args, **kwargs)
    tools.extend(result)
    return result


schema = broker.schema
tools = []
item = json.load(sys.stdin)
active = item.get('active', 0)
step = item['steps'][active]
plan = dict(steps=item['steps'], maxProviderCalls=4, reserveMs=1000)
if 'assignment' in item:
    plan.update(implementationSpecVersion=1, specifications={step['id']: item['assignment']},
                acceptedDigest=item['assignment']['acceptedDigest'])
control = SimpleNamespace(reader=SimpleNamespace(cards=[], remaining=0), step=step, plan=plan,
                          completed=[key for s in item['steps'][:active] for key in s['criteria']],
                          reads=0, calls=0, deadline=time.monotonic_ns()+60_000_000_000,
                          debit=lambda _: None, budget=None, cancelled=False)
spec = dict(source={}, owned=item['ownedPaths'], readOnly=False, graphNode='implement',
            model='offline/fixture', thinking=None, pi='', providerNode='',
            workflow=dict(graph='build', inputBudget=item.get('budget', 32000)))
with (patch.object(broker, 'native_catalog', return_value=item.get('native', False)),
      patch.object(broker, 'begin', return_value={}), patch.object(broker, 'schema', catalog),
      patch.object(broker, 'publish', capture), patch.object(broker, 'activity', side_effect=AssertionError)):
    with TemporaryDirectory() as root:
        evidence = Path(root) / 'evidence'
        if 'v1' in item:
            spec['adaptive'] = {}
            data = json.dumps({'@wave/report-0': 'legacy mixed plan'}).encode()
            pages = Path(root) / 'workflow-pages.json'
            pages.write_bytes(data)
            pages.chmod(0o600)
            spec['workflow']['pagesDigest'] = hashlib.sha256(data).hexdigest()
        if 'repair' in item:
            spec['adaptive'] = {'automatic': {'repair': item['repair']}}
            data = json.dumps({'@wave/report-repair': item['report']}).encode()
            pages = Path(root) / 'workflow-pages.json'
            pages.write_bytes(data)
            pages.chmod(0o600)
            spec['workflow']['pagesDigest'] = hashlib.sha256(data).hexdigest()
        broker._proposal(spec, [item['task']], None, None, evidence, None, control)
