"""Synthetic provider transport; no guest execution or provider configuration."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / 'scripts'))
import vm_broker as broker
import vm_evidence
import delegate_core as core

FIXTURE = json.loads((HERE / 'proposal-facts.json').read_text())
TEXT = dict(type='text', text='secret')
TOOL = dict(type='toolCall')
BAD = [TEXT, TOOL]


def reply(name, **args):
    return [dict(type='text', text=json.dumps(dict(name=name, arguments=args)))]


FINAL = reply('submit_answer', answer='done')
MISS = reply('read_files', reads=[dict(read='missing', offset=0)])


class ProposalFacts(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / 'vm.json'
        self.path.write_text('{"attempt":"attempt"}')
        self.spec = dict(source={'x': 'x'*49000}, owned=[], readOnly=True, model='test/test', pi='unused', thinking=None, attempt='attempt')
        self.resource = dict(vm_request=str(self.path), attempt_dir=str(self.root), run_dir=str(self.root),
                             run_id='run', operation_id='op', acpx_attempt_key='attempt')

    def test_marked_planner_never_spends_an_attempt_local_correction(self):
        self.spec.update(graphNode='thinker_plan', workflow=dict(graph='build', inputBudget=32000,
                         adaptive=dict(version=2, implementationSpecVersion=1)))
        with patch.object(broker, 'ask', side_effect=broker.Rejection('blocks', BAD)) as ask:
            with self.assertRaisesRegex(ValueError, 'SPEC_CORRECTION_UNCERTAIN'):
                broker.proposal(self.spec, [], evidence_path=self.path)
            self.assertEqual(ask.call_count, 1)

    def test_shapes(self):
        def decode(content, native=True):
            return broker.decode({}, time.monotonic()+10, dict(readOnly=True), dict(content=content, stopReason='stop'), native)
        thinking = [dict(type='thinking')]
        self.assertEqual(decode(thinking + FINAL)['answer'], 'done')
        with self.assertRaises(broker.Rejection) as invalid:
            decode(thinking + BAD)
        self.assertEqual(invalid.exception.reason, 'argument-integrity')
        for blocks in [[], [dict(type='secret')], BAD, [TOOL]*2, [TEXT]*4, [TEXT]*255, [TOOL]*256, [TOOL]]:
            with self.assertRaises(broker.Rejection) as raised:
                decode(thinking + blocks, native=blocks not in (BAD, [TOOL]))
            error = raised.exception
            self.assertEqual(error.reason, 'blocks')
            self.assertEqual(error.count, len(blocks) if len(blocks) <= 255 else '256+')
            self.assertEqual(error.kinds, [b['type'] if b['type'] != 'secret' else 'other' for b in blocks[:3]])

    def drive(self, turns, failure=None):
        def response(blocks):
            if isinstance(blocks, Exception):
                return blocks
            message = dict(provider='test', model='test', role='assistant', content=blocks, stopReason='stop')
            return subprocess.CompletedProcess([], 0, json.dumps(dict(type='message_end', message=message)))
        with patch.object(broker.subprocess, 'run', side_effect=list(map(response, turns))) as transport:
            def run():
                return broker.proposal(self.spec, [], evidence_path=self.path)
            if failure:
                with self.assertRaises(failure):
                    run()
            else:
                self.assertEqual(run()['answer'], 'done')
            self.assertEqual(transport.call_count, len(turns))
            deadlines = [call.kwargs['timeout'] for call in transport.call_args_list]
            self.assertEqual(deadlines, sorted(deadlines, reverse=True))
            self.assertTrue(all(0 < d <= 3300 for d in deadlines))

    def facts(self):
        return vm_evidence.load(self.path, 'attempt')['proposalDiagnostic']

    def test_transitions(self):
        for turns, failure, result, validated, rejected in [
                ([BAD, BAD], broker.ProviderFailure, 'rejected', 2, 2),
                ([BAD, FINAL], None, 'accepted', 2, 1),
                ([BAD, MISS], ValueError, 'accepted', 2, 1),
                ([MISS, BAD], broker.ProviderFailure, 'rejected', 2, 1),
                ([MISS, FINAL], None, 'accepted', 2, 0),
                ([BAD, subprocess.TimeoutExpired('fake', 1)], broker.ProviderFailure, 'interrupted', 1, 1)]:
            with self.subTest(result=result, rejected=rejected, validated=validated):
                self.drive(turns, failure)
                facts = self.facts()
                self.assertEqual([facts[k] for k in ('calls', 'validatedReplies', 'rejectedReplies')], [2, validated, rejected])
                self.assertEqual(facts['correction'], dict(afterCall=1, hint=facts['events'][0]['reason'], nextCall=2, result=result))
                self.assertNotIn('secret', json.dumps(facts))

    def test_later_rejection_does_not_reverse_acceptance(self):
        hit = reply('read_files', reads=[dict(read='x', offset=0)])
        self.drive([BAD, hit, BAD], broker.ProviderFailure)
        facts = self.facts()
        self.assertEqual(facts['correction'], dict(afterCall=1, hint='blocks', nextCall=2, result='accepted'))
        self.assertEqual([event['call'] for event in facts['events']], [1, 3])
        self.assertEqual(facts['rejectedReplies'], 2)

    def test_catalog(self):
        with patch.object(broker, 'schema', side_effect=broker.CatalogFailure('validator-failure')):
            self.drive([], broker.ProviderFailure)
        self.assertEqual(self.facts()['calls'], 0)
        self.assertEqual(self.facts()['events'], [dict(call=None, reason='validator-failure')])

    def test_validation(self):
        from vm_proposal_facts import valid
        good = FIXTURE['valid']
        self.assertTrue(valid(good, good['binding']))
        for variant in FIXTURE['variants']:
            self.assertTrue(valid({**good, **variant}, good['binding']), variant)
        for change in FIXTURE['invalid'] + [dict(events=[e, good['events'][1]]) for e in FIXTURE['badEvent']] + [dict(binding='x'*5000)]:
            self.assertFalse(valid({**good, **change}, good['binding']), change)

    def test_publication(self):
        self.drive([BAD, FINAL])
        facts = self.facts()
        vm_evidence.record_broker_failure(self.path, 'attempt', ValueError('later'), 'unknown')
        with patch.object(core, 'graph_db_path', return_value=self.root/'db'):
            core.retain_proposal_metrics(self.resource, aborted=False)
            side = self.root/'evidence'/'run'/f"proposal-{facts['binding']}.json"
            self.assertEqual(side.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(side.read_text()), dict(version=1, binding=facts['binding'], runId='run', operationId='op', coverage='complete', diagnostic=facts))
            bundle = json.loads(core.write_failure_diagnostics(self.resource, 'failed').read_text())
            self.assertEqual(bundle['proposalDiagnostic'], facts)
            self.assertNotIn('proposalDiagnostic', bundle['untrustedDebugEvidence'])
            self.assertEqual(set(bundle['untrustedDebugEvidence']['proposalRejections'][0]), {'reason', 'call', 'shape', 'offered', 'remaining', 'size'})
            core.retain_proposal_metrics(self.resource, aborted=True)
            self.assertEqual(json.loads(side.read_text())['coverage'], 'complete')

    def test_partial_and_corrupt(self):
        self.drive([BAD, FINAL])
        facts = self.facts()
        for case in ('abort', 'early', 'corrupt', 'missing'):
            with self.subTest(case=case), patch.object(core, 'graph_db_path', return_value=self.root/case/'db'):
                graph = self.root/case
                graph.mkdir()
                path = self.path.with_suffix('.debug')
                debug = vm_evidence.load(self.path, 'attempt')
                if case == 'early':
                    debug.pop('proposalFinal')
                if case == 'corrupt':
                    debug.update(proposalFinal=True, proposalDiagnostic=dict(facts, leaked='secret'))
                if case == 'missing':
                    path.unlink()
                else:
                    vm_evidence._publish(path, debug)
                core.retain_proposal_metrics(self.resource, aborted=case == 'abort')
                side = graph/'evidence'/'run'/f"proposal-{facts['binding']}.json"
                data = json.loads(side.read_text())
                self.assertEqual(data['coverage'], 'partial')
                self.assertEqual(data['diagnostic'], None if case in ('missing', 'corrupt') else facts)
                if case == 'corrupt':
                    self.resource['vm_failure_category'] = 'provider.deadline'
                    bundle = core.write_failure_diagnostics(self.resource, 'failed').read_text()
                    self.assertNotIn('secret', bundle)
                    self.assertEqual(json.loads(bundle)['vmFailure'], 'provider.deadline')

    def test_settlement_publishes_before_cleanup(self):
        self.drive([FINAL])
        facts = self.facts()
        self.resource.update(agent='worker', node='search')
        retained = self.root/'runtime-settlement-worker.json'
        retained.write_text('{"candidate":{}}')
        for closed in (True, False):
            graph = self.root/str(closed)
            graph.mkdir()
            side = graph/'evidence'/'run'/f"proposal-{facts['binding']}.json"

            def cleanup(*args):
                self.assertEqual(json.loads(side.read_text())['coverage'], 'complete')
                return [], []

            def abort(*args):
                core.retain_proposal_metrics(self.resource, aborted=True)
                self.assertEqual(json.loads(side.read_text())['coverage'], 'partial')
                return []

            with (patch.object(core, 'graph_db_path', return_value=graph/'db'),
                  patch.object(core, 'wait_for_settled_agent'), patch.object(core, 'retain_incomplete_capture'),
                  patch.object(core, 'read_settlement_evidence', return_value=dict(candidate={})),
                  patch.object(core, 'observe_presentation_identity', return_value=dict(presentationVerified=closed, identityMatches=True)),
                  patch.object(core, 'close_acpx_attempt', return_value=dict(closed=True, noSession=True)),
                  patch.object(core, 'stop_host_services', return_value=[]), patch.object(core, 'close_settled_tab'),
                  patch.object(core, 'verify_cleanup_absence'), patch.object(core, 'abort_acpx_attempt', side_effect=abort),
                  patch.object(core, 'remove_owned_directories', side_effect=cleanup)):
                outcome = core.settle_runtime_attempt(self.root, self.resource)
                self.assertEqual(bool(outcome['postSettlementFailures']), not closed)
                self.assertEqual(retained.read_text(), '{"candidate":{}}')

    def test_broken_publisher(self):
        for error in (OSError('secret'), RuntimeError('broken writer')):
            with patch.object(vm_evidence, '_publish', side_effect=error):
                self.drive([BAD, FINAL])
                self.drive([BAD, BAD], broker.ProviderFailure)


if __name__ == '__main__':
    unittest.main()
