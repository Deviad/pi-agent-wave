import hashlib
import json
from pathlib import Path
import shlex
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_broker as broker
import vm_dispatch
from capabilities.attempt_binding import authorize, issue, revoke


class WorkspaceGrant(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / 'vm.json'
        self.resource = dict(run_id='run', operation_id='op', acpx_attempt_key='fixture', attempt_dir=tmp.name,
                             base_dir=tmp.name, base_revision='a' * 40, read_only=False, owned_paths=[self.root / 'app'],
                             worker_config=self.root / 'config', worker_launcher=self.root / 'launcher')
        self.config = dict(agent='pi', selectedModel='offline/test', node='implement', noTerminal=False,
                           workflow=dict(version=1, graph='build', inputBudget=100000), acpxExecutable='unused')
        (self.root / 'cancel-config.json').write_text('{}')

    def configure(self, readable=True):
        inventory = {'doc': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())}
        with patch.object(vm_dispatch, 'checked'), patch.object(vm_dispatch.shutil, 'which', return_value='unused'), \
                patch.object(vm_dispatch, 'snapshot', return_value={'app/code': 'before'}):
            vm_dispatch.configure(self.resource, self.config, str(self.root), 'low', 'unused', inputs={'doc': 'YQ=='},
                                  readable_inputs=inventory if readable else None)
        proxy = shlex.split((self.root / 'acpx-vm').read_text().splitlines()[-1])
        self.pin = shlex.split(proxy[proxy.index('unused') + 1])[-1]
        self.spec = json.loads(self.path.read_bytes())

    def guard(self, method=None):
        authorize(self.path, self.spec, self.pin, method)

    def test_explicit_session(self):
        self.resource['workspace_tools'] = True
        self.configure()
        self.assertIs(self.spec.get('workspaceTools'), True)
        manifest = json.loads((self.root / 'attempt-manifest.json').read_bytes())
        self.assertEqual(manifest['methods'], ['readFiles', 'readInput', 'readOutput', 'runCheck',
                                              'workspaceRead', 'workspaceEdit', 'workspaceRun'])
        proposals = iter([dict(workspaceEdit=dict(version=2, id='edit', path='app/code',
                               expectedDigest=hashlib.sha256(b'before').hexdigest(), replacements=[dict(old='before', new='after')])),
                          dict(workspaceRead=dict(version=2, id='read', path='app/code', offset=0)),
                          dict(workspaceRun=dict(version=2, id='run', argv=['python3', '-V'], cwd='.', timeoutMs=1000))])

        def provider(_, request, instructions, deadline, policy):
            self.assertTrue(policy['workspace'])
            proposal = next(proposals, None)
            if proposal:
                return proposal
            replies = json.loads(request)['workspaceReplies']
            self.assertEqual(replies[1]['data']['text'], 'after')
            self.assertEqual(replies[2]['data']['status'], 7)
            return dict(answer='prepared', program='pass')

        stream = dict(binary=False, omitted=0, head='', tail='')
        result = dict(status=7, output='', tree={}, streams=dict(stdout=stream, stderr=stream))
        with patch.object(broker, 'ask', provider), patch.object(broker, 'schema', return_value=[]), \
                patch.object(broker, 'workflow_system', return_value='inspect'), patch.object(broker, 'prepare'), \
                patch.object(broker, 'boot', return_value=result) as boot, patch.object(broker, 'record'), \
                patch.object(broker, 'recover'):
            self.assertEqual(broker.session(self.path, self.spec, 'edit', self.root, guard=self.guard), 'prepared')
        boot.assert_called_once()
        self.assertEqual(boot.call_args.kwargs['source']['app/code'], 'after')
        revoke(self.path)
        with self.assertRaises(ValueError):
            self.guard('workspaceRun')

    def test_ungranted(self):
        self.configure()
        self.assertNotIn('workspaceTools', self.spec)
        self.guard('readInput')
        for method in ('workspaceRead', 'workspaceEdit', 'workspaceRun'):
            with self.assertRaises(ValueError):
                self.guard(method)
        with patch.object(broker, 'proposal', wraps=broker.proposal) as proposal, \
                patch.object(broker, 'ask', return_value=dict(answer='ok', program='pass')), \
                patch.object(broker, 'prepare'), patch.object(broker, 'boot', return_value=['valid', 0, 0]), \
                patch.object(broker, 'recover'):
            broker.session(self.path, self.spec, 'edit', self.root, guard=self.guard)
            self.assertIsNone(proposal.call_args.kwargs.get('workspace'))
        self.spec['workspaceTools'] = True
        self.path.write_text(json.dumps(self.spec))
        with self.assertRaisesRegex(ValueError, 'ineligible'):
            issue(self.path, self.resource)

    def test_ineligible(self):
        for change in (dict(read_only=True), dict(owned_paths=[]), dict(base_revision='vm-create-only'),
                       dict(workspace_tools=1), dict(vm_nat=True)):
            with self.subTest(change=change), patch.dict(self.resource, {'workspace_tools': True, **change}), self.assertRaises(ValueError):
                self.configure()
        self.resource['workspace_tools'] = True
        with self.assertRaises(ValueError):
            self.configure(readable=False)
        with patch.dict(self.config, node='review'), self.assertRaises(ValueError):
            self.configure()
        with patch.dict(self.config['workflow'], graph='research'), self.assertRaises(ValueError):
            self.configure()
