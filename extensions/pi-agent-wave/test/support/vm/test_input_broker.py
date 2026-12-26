"""Exercise the proposal loop without credentials, a guest, or provider traffic."""
import base64
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_broker as broker


class InputBroker(unittest.TestCase):
    def test_context_limit_stops_before_execution(self):
        spec = dict(attempt='fixture', source={}, owned=[], readOnly=True, workflow=dict(inputBudget=5000),
                    inputs={'doc': 'YQ=='}, readableInputs={'doc': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())})

        def provider(_, request, instructions, deadline, policy):
            value = json.loads(request)
            if not value['checkReplies']:
                return dict(runCheck=dict(version=2, id='probe', check='pass'))
            self.assertEqual(value['checkReplies'][0]['code'], 'budget_exhausted')
            self.assertFalse(policy['check'])
            return dict(answer='stop', program='')

        with patch.object(broker, 'ask', provider), patch.object(broker, 'schema', return_value=[]), \
                patch.object(broker, 'workflow_system', return_value='inspect'):
            broker.proposal(spec, 'inspect', lambda _: self.fail('unexpected execution'))

    def test_check_replay_and_output_pages(self):
        spec = dict(attempt='fixture', source={'doc': 'x'*60000}, owned=[], readOnly=True,
                    inputs={'doc': 'YQ=='}, readableInputs={'doc': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())})
        executions = []
        text = b'head' + '🌊'.encode()*1500 + b'tail'
        pages = []

        def check(program):
            executions.append(program)
            stream = dict(binary=False, omitted=0, head=base64.b64encode(text).decode(), tail='')
            return dict(status=0, streams=dict(stdout=stream, stderr=stream))

        def provider(_, request, instructions, deadline, policy):
            value = json.loads(request)
            if not value['repositoryPages']:
                return dict(readFiles=dict(version=2, id='read', reads=[dict(read='doc', offset=0)]))
            if not value['outputPages'] and 'already supplied' not in instructions:
                return dict(runCheck=dict(version=2, id='check', check='pass'))
            cursor = None
            if value['outputPages']:
                self.assertLessEqual(len(json.dumps(value['outputPages'][-1]).encode()), 4096)
                page = value['outputPages'][-1]['data']
                pages.append(page['text'])
                cursor = page['nextCursor']
                if cursor is None:
                    return dict(answer='done', program='')
            return dict(readOutput=dict(version=2, id=f'p{len(pages)}', handle=value['checks'][0]['handle'],
                                        stream='stdout', cursor=cursor))

        with tempfile.TemporaryDirectory() as root, patch.object(broker, 'ask', provider):
            broker.proposal(spec, 'inspect', check, evidence_path=Path(root) / 'fixture')
        self.assertEqual(executions, ['pass'])
        self.assertEqual(''.join(pages).encode(), text)

    def test_read_input_does_not_run_check(self):
        blob = ('a' * 8191 + '🌊end').encode()
        identity = dict(bytes=len(blob), sha256=hashlib.sha256(blob).hexdigest())
        spec = dict(attempt='fixture', source={}, owned=[], readOnly=True,
                    inputs={'doc': base64.b64encode(blob).decode(), 'hidden': 'c2VjcmV0'},
                    readableInputs={'doc': identity})
        pages = []

        def provider(_, request, instructions, deadline, policy):
            value = json.loads(request)
            self.assertTrue(policy['readInput'])
            self.assertIn('read_input', instructions)
            self.assertNotIn('secret', request)
            self.assertEqual(value['runtimeOnlyInputs'], ['hidden'])
            self.assertEqual(value['inputInventory'], [dict(identity, key='doc', mediaType='text/plain')])
            self.assertEqual(value['checks'], [])
            cursor = None
            if value['inputPages']:
                reply = value['inputPages'][-1]
                self.assertGreater(reply['remaining']['checks'], 0)
                pages.append(reply['data']['text'])
                cursor = reply['data']['nextCursor']
                if not cursor:
                    return {'answer': 'done', 'program': ''}
            return {'readInput': dict(version=2, id=str(len(pages)), key='doc', cursor=cursor, maxBytes=8192)}

        with patch.object(broker, 'ask', provider):
            broker.proposal(spec, 'inspect', lambda _: self.fail('unexpected execution'))
        self.assertEqual(''.join(pages).encode(), blob)
        self.assertEqual(len(pages), 2)


if __name__ == '__main__':
    unittest.main()
