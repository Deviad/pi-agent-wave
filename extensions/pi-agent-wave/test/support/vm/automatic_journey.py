"""Private broker/collector journey; the caller owns graph decisions and publication."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import time
from unittest.mock import patch

import delegate_core
import vm_broker as broker
import vm_dispatch as dispatch
from test_adaptive_chain import encoded


def private_images(root, original):
    if not original.is_absolute():
        raise ValueError('absolute image directory required')
    images = root / 'images'
    images.mkdir(mode=0o700)
    # transfer.prepare checks both pins before boot.
    for name in ('Image', 'noble-server-cloudimg-arm64-root.tar.xz'):
        shutil.copyfile(original / name, images / name)
    return images


def elapsed(start):
    return (time.monotonic_ns() - start + 999_999) // 1_000_000


def program(edits):
    return ('from pathlib import Path\n'
            f'for name, text in {edits!r}.items():\n'
            '    path = Path(name)\n'
            '    path.parent.mkdir(parents=True, exist_ok=True)\n'
            '    path.write_text(text)\n')


def attempt(root, case, images, mode, stage, current):
    run = current['run']
    operation = current['operation']
    key = current['attemptKey']
    path = root / stage / 'vm.json'
    path.parent.mkdir(mode=0o700)
    spec = dict(source=current['source'], owned=current['ownedPaths'], protected=list(case['source']),
                inputs={f['name']: encoded(f['content']) for f in case['fixtures']} if mode == 'auto' else {}, images=str(images),
                attempt=key, graphNode='implement', revision=current['revision'], model=current['model'],
                readOnly=False, policy=dispatch.POLICY, workflow=dict(graph='build', inputBudget=current['inputBudget']))
    resource = dict(vm_request=str(path), acpx_attempt_key=key, base_revision=current['revision'],
                    read_only=False, run_id=run, operation_id=operation)
    if case['modes'][mode]['effectiveMode'] == 'auto':
        envelope = dict(current['envelope'], run=run, operation=operation,
                        deadline=time.monotonic_ns() + case['duration'] * 1_000_000)
        if stage == 'altered':
            envelope = json.loads(json.dumps(envelope))
            check_id = envelope['plan']['steps'][0]['checks'][0]
            check = envelope['checks'][check_id]
            changed = next(f['content'] for f in case['fixtures'] if f['name'] == check['fixture']) + '\n'
            spec['inputs'][check['fixture']] = encoded(changed)
            envelope['checks'] = {**envelope['checks'], check_id: dict(check, digest=hashlib.sha256(changed.encode()).hexdigest())}
        spec['adaptive'] = envelope
        if stage == 'repair':
            pages = json.dumps({'@wave/report-repair': current['report']}).encode()
            spec['workflow']['pagesDigest'] = hashlib.sha256(pages).hexdigest()
            path.with_name('workflow-pages.json').write_bytes(pages)
            broker.preflight_repair(path, spec, [current['task']])
        resource['vm_adaptive'] = dispatch.adaptive_binding(spec)
    path.write_text(json.dumps(spec))
    return path, spec, resource, current['task']


def retain(test, root, resource):
    with patch.object(delegate_core, 'graph_db_path', return_value=root / 'graph.db'):
        test.assertEqual(delegate_core.retain_adaptive_chain(resource), [])
    binding = hashlib.sha256(resource['acpx_attempt_key'].encode()).hexdigest()
    directory = root / 'evidence' / resource['run_id'] / ('adaptive-' + binding)
    head = json.loads((directory / 'adaptive/ledger/head').read_text())
    return dict(directory=str(directory), attempt=binding, head=head)


def compare(test, root, case, images):
    for mode in ('off', 'auto'):
        start = time.monotonic_ns()
        report = dict(repository=case['name'], mode=mode, providerCalls=0, checks=0, replayMs=0,
                      recoveredEdits=0, blockedObligations=len(case['pending']), graphOutcome='not exercised',
                      outcome='failed', attempts=[])
        try:
            private = root / mode
            private.mkdir(mode=0o700)
            script = Path(__file__).resolve().parents[1] / 'automatic-journey.ts'
            with subprocess.Popen(['node', '--experimental-strip-types', script, case['name'], mode],
                                  cwd=private, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as graph:
                exercise(test, private, case, images, mode, report, graph)
                result = json.loads(graph.stdout.readline())
                graph.stdin.close()
                test.assertEqual(graph.wait(timeout=30), 0)
                test.assertEqual(result, dict(graphOutcome='terminal', publication='applied',
                                              gates=['review FAIL', 'review PASS', 'test GREEN', 'audit PASS']))
                report.update(result)
            report['outcome'] = 'collected'
        finally:
            report['elapsedMs'] = elapsed(start)
            print('automatic-journey', json.dumps(report, sort_keys=True), flush=True)


def exercise(test, root, case, images, mode, report, graph):
    automatic = mode == 'auto'
    timer = case['name'] == 'timer'
    grant = None
    stages = ['interrupt', 'altered', 'retry', 'repair'] if automatic else ['interrupt', 'retry', 'repair']
    # The altered archive is a negative probe of the same retry, not a second graph attempt.
    for stage in stages:
        if stage != 'retry' or not automatic:
            current = json.loads(graph.stdout.readline())
        start = time.monotonic_ns()
        test.assertEqual(current['stage'], 'retry' if stage == 'altered' else stage)
        if stage in ('altered', 'retry') and automatic:
            replay = current['envelope']['automatic']['replay']
            test.assertGreater(replay['elapsedMs'], 0)
            test.assertEqual({k: replay[k] for k in grant}, grant)
        path, spec, resource, task = attempt(root, case, images, mode, stage, current)
        solution = case['solution'] if stage == 'repair' else case['initial']
        calls, checks = [], []
        metrics = dict(stage=stage, calls=calls, checks=checks)
        report['attempts'].append(metrics)
        boot = broker.boot

        def observe(private, **request):
            test.assertNotEqual(stage, 'altered')
            test.assertFalse(request.get('network'))
            test.assertNotIn('resolver', request)
            result = boot(private, **request)
            if request['kind'] == 'check':
                checks.append(result['status'])
                report['checks'] += 1
                if stage == 'retry' and len(checks) == 1:
                    report['replayMs'] = elapsed(start)
            return result

        def ask(current, payload, *args, **kwargs):
            data = json.loads(payload)
            calls.append(current['owned'])
            report['providerCalls'] += 1
            test.assertNotEqual(stage, 'altered')
            if stage == 'interrupt' and timer and (not automatic or len(calls) == 2):
                raise broker.ProposalDeadline()
            if stage == 'retry' and automatic:
                test.assertTrue(timer)
                test.assertEqual(checks, [1])
                test.assertEqual(current['owned'], ['timer.py'])
                test.assertEqual(data['verifiedCriteria'], spec['adaptive']['plan']['steps'][0]['criteria'])
                test.assertEqual(data['source']['tests/test_timer.py'], case['solution']['tests/test_timer.py'])
            if stage == 'repair':
                test.assertEqual(current['source'], {**case['source'], **case['initial']})
                if automatic:
                    key = '@wave/report-repair'
                    if not data['slices']:
                        return [dict(read=key, offset=i) for i in range(0, data['inventory'][key], 8192)]
                    page = ''.join(item['text'] for item in data['slices'])
                    test.assertIn(case['findings'], json.loads(page)['answer'])
                    test.assertEqual(len(page), data['inventory'][key])
                else:
                    test.assertEqual(data['source'], current['source'])
            edits = {p: solution[p] for p in current['owned'] if current['source'].get(p) != solution[p]}
            return dict(program=program(edits), answer='Applied requested changes')

        try:
            with patch.object(broker, 'ask', ask), patch.object(broker, 'boot', observe):
                if stage == 'altered':
                    with test.assertRaisesRegex(ValueError, 'adaptive_archive_authority_mismatch'):
                        broker.execute(path, spec, [task])
                    test.assertEqual((calls, checks), ([], []))
                    continue
                if stage == 'interrupt' and timer:
                    with test.assertRaisesRegex(broker.ProviderFailure, 'deadline'):
                        broker.execute(path, spec, [task])
                else:
                    broker.execute(path, spec, [task])
            if stage == 'interrupt':
                # Locale has no unfinished model step. Drop delivery after proof, before collection.
                if automatic:
                    test.assertEqual(checks, [1 if timer else 0])
                    grant = retain(test, root, resource)
                print('null', file=graph.stdin, flush=True)
                continue
            excluded, delta = dispatch.collect(resource)
            test.assertEqual(excluded, [])
            test.assertEqual({**spec['source'], **delta['edits']}, {**spec['source'], **solution})
            if automatic and stage == 'retry':
                test.assertEqual(checks, [1, 0] if timer else [0])
                test.assertEqual(calls, [['timer.py']] if timer else [])
                recovered = set(delta['edits']) - {p for paths in calls for p in paths}
                test.assertEqual(recovered, {'tests/test_timer.py'} if timer else {'settings.json'})
                report['recoveredEdits'] = len(recovered)
            if stage == 'repair':
                test.assertEqual(checks, [0] if automatic else [])
                test.assertEqual(set(delta['edits']), {'timer.py'} if timer else {'settings.json'})
            print(json.dumps(delta), file=graph.stdin, flush=True)
        finally:
            metrics['elapsedMs'] = elapsed(start)
