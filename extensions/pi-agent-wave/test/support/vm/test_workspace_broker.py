import hashlib
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_broker as broker
from capabilities.guest_workspace import GuestWorkspace


class WorkspaceBroker(unittest.TestCase):
    def setUp(self):
        self.spec = dict(attempt='fixture', graphNode='implement', workflow=dict(graph='build', inputBudget=100000),
                         owned=['app'], readOnly=False, source={'app/code': 'before'}, inputs={'doc': 'YQ=='},
                         readableInputs={'doc': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())})
        stream = dict(binary=False, omitted=0, head='', tail='')
        self.boot = Mock(return_value=dict(status=7, streams=dict(stdout=stream, stderr=stream)))
        self.ws = GuestWorkspace(self.spec, Mock(), self.boot)

    def test_edit_observe_replay_and_conflict(self):
        edit = dict(version=2, id='edit', path='app/code', expectedDigest=hashlib.sha256(b'before').hexdigest(),
                    replacements=[dict(old='before', new='after')])
        run = dict(version=2, id='command', argv=['python3', '-V'], cwd='.', timeoutMs=1000)
        proposals = iter([dict(workspaceEdit=edit), dict(workspaceEdit=edit),
                          dict(workspaceRead=dict(version=2, id='page', path='app/code', offset=0)),
                          dict(workspaceRun=run), dict(workspaceRun=run),
                          dict(workspaceRun=dict(run, cwd='app')), dict(workspaceEdit=dict(edit, id='stale'))])
        guard = Mock()
        def provider(_, request, instructions, deadline, policy):
            self.assertTrue(policy['workspace'])
            proposal = next(proposals, None)
            if proposal:
                return proposal
            replies = json.loads(request)['workspaceReplies']
            self.assertEqual(len(replies), 5)
            self.assertEqual(replies[1]['data']['text'], 'after')
            self.assertEqual(replies[2]['data']['status'], 7)
            self.assertEqual(replies[2]['remaining']['checks'], 4)
            self.assertEqual(replies[3]['code'], 'request_conflict')
            self.assertEqual(replies[4]['kind'], 'blocked')
            return dict(answer='prepared', program='pass')
        with patch.object(broker, 'ask', provider), patch.object(broker, 'schema', return_value=[]), \
                patch.object(broker, 'workflow_system', return_value='inspect'):
            broker.proposal(self.spec, 'edit', Mock(), guard=guard, workspace=self.ws)
        self.boot.assert_called_once()
        self.assertEqual(self.boot.call_args.args[0]['source']['app/code'], 'after')
        self.assertGreaterEqual(guard.call_args_list.count(unittest.mock.call('workspaceRun')), 3)

    def test_repair_existing_empty_file(self):
        path = 'app/code'
        digest = self.ws.edit(path, self.ws.read(path)['digest'], [dict(old='before', new='')])
        self.ws.edit(path, digest, [dict(old='', new='after')])
        self.assertEqual(self.ws.read(path)['text'], 'after')

    def test_invalid_command_keeps_capacity(self):
        from capabilities.inspection import Inspection
        inspection = Inspection({}, Mock(), 1e15, workspace=self.ws)
        args = dict(version=2, id='invalid', argv=['python3', '-c', 'a\nb'], cwd='.', timeoutMs=1000)
        response = inspection.invoke('workspaceRun', args)
        self.assertEqual(response['kind'], 'blocked')
        self.assertEqual(inspection.invoke('workspaceRun', args), response)
        self.assertEqual(inspection.checks, 5)
        self.boot.assert_not_called()

    def test_no_unbound_workspace(self):
        with patch.object(broker, 'ask') as provider, self.assertRaises(ValueError):
            broker.proposal(self.spec, 'edit', Mock(), workspace=self.ws)
        provider.assert_not_called()
