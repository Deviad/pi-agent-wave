"""Disposable broker trials. No graph, publication, retries or model fallback."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import time
from unittest.mock import patch

PACKAGE = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(PACKAGE / 'scripts'), str(PACKAGE / 'lib')]
import vm_broker as broker
import vm_dispatch as dispatch

MODEL = 'alibaba/deepseek-v4.1-flash-1214'
TASK = ('Create timer.py as a pure Python module. Implement seconds(minutes) returning minutes*60; '
        'remaining(total, elapsed) returning max(0,total-elapsed); expired(total, elapsed) returning elapsed>=total. '
        'Preserve prior functions. No imports or side effects. Submit a complete program directly, without optional checks. '
        'When a step is specified implement only its criteria.')
FUNCTIONS = {'seconds': 'minutes): return minutes*60', 'remaining': 'total, elapsed): return max(0,total-elapsed)',
             'expired': 'total, elapsed): return elapsed>=total'}
TESTS = ['seconds(3)==180', 'remaining(5,2)==3 and remaining(1,2)==0', 'expired(2,2) and not expired(2,1)']


def fixture(spec, deadline):
    checks = {}
    steps = []
    for i, name in enumerate(FUNCTIONS):
        code = ("exec(open('timer.py').read())\nassert " + ' and '.join(TESTS[:i+1]) +
                "\nprint('{\"setup\":\"ok\",\"timer\":\"ok\"}')").encode()
        spec['inputs'][name] = base64.b64encode(code).decode()
        checks[name] = dict(fixture=name, digest=hashlib.sha256(code).hexdigest(), expectedExit=0,
                            assertions=[dict(key='timer', equals='ok')])
        steps.append(dict(id=name, goal='Add only ' + name, criteria=[name], checks=[name], paths=spec['owned'], after=[], fallback=[]))
    group = dict(id='finish', goal='Add remaining and expired only', criteria=list(FUNCTIONS)[1:], checks=list(checks)[1:], paths=spec['owned'],
                 after=['seconds'], fallback=steps[1:])
    plan = dict(steps=[steps[0], group], maxDepth=1, maxSteps=4, maxProviderCalls=12,
                thresholds=[70, 85, 95, 100], stepWallMs=180000, reserveMs=30000)
    return dict(plan=plan, checks=checks, run='timer', operation='impl', deadline=deadline)


def prepare_agent(root, home, live):
    agent = root / 'agent'
    agent.mkdir(mode=0o700)
    if not live:
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from threading import Thread

        class Stub(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                fn = dict(name='submit_changes', arguments=json.dumps(self.server.proposal))
                delta = dict(role='assistant', tool_calls=[dict(index=0, type='function', id='call_timer', function=fn)])
                for part, stop in [(delta, None), ({}, 'tool_calls')]:
                    msg = dict(id='trial', model=MODEL.split('/')[1], object='chat.completion.chunk',
                               choices=[dict(index=0, delta=part, finish_reason=stop)])
                    self.wfile.write(f'data: {json.dumps(msg)}\n\n'.encode())
                self.wfile.write(b'data: [DONE]\n\n')

        server = HTTPServer(('127.0.0.1', 0), Stub)
        Thread(target=server.serve_forever, daemon=True).start()
        catalog = dict(api='openai-completions', baseUrl=f'http://127.0.0.1:{server.server_port}/v1',
                       models=[dict(id=MODEL.split('/')[1])])
        (agent / 'models.json').write_text(json.dumps(dict(providers=dict(alibaba=catalog))))
        (agent / 'auth.json').write_text(json.dumps(dict(alibaba=dict(type='api_key', key='offline'))))
    else:
        from delegate_core import materialize_pi_credentials
        catalog = json.loads((home / '.pi/agent/models.json').read_text())['providers']['alibaba']
        catalog.pop('apiKey', None)
        catalog['models'] = [m for m in catalog['models'] if m['id'] == MODEL.split('/')[1]]
        (agent / 'models.json').write_text(json.dumps(dict(providers=dict(alibaba=catalog))))
        materialize_pi_credentials(agent, home, 'alibaba', MODEL)
    os.environ.update(HOME=str(root), PI_CODING_AGENT_DIR=str(agent))
    os.environ.pop('PI_MODEL_CATALOG', None)
    return None if live else server


def trial(root, adaptive, live, report, *, graph=None):
    if live and graph is not None:
        raise ValueError('offline graphs only')
    home = Path.home()
    images = home / '.cache/pi-agent-wave'
    server = prepare_agent(root, home, live)
    spec = dict(agent='pi', attempt='timer', graphNode='implement', revision='base', model=MODEL, policy=dispatch.POLICY,
                readOnly=False, source={'timer.py': ''}, owned=['timer.py'], inputs={}, images=str(images),
                pi=shutil.which('pi'), providerNode=shutil.which('node'), schemaNode=shutil.which('node'),
                thinking=None, workflow=dict(graph='build', inputBudget=48000))
    path = root / 'vm.json'
    resource = dict(vm_request=str(path), acpx_attempt_key='timer', base_revision='base', read_only=False,
                    run_id='timer', operation_id='impl')
    envelope = fixture(spec, time.monotonic_ns() + 900_000_000_000)
    if graph is not None:
        if graph['model'] != MODEL or graph['inputs'] != spec['inputs']:
            raise ValueError('graph fixture mismatch')
        resource.update(graph['identity'])
        spec.update(attempt=resource['acpx_attempt_key'], revision=resource['base_revision'])
        if adaptive:
            envelope = dict(graph['implementation'], deadline=envelope['deadline'], run=resource['run_id'], operation=resource['operation_id'])
    if adaptive:
        spec['adaptive'] = envelope
        resource['vm_adaptive'] = dispatch.adaptive_binding(spec)
    path.write_text(json.dumps(spec))
    ask, boot = broker.ask, broker.boot

    def counted_boot(*args, **kwargs):
        report['boots'].append(kwargs['kind'])
        result = boot(*args, **kwargs)
        if kwargs['kind'] == 'execute' and kwargs.get('diagnostics') and result[0] == 0:
            timer = result[2].get('timer.py')
            if isinstance(timer, str):
                report.setdefault('timerDigests', []).append(hashlib.sha256(base64.b64decode(timer)).hexdigest())
        return result

    def limited(current, payload, system, deadline, policy, **kwargs):
        step = json.loads(payload).get('currentStep')
        if len(report['calls']) >= 12:
            raise ValueError('trial limit')
        report['calls'].append(step['id'] if step else 'control')
        if not live:
            if step and step['id'] == 'finish':
                raise broker.AdaptiveStop('step_time')
            names = step['criteria'] if step else FUNCTIONS
            text = ''.join(f'def {key}({FUNCTIONS[key]}\n' for key in names)
            server.proposal = dict(program=f"open('timer.py','a').write({text!r})", answer='timer')
        if not broker.native_catalog(current, dict(os.environ), deadline):
            raise ValueError('native transport required')
        if len(report['calls']) == 1:
            evidence = PACKAGE.parents[1] / 'agent-output/adaptive-build/scoped-task'
            if live and not adaptive:
                raise ValueError('control authorization spent')
            if adaptive:
                (evidence if live else root).joinpath('live-adaptive').touch(exist_ok=False)
        return ask(current, payload, system, min(deadline, time.monotonic()+180), dict(policy, noRetries=True), **kwargs)

    with patch.object(broker, 'ask', limited), patch.object(broker, 'boot', counted_boot):
        broker.execute(path, spec, [TASK])
        edits = dispatch.collect(resource)[1]['edits']
        if graph is not None:
            report['edits'] = edits
        report['proofs'] = [item['programSha256'] for item in resource['vm_checks']]
        report['delta'] = {key: hashlib.sha256(value.encode()).hexdigest() for key, value in edits.items()}
        if not adaptive:
            with tempfile.TemporaryDirectory(dir=root) as tmp:
                broker.prepare(Path(tmp), images)
                result = counted_boot(Path(tmp), **dict(spec, source=edits, kind='check', owned=[],
                                      command=base64.b64decode(spec['inputs']['expired']).decode()))
                if result['status'] != 0 or json.loads(result['output']) != {'setup': 'ok', 'timer': 'ok'}:
                    raise ValueError('control verification failed')


if __name__ == '__main__' and sys.argv[1:] == ['graph-offline']:
    os.umask(0o077)
    signal.alarm(900)
    inputs = {}
    template = fixture(dict(inputs=inputs, owned=['timer.py']), 0)
    graph = json.load(sys.stdin)
    if graph is None:
        print(json.dumps(dict(inputs=inputs, task=TASK, model=MODEL, steps=template['plan']['steps'], checks=template['checks'])))
    else:
        report = dict(calls=[], boots=[])
        with tempfile.TemporaryDirectory() as work:
            trial(Path(work), 'implementation' in graph, False, report, graph=graph)
        print(json.dumps(report))
    raise SystemExit(0)


if __name__ == '__main__':
    if sys.argv[1:] not in ([mode, kind] for mode in ('adaptive', 'control') for kind in ('offline', 'live')):
        raise SystemExit('adaptive|control offline|live')
    os.umask(0o077)
    start = time.monotonic()
    signal.alarm(900)
    stats = dict(mode=sys.argv[1], provider=sys.argv[2], calls=[], boots=[])
    try:
        with tempfile.TemporaryDirectory() as work:
            trial(Path(work), sys.argv[1] == 'adaptive', sys.argv[2] == 'live', stats)
    except Exception as error:
        stats['error'] = type(error).__name__
        if sys.argv[2] == 'offline':
            raise
        import traceback
        stats['trace'] = [(Path(f.filename).name, f.lineno) for f in traceback.extract_tb(error.__traceback__)]
        raise SystemExit(1) from None
    finally:
        print(json.dumps(dict(stats, seconds=round(time.monotonic()-start, 3))))
