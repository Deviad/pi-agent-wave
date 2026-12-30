import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, call, patch

package = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(package / 'scripts'), str(package / 'lib')]
import vm_broker as broker
from capabilities.workspace_link import WorkspaceLink


class WorkspaceLinkTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.spec = dict(attempt='first', revision='rev', buildInput=dict(revision='rev'), images='images',
                         graphNode='implement', workflow=dict(graph='build', inputBudget=100000),
                         owned=['code'], readOnly=False, source={'code': 'before'}, inputs={'doc': 'YQ=='},
                         readableInputs={'doc': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())},
                         workspaceTools=True, pi='old/path')
        self.required = [dict(argv=['python3', '-V'], cwd='.', timeoutMs=1000)]
        self.publish = Mock()
        self.guard = Mock()
        self.ask = self.enterContext(patch.object(broker, 'ask'))
        self.enterContext(patch.object(broker, 'schema', return_value=[]))
        self.enterContext(patch.object(broker, 'workflow_system', return_value='inspect'))
        self.enterContext(patch.object(broker, 'prepare'))
        self.enterContext(patch.object(broker, 'record'))
        self.boot = self.enterContext(patch.object(broker, 'boot', return_value=dict(
            status=0, output='', tree={'code': 'YWZ0ZXI='})))
        self.edit = dict(workspaceEdit=dict(version=2, id='edit', path='code',
                         expectedDigest=hashlib.sha256(b'before').hexdigest(),
                         replacements=[dict(old='before', new='after')]))

    def session(self, previous=None):
        link = WorkspaceLink(self.root / 'journal', self.required, self.publish, previous)
        broker.session(self.root / 'request', self.spec, 'edit', self.root, guard=self.guard, workspace_link=link)

    def interrupt(self):
        self.ask.side_effect = [self.edit, broker.ProviderFailure('VM provider stream failed')]
        with self.assertRaises(broker.ProviderFailure):
            self.session()
        self.publish.assert_called_once()
        self.assertEqual(self.publish.call_args.args[0], 'first')
        self.boot.assert_not_called()
        self.spec.update(attempt='next', pi='new/path')
        self.ask.reset_mock()
        self.guard.reset_mock()
        return self.publish.call_args.args

    def test_interruption_then_verified_scratch_only(self):
        pin = self.interrupt()
        previous = Mock(return_value=pin)
        self.ask.side_effect = [dict(workspaceRead=dict(version=2, id='read', path='code', offset=0)),
                                dict(answer='prepared', program='pass')]
        self.boot.side_effect = [self.boot.return_value, ['valid', 0, 0], (0, '', {})]
        self.session(previous)
        replies = json.loads(self.ask.call_args.args[1])['workspaceReplies']
        self.assertEqual(replies[0]['data']['text'], 'after')
        check, validation, final = self.boot.call_args_list
        self.assertEqual(validation.kwargs['kind'], 'validate')
        self.assertEqual(final.kwargs['kind'], 'execute')
        self.assertEqual(final.kwargs['source'], {'code': 'before'})
        request = check.kwargs
        self.assertEqual((request['kind'], request['attempt'], request['source']), ('check', 'next', {'code': 'after'}))
        self.assertEqual(self.spec['source'], {'code': 'before'})
        self.assertIn(call('workspaceRun'), self.guard.call_args_list)
        previous.assert_called_with('next')
        self.publish.assert_called_once()

    def test_changed_head_after_check_never_reaches_provider(self):
        pin = self.interrupt()
        with self.assertRaises(ValueError):
            self.session(lambda _: ('first', 'different') if self.boot.called else pin)
        self.boot.assert_called_once()
        self.ask.assert_not_called()

    def test_missing_source_or_changed_binding_refused_before_boot(self):
        pin = self.interrupt()
        with self.assertRaises(ValueError):
            self.session(lambda _: None)
        self.spec['inputs']['other'] = 'Yg=='
        with self.assertRaises(ValueError):
            self.session(lambda _: pin)
        self.boot.assert_not_called()
        self.ask.assert_not_called()

    def test_authorization_errors_do_not_seal(self):
        for error in (PermissionError(), broker.ProviderFailure('VM provider HTTP 403 access denied'),
                      broker.ProviderFailure('VM provider HTTP 401')):
            self.ask.side_effect = [self.edit, error]
            with self.assertRaises(type(error)):
                self.session()
        self.publish.assert_not_called()
        self.assertFalse((self.root / 'journal').exists())

    def test_interruption_without_edits_preserves_failure(self):
        self.ask.side_effect = broker.ProviderFailure('VM provider request failed')
        with self.assertRaises(broker.ProviderFailure):
            self.session()
        self.publish.assert_not_called()

    def test_seal_rechecks_edit_authority(self):
        def guard(method=None):
            if method == 'workspaceEdit' and self.ask.call_count == 2:
                raise PermissionError('revoked')
        self.guard = guard
        self.ask.side_effect = [self.edit, broker.ProviderFailure('VM provider request failed')]
        with self.assertRaises(PermissionError):
            self.session()
        self.publish.assert_not_called()

    def test_requires_bound_tools(self):
        self.guard = None
        with self.assertRaises(ValueError):
            self.session()
        del self.spec['workspaceTools']
        with self.assertRaises(ValueError):
            self.session()
        self.ask.assert_not_called()
