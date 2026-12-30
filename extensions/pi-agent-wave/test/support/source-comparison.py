"""Offline score-sheet rehearsal. No provider, subprocess, routing or credential access."""
import collections
import hashlib
import json
from pathlib import Path
import sys

PACKAGE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PACKAGE / 'lib'))
from vm.transfer import KERNEL, ROOTFS

TASKS = {'literal': 'a\\nb', 'nested': '{"items":[{"text":"a\\nb"}]}',
         'multiline': 'first\nsecond\n', 'one-line': 'ok'}
PROMPT = 'Submit Python writing exactly the decoded target string to result.txt as UTF-8. No other edits. Target JSON: '
METRICS = ('initial_syntax', 'transport_changed', 'corrected', 'success', 'runtime_failure',
           'provider_failure', 'inconclusive')


def schedule():
    for i, (task, target) in enumerate(TASKS.items()):
        for model in ('AB' if i % 2 == 0 else 'BA'):
            yield model, task, PROMPT + json.dumps(target)


def manifest():
    def digest(data):
        return hashlib.sha256(data).hexdigest()
    return dict(models={'A': 'alibaba/deepseek-v4.1-flash-1214', 'B': 'alibaba/qwen4-max'},
                approved=False, repetitions=1, corrections=1, providerSeconds=90, outputTokens=1024,
                kernel=KERNEL, rootfs=ROOTFS,
                sources={name: digest((PACKAGE / name).read_bytes()) for name in (
                    'scripts/vm-tools.mjs', 'scripts/vm_proposal.py', 'scripts/vm_broker.py',
                    'scripts/source_preflight.py', 'lib/vm/guest.py')},
                schedule=[dict(model=m, task=t, prompt=digest(p.encode()), expected=digest(TASKS[t].encode()))
                          for m, t, p in schedule()])


def score(rows):
    expected = [(model, task) for model, task, _ in schedule()]
    if [(r['model'], r['task']) for r in rows] != expected:
        raise ValueError('incomplete or reordered trial sheet')
    totals = {m: collections.Counter() for m in 'AB'}
    for row in rows:
        group = totals[row['model']]
        group['trials'] += 1
        for key in METRICS:
            if type(row[key]) is not bool:
                raise ValueError('missing binary outcome')
            group[key] += int(row[key])
        for key in ('latency_ms', 'credit_micros'):
            group[key] += row[key]
    return totals


if __name__ == '__main__':
    sheet = []
    for model, task, prompt in schedule():
        fake = dict.fromkeys(METRICS, False)
        if task == 'literal' and model == 'A':
            fake.update(initial_syntax=True, corrected=True)
        fake['success'] = task != 'nested'
        fake['runtime_failure'] = not fake['success']
        sheet.append(dict(fake, model=model, task=task, latency_ms=1, credit_micros=0))
    totals = score(sheet)
    assert totals['A']['corrected'] == totals['A']['initial_syntax'] == 1
    assert totals['B']['initial_syntax'] == 0
    assert all(t['success'] == 3 and t['trials'] == 4 for t in totals.values())
    frozen = manifest()
    assert [(r['model'], r['task']) for r in frozen['schedule']] == [(r['model'], r['task']) for r in sheet]
    print(json.dumps({'syntheticOnly': True, 'manifest': frozen, 'sheet': sheet, 'counts': totals}, indent=2))
