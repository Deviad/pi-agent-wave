"""Bound diagnostics; no provider, guest or operator database."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import delegate_core as core
import vm_dispatch


class FailureCause(unittest.TestCase):
    def failure(self, message, error=None, attempt='test'):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'vm.json'
            path.write_text(json.dumps({'attempt': attempt}))
            event = {'jsonrpc': '2.0', 'id': 2, 'error': {'code': -32603, 'message': message}}
            (root / 'worker.stdout.ndjson').write_text(json.dumps(event))
            resource = dict(vm_request=str(path), acpx_attempt_key='test', agent='agent', node='implement',
                            operation_id='op', run_id='run', attempt_dir=tmp, run_dir=tmp)
            def abort(_, current):
                core.write_failure_diagnostics(current, 'secondary cleanup error')
                return []
            with patch.object(core, 'wait_for_settled_agent'), patch.object(core, 'abort_acpx_attempt', abort), \
                    patch.object(vm_dispatch, 'collect', side_effect=error or ValueError('ambiguous worker launch')):
                with self.assertRaises(core.DelegateError) as raised:
                    core.settle_runtime_attempt(root, resource)
            data = json.loads((root / 'failure-op.json').read_text())
            self.assertNotIn('secondary cleanup error', data['reason'])
            return data.get('vmFailure'), str(raised.exception)

    def test_only_matched_terminal_categories_explain_a_missing_execution(self):
        for message, code in [('VM provider HTTP 429 rate limited', 'provider.request'),
                              ('VM provider stream failed', 'provider.stream'),
                              ('VM proposal deadline exceeded', 'provider.deadline'),
                              ('VM provider invalid proposal (syntax then schema-policy)', 'proposal.invalid'),
                              ('VM execution failed: snapshot.unknown-key', 'snapshot.unknown-key'),
                              ('VM execution failed: guest.program-failed', 'guest.program-failed')]:
            self.assertEqual(self.failure(message), (code, message))
            self.assertIsNone(self.failure(message + ' secret-canary')[0])
            self.assertIsNone(self.failure(message, attempt='another')[0])

    def test_do_not_reclassify_retries_or_override_ownership_refusals(self):
        for error, code, original in [(ValueError('unowned change'), 'inventory.unowned-change', 'inventory.unowned-change'),
                                      (ValueError('missing owned edit'), 'inventory.missing-owned-edit', 'inventory.missing-owned-edit'),
                                      (TimeoutError('VM verification timed out'), 'verification.timeout', 'TimeoutError'),
                                      (TimeoutError('unknown'), None, 'TimeoutError')]:
            self.assertEqual(self.failure('VM provider request failed', error), (code, 'VM settlement refused: ' + original))


if __name__ == '__main__':
    unittest.main()
