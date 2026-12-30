"""US-005 adaptive bridge (tasks/prd-vm-progress-reliability.md, M09/M10).

Synthetic clocks, meters and temporary directories only: no network, credentials,
real workspace or provider. The bridge consumes the existing controller events at
the caller; it never instantiates a second BudgetController for rendering, never
invents delivery, and projects only bounded enums and ordinals into the detail.
"""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

PACKAGE = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(PACKAGE / 'scripts'))
from adaptive.budget_controller import BudgetController
from adaptive.control import Control
from progress_accumulator import ProgressAccumulator
import vm_progress as progress

TERMINAL = ('finished', 'failed')
CROSSINGS = ['warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted']
BRIDGE_KEYS = {'step', 'ordinal', 'event', 'verified', 'verifiedAt', 'queued', 'delivered',
               'callsLeft', 'timeLeft', 'thresholds', 'crossed', 'stop', 'tokens'}


def bridge(**over):
    detail = dict(step='step-1', ordinal=1, event='warning', verified=0, verifiedAt=None,
                  queued='warning', delivered=None, callsLeft=12, timeLeft=3300000,
                  thresholds=[70, 85, 95, 100], crossed=['warning'], stop=None, tokens=None)
    detail.update(over)
    return detail


def _wait_for(predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.005)
    return predicate()


def _read_terminal(path):
    base_path = path.with_name('vm-progress.json')
    work_path = path.with_name('vm-work.json')
    if not _wait_for(lambda: base_path.exists() and json.loads(base_path.read_text())['phase'] in TERMINAL):
        raise AssertionError('terminal base snapshot never reached disk')
    base = json.loads(base_path.read_text())
    work = json.loads(work_path.read_text()) if work_path.exists() else None
    return base, work


def _read_settled(path):
    # The publisher is a daemon that is never joined; wait for the final work generation
    # beside the terminal base so temporary-directory cleanup cannot race its last write.
    base, _ = _read_terminal(path)
    work_path = path.with_name('vm-work.json')
    if not _wait_for(lambda: work_path.exists() and json.loads(work_path.read_text())['sequence'] == base['sequence']):
        raise AssertionError('terminal work detail never settled beside the base snapshot')
    return base, json.loads(work_path.read_text())


