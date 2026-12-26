"""Scripted provider, supervisor over stdio, real broker and clean verification guest."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

package = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(package / 'scripts'), str(package / 'lib')]
import vm_broker as broker
from capabilities import attempt_binding
from capabilities.workspace_link import WorkspaceLink


def previous(current):
    print(current, flush=True)
    return json.loads(input())


def main(root):
    action, attempt, journal = sys.argv[1:]
    base = dict(attempt=attempt, revision='fixture-revision', buildInput=dict(revision='fixture-revision'),
                inputs={'fixture': 'YQ=='}, readableInputs={'fixture': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())},
                graphNode='implement', workflow=dict(graph='build', inputBudget=100000), workspaceTools=True,
                readOnly=False, owned=['note.md'], source={}, images=os.environ.get('WAVE_TEST_IMAGE_DIR', 'unused'))
    required = [dict(argv=['python3', '-c', "assert open('note.md').read() == 'after'"],
                     cwd='.', timeoutMs=10000)]
    request = root / 'request'
    request.write_text(json.dumps(base))
    run, operation, _ = attempt.split(':', 2)
    manifest_pin = attempt_binding.issue(request, dict(run_id=run, operation_id=operation,
                                                       acpx_attempt_key=attempt, workspace_tools=True))
    pin = previous(attempt) if action in ('recover', 'revoke') else None
    if action != 'retain' and not pin:
        raise ValueError('missing supervisor pin')

    boot = broker.boot
    revoked = False
    denied = None

    def verify_guest(*args, **kwargs):
        nonlocal revoked
        result = boot(*args, **kwargs)
        if action == 'revoke' and result['status'] == 0:
            attempt_binding.revoke(request)
            revoked = True
        return result

    def guard(method=None):
        nonlocal denied
        try:
            attempt_binding.authorize(request, base, manifest_pin, method)
        except ValueError as error:
            if revoked and method == 'workspaceRun' and isinstance(error.__cause__, FileNotFoundError):
                denied = error
            raise

    def source(current):
        if current != attempt or previous(current) != pin:
            raise ValueError('stale supervisor pin')
        return pin['sourceAttemptKey'], pin['head']

    def publish(current, head):
        if current != attempt:
            raise ValueError('unexpected seal')
        print('sealed:' + head if pin else head, flush=True)

    link = WorkspaceLink(Path(journal), required, publish, source if pin else None,
                         previous_path=Path(pin['journal']) if pin else None)
    edit = dict(workspaceEdit=dict(version=2, id='edit', path='note.md', expectedDigest='absent',
                                   replacements=[dict(old='', new='after')]))
    read = dict(workspaceRead=dict(version=2, id='read', path='note.md', offset=0))
    interruption = broker.ProviderFailure('VM provider stream failed')
    with patch.object(broker, 'boot', side_effect=verify_guest), \
            patch.object(broker, 'ask', side_effect=[read if pin else edit, interruption]) as ask, \
            patch.object(broker, 'schema', return_value=[]), patch.object(broker, 'workflow_system', return_value='inspect'):
        try:
            broker.session(request, base, 'edit', root, guard=guard, workspace_link=link)
        except ValueError as error:
            if error is not denied:
                raise
            ask.assert_not_called()
            print('revoked')
            return
        except broker.ProviderFailure as error:
            if error is not interruption:
                raise
        else:
            raise AssertionError('missing interruption')
        if pin:
            replies = json.loads(ask.call_args.args[1])['workspaceReplies']
            if replies[0]['data']['text'] != 'after' or base['source']:
                raise ValueError('unexpected scratch state')
            print('restored')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        main(Path(tmp))
