import errno
import hashlib
import json
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_broker as broker


def remove_temp_tree(path):
    # macOS APFS can transiently report ENOTEMPTY on rmdir right after unlink under heavy
    # concurrent suite load. Retry bounded; never ignore errors so real leaked files still fail.
    deadline = time.monotonic() + 5.0
    while True:
        try:
            shutil.rmtree(path, ignore_errors=False)
            return
        except FileNotFoundError:
            return
        except OSError as exc:
            if exc.errno not in (errno.ENOTEMPTY, errno.EBUSY) or time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


class BoundBroker(unittest.TestCase):
    def setUp(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(remove_temp_tree, root)
        self.path = root / 'vm.json'
        self.spec = dict(attempt='fixture', images=root.name, model='test', source={}, owned=[], readOnly=True,
                         graphNode='review', workflow=dict(version=1, graph='build', inputBudget=100000),
                         inputs={'doc': 'YQ=='}, readableInputs={'doc': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())})
        self.path.write_text(json.dumps(self.spec))
        self.event = json.dumps(dict(id=1, method='session/prompt', params=dict(sessionId='fixture', prompt=[])))

    def test_dispatch_pin_reaches_real_prompt_child(self):
        import vm_dispatch
        from capabilities.attempt_binding import authorize, revoke
        root = self.path.parent
        attempt = 'run:op:review:0:0:offline/test:pi'
        resource = dict(run_id='run', operation_id='op', acpx_attempt_key=attempt, attempt_dir=str(root),
                        base_dir=str(root), base_revision='vm-create-only', read_only=True, owned_paths=[],
                        worker_config=root / 'config', worker_launcher=root / 'launcher')
        config = dict(agent='pi', selectedModel='offline/test', node='review', noTerminal=False,
                      workflow=self.spec['workflow'], acpxExecutable='unused')
        (root / 'cancel-config.json').write_text('{}')
        with patch.object(vm_dispatch, 'checked'), patch.object(vm_dispatch.shutil, 'which', return_value='unused'):
            vm_dispatch.configure(resource, config, str(root), 'low', 'unused', inputs=self.spec['inputs'],
                                  readable_inputs=self.spec['readableInputs'])
        proxy = shlex.split((root / 'acpx-vm').read_text().splitlines()[-1])
        command = shlex.split(proxy[proxy.index('unused') + 1])
        self.assertEqual(command[-2], '--binding')
        authorize(self.path, json.loads(self.path.read_bytes()), command[-1], 'readInput')
        revoke(self.path)
        child = subprocess.run([*command, '--prompt'], input=self.event.replace('fixture', attempt) + '\n',
                               capture_output=True, text=True, timeout=5, check=True)
        self.assertIn('error', json.loads(child.stdout))
        self.assertFalse(self.path.with_suffix('.claim').exists())

    def test_unpinned_launch_never_executes(self):
        with patch.object(sys, 'stdin', [self.event]), patch.object(broker, 'execute', return_value='unexpected') as execute, patch.object(broker, 'send'):
            with self.assertRaises(ValueError):
                broker.serve(self.path)
            execute.assert_not_called()

    def test_idle_cancellation_blocks_later_prompt(self):
        from capabilities.attempt_binding import issue
        pin = issue(self.path, dict(run_id='run', operation_id='op', acpx_attempt_key='fixture'))
        cancel = json.dumps(dict(method='session/cancel', params=dict(sessionId='fixture')))
        with patch.object(sys, 'stdin', [cancel, self.event]), patch.object(broker, 'send'), \
                patch.object(broker, 'execute', return_value='unexpected') as execute:
            broker.serve(self.path, pin=pin)
            execute.assert_not_called()
        self.assertFalse(self.path.with_name('attempt.epoch').exists())

    def test_active_cancellation_revokes_binding(self):
        from capabilities.attempt_binding import issue
        pin = issue(self.path, dict(run_id='run', operation_id='op', acpx_attempt_key='fixture'))
        inbox = broker.queue.Queue()
        inbox.put(dict(method='session/cancel', params=dict(sessionId='fixture')))
        with patch.object(subprocess, 'Popen') as launch, patch.object(broker.os, 'killpg') as kill, patch.object(broker, 'send'):
            child = launch.return_value.__enter__.return_value
            child.communicate.side_effect = subprocess.TimeoutExpired('fixture', 0.1)
            child.returncode = None
            broker.run_prompt(self.path, json.loads(self.event), inbox, pin)
            kill.assert_called_once_with(child.pid, broker.signal.SIGKILL)
            child.wait.assert_called_once()
        self.assertFalse(self.path.with_name('attempt.epoch').exists())

    def test_revoke_after_provider_before_check(self):
        from capabilities.attempt_binding import issue, revoke
        with self.assertRaises(ValueError):
            issue(self.path, dict(run_id='run', operation_id='op'))
        pin = issue(self.path, dict(run_id='run', operation_id='op', acpx_attempt_key='fixture'))

        def provider(*args):
            revoke(self.path)
            return dict(runCheck=dict(version=2, id='probe', check='pass'))

        with patch.object(sys, 'stdin', [self.event]), patch.object(broker, 'ask', side_effect=provider) as ask, \
                patch.object(broker, 'send') as send, patch.object(broker, 'audit_check') as check, \
                patch.object(broker, 'schema', return_value=[]), patch.object(broker, 'boot') as boot:
            broker.serve(self.path, pin=pin)
            ask.assert_called_once()
            check.assert_not_called()
            boot.assert_not_called()
            self.assertIn('error', send.call_args.kwargs)


if __name__ == '__main__':
    unittest.main()