class Bridge(unittest.TestCase):
    def setUp(self):
        # One deterministic monotonic clock drives the guard and the single controller.
        self.now = [1_000_000_000_000]
        patcher = patch('time.monotonic_ns', new=lambda: self.now[0])
        patcher.start()
        self.addCleanup(patcher.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'vm.json'
        self.plan = dict(thresholds=[70, 85, 95, 100], stepWallMs=1000, reserveMs=1000, maxProviderCalls=12)
        self.reports = []
        self.control = self.new_control(self.plan, self.reports.append)
        self.step = dict(id='step-1', criteria=['c1'], goal='fixture', paths=['a'])

    def new_control(self, plan, report):
        envelope = dict(deadline=self.now[0] + 60_000_000_000, plan=plan)
        return Control(self.path, envelope, report, lambda *a: True)

    def advance(self, ms):
        self.now[0] += ms * 1_000_000

    def cross(self, usage=None):
        action = self.control.budget.observe() if usage is None else self.control.budget.observe(usage=usage)
        self.control.extend(action['events'])
        return action

    def test_multi_threshold_jump_keeps_ordered_crossings_and_highest_state_once(self):
        self.control.begin(self.step, 1)
        self.advance(960)
        action = self.cross()
        self.assertEqual(list(action['events']), CROSSINGS[:3])
        report = self.reports[-1]
        self.assertEqual(report['crossed'], CROSSINGS[:3])
        self.assertEqual(report['queued'], 'handoff_requested')
        self.assertEqual(report['event'], 'handoff_requested')
        self.assertIsNone(report['stop'])
        self.assertEqual(report['ordinal'], 1)
        self.assertEqual(report['thresholds'], [70, 85, 95, 100])
        self.advance(50)
        action = self.cross()
        self.assertEqual(list(action['events']), ['budget_exhausted'])
        report = self.reports[-1]
        self.assertEqual(report['crossed'], CROSSINGS)
        self.assertIsNone(report['queued'])
        self.assertEqual(report['stop'], 'step_time')

    def test_custom_time_thresholds_are_projected_not_the_defaults(self):
        plan = dict(self.plan, thresholds=[40, 60, 80, 100])
        reports = []
        control = self.new_control(plan, reports.append)
        control.begin(self.step, 1)
        self.advance(450)
        action = control.budget.observe()
        control.extend(action['events'])
        self.assertEqual(list(action['events']), ['warning'])
        self.assertEqual(reports[-1]['thresholds'], [40, 60, 80, 100])
        self.assertEqual(reports[-1]['crossed'], ['warning'])
        self.advance(400)
        action = control.budget.observe()
        control.extend(action['events'])
        self.assertEqual(list(action['events']), ['checkpoint_requested', 'handoff_requested'])
        self.assertEqual(reports[-1]['crossed'], CROSSINGS[:3])

    def test_token_crossings_use_the_metered_limit_and_stop_reason(self):
        plan = dict(self.plan, thresholds=[40, 60, 80, 100], stepOutputTokens=100)
        reports = []
        control = self.new_control(plan, reports.append)
        control.begin(self.step, 1)
        action = control.budget.observe(usage=90)
        control.extend(action['events'])
        self.assertEqual(list(action['events']), CROSSINGS[:3])
        self.assertEqual(reports[-1]['queued'], 'handoff_requested')
        action = control.budget.observe(usage=100)
        control.extend(action['events'])
        self.assertEqual(list(action['events']), ['budget_exhausted'])
        self.assertEqual(reports[-1]['stop'], 'step_tokens')
        self.assertEqual(reports[-1]['tokens'], 0)

    def test_delivery_is_recorded_only_for_a_real_acknowledgement(self):
        self.control.begin(self.step, 1)
        self.advance(750)
        self.cross()
        self.assertEqual(self.reports[-1]['queued'], 'warning')
        self.assertIsNone(self.reports[-1]['delivered'])
        # A further observation without an acknowledgement never invents delivery.
        self.cross()
        self.assertIsNone(self.reports[-1]['delivered'])
        ack = self.control.budget.delivered('warning')
        self.assertEqual(ack, 'instruction_delivered')
        self.control.extend([ack])
        self.assertEqual(self.reports[-1]['delivered'], 'warning')
        self.assertIsNone(self.reports[-1]['queued'])
        with self.assertRaisesRegex(ValueError, 'adaptive_delivery_mismatch'):
            self.control.budget.delivered('checkpoint_requested')

    def test_step_identity_change_resets_step_state_only(self):
        self.control.begin(self.step, 1)
        self.advance(750)
        self.cross()
        self.control.extend([self.control.budget.delivered('warning')])
        self.control.verified(self.step)
        verified_at = self.reports[-1]['verifiedAt']
        self.advance(10)
        self.control.begin(dict(id='step-2', criteria=['c2'], goal='fixture', paths=['b']), 2)
        report = self.reports[-1]
        self.assertEqual(report['step'], 'step-2')
        self.assertEqual(report['ordinal'], 2)
        self.assertEqual(report['crossed'], [])
        self.assertIsNone(report['delivered'])
        self.assertIsNone(report['stop'])
        self.assertIsNone(report['queued'])
        self.assertEqual(report['verified'], 1)
        self.assertEqual(report['verifiedAt'], verified_at)

    def test_rendering_never_instantiates_a_second_budget_controller(self):
        instances = []

        class Counting(BudgetController):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                instances.append(self)

        with patch('adaptive.control.BudgetController', Counting):
            reports = []
            control = self.new_control(self.plan, reports.append)
            control.begin(self.step, 1)
            self.advance(1010)
            action = control.budget.observe()
            control.extend(action['events'])
            control.verified(self.step)
            control.emit('recovery_blocked')
        self.assertEqual(len(instances), 1)
        self.assertIs(control.budget, instances[0])

    def test_bridge_projects_into_the_work_detail_end_to_end(self):
        control = self.new_control(self.plan, progress.adaptive_progress)
        with progress.tracking(self.path, 'attempt-key'):
            control.begin(self.step, 1)
            self.advance(750)
            action = control.budget.observe()
            control.extend(action['events'])
            control.verified(self.step)
        base, work = _read_settled(self.path)
        self.assertIsNotNone(work)
        detail = work['adaptive']
        self.assertEqual(set(detail), BRIDGE_KEYS)
        self.assertEqual(detail['step'], 'step-1')
        self.assertEqual(detail['ordinal'], 1)
        self.assertEqual(detail['event'], 'step_verified')
        self.assertEqual(work['lastWork'], dict(kind='checkpoint_verified', at=detail['verifiedAt']))
        self.assertEqual(work['remaining']['providerCalls'], detail['callsLeft'])
        self.assertEqual(detail['crossed'], ['warning'])
        self.assertEqual(detail['queued'], 'warning')
        self.assertIsNone(detail['delivered'])
        self.assertEqual(detail['verified'], 1)
        self.assertEqual(detail['thresholds'], [70, 85, 95, 100])
        self.assertEqual(work['sequence'], base['sequence'])
        self.assertEqual(base['adaptive']['step'], 'step-1')
        self.assertLessEqual(len(self.path.with_name('vm-progress.json').read_bytes()), 1024)

    def test_maximal_bridge_payload_stays_inside_the_base_byte_limit(self):
        detail = bridge(step='s' * 64, ordinal=4096, event='handoff_requested', verified=3,
                        verifiedAt=2**53 - 1, queued='handoff_requested', delivered='handoff_requested',
                        callsLeft=12, timeLeft=10800000, thresholds=[97, 98, 99, 100],
                        crossed=CROSSINGS[:3], stop=None, tokens=2**53 - 1)
        with progress.tracking(self.path, 'attempt-key'):
            progress.mark('provider')
            progress.adaptive_progress(detail)
        base, work = _read_settled(self.path)
        self.assertLessEqual(len(self.path.with_name('vm-progress.json').read_bytes()), 1024)
        self.assertEqual(work['adaptive'], detail)
        self.assertEqual(base['adaptive']['step'], 's' * 64)

    def test_return_without_crossing_refreshes_measured_balances(self):
        control = self.new_control(dict(self.plan, stepOutputTokens=100), progress.adaptive_progress)
        with progress.tracking(self.path, 'attempt-key'):
            control.begin(self.step, 1)
            control.calls += 1
            progress.mark('provider', controller=control)
            control.budget.observe(usage=9)
            progress.mark('returned', controller=control)
        _, work = _read_settled(self.path)
        self.assertEqual(work['remaining']['providerCalls'], self.plan['maxProviderCalls'] - 1)
        self.assertEqual(work['remaining']['outputTokens'], 91)
        self.assertEqual(work['adaptive']['tokens'], 91)
        self.assertIsNone(work['lastWork'])

    def test_disabled_and_partial_evidence_project_null(self):
        with progress.tracking(self.path, 'attempt-key'):
            self.assertFalse(progress._work.get().adaptive_enabled)
            progress.work_adaptive('warning', dict(callsLeft=13))
            self.assertTrue(progress._work.get().adaptive_enabled)
        _, work = _read_settled(self.path)
        self.assertIsNone(work['adaptive'])

    def test_ordinary_attempt_projects_no_adaptive_intervention(self):
        with progress.tracking(self.path, 'attempt-key'):
            pass
        _, work = _read_settled(self.path)
        self.assertIsNone(work['adaptive'])

    def test_m10_four_states_stay_distinct(self):
        states = []
        # Queued guidance, never delivered.
        self.control.begin(self.step, 1)
        self.advance(750)
        self.cross()
        states.append(self.reports[-1])
        # Acknowledged delivery.
        self.control.extend([self.control.budget.delivered('warning')])
        states.append(self.reports[-1])
        # Verified checkpoint.
        self.control.verified(self.step)
        states.append(self.reports[-1])
        queued, delivered, verified = states
        self.assertEqual(queued['queued'], 'warning')
        self.assertIsNone(queued['delivered'])
        self.assertIsNone(delivered['queued'])
        self.assertEqual(delivered['delivered'], 'warning')
        self.assertEqual(verified['event'], 'step_verified')
        self.assertEqual(verified['verified'], 1)
        self.assertIsNotNone(verified['verifiedAt'])
        # An ordinary attempt projects no adaptive intervention at all.
        acc = ProgressAccumulator('d' * 64)
        self.assertIsNone(acc.freeze(1)['adaptive'])

    def test_accumulator_projects_only_bounded_valid_facts(self):
        acc = ProgressAccumulator('d' * 64)
        acc.adaptive('warning', bridge(), 1000)
        self.assertEqual(acc.freeze(1)['adaptive'], bridge())
        invalid = [dict(ordinal=0), dict(ordinal=4097), dict(ordinal='1'), dict(step='Bad'),
                   dict(event='secret'), dict(verified=4), dict(verifiedAt=0), dict(callsLeft=13),
                   dict(timeLeft=10800001), dict(tokens=-1), dict(queued='secret'),
                   dict(queued='warning', crossed=[]), dict(queued='warning', crossed=CROSSINGS),
                   dict(delivered='secret'), dict(delivered='checkpoint_requested'),
                   dict(stop='secret'), dict(stop='step_time'), dict(crossed=['checkpoint_requested']),
                   dict(crossed=['warning', 'warning']), dict(crossed=CROSSINGS + ['warning']),
                   dict(thresholds=[70, 85, 95]), dict(thresholds=[70, 85, 95, 99]),
                   dict(thresholds=[85, 70, 95, 100]), dict(thresholds=[0, 85, 95, 100]),
                   dict(thresholds=[70, 85, 95, 100, 100])]
        for changes in invalid:
            with self.subTest(changes=changes):
                acc = ProgressAccumulator('d' * 64)
                acc.adaptive('warning', bridge(**changes), 1000)
                self.assertIsNone(acc.freeze(1)['adaptive'])

    def test_custom_thresholds_and_zero_token_balance_project(self):
        acc = ProgressAccumulator('d' * 64)
        detail = bridge(event='step_started', thresholds=[40, 60, 80, 100], tokens=0, queued=None, crossed=[])
        acc.adaptive('step_started', detail, 1000)
        self.assertEqual(acc.freeze(1)['adaptive'], detail)

    def test_canary_text_never_reaches_the_detail(self):
        acc = ProgressAccumulator('d' * 64)
        acc.adaptive('warning', bridge(note='canary-text', path='/secret/canary', prompt='canary-prompt'), 1000)
        text = json.dumps(acc.freeze(1))
        for canary in ('canary-text', '/secret/canary', 'canary-prompt'):
            self.assertNotIn(canary, text)
        self.assertEqual(set(acc.freeze(1)['adaptive']), BRIDGE_KEYS)


if __name__ == '__main__':
    unittest.main()
