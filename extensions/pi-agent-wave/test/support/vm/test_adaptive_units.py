"""Direct unit tests for adaptive budget, scheduler and checkpoint contracts."""
import math
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts' / 'adaptive'))

from budget_controller import BudgetController, STEP_MS, attempt_seconds  # noqa: E402
from checkpoint_store import CheckpointStore, _LIMIT, _encode, digest  # noqa: E402
def digest_bytes(value):
    return _encode(value)
from step_scheduler import StepScheduler  # noqa: E402


class Clock:
    def __init__(self, now):
        self.now = now

    def __call__(self):
        return self.now


def budget_policy(**overrides):
    policy = dict(thresholds=[25, 50, 75, 100], stepWallMs=1000, reserveMs=100)
    policy.update(overrides)
    return policy


def step(sid, criteria, *, after=(), fallback=(), checks=None):
    return dict(id=sid, name=sid, task=f'do {sid}', after=list(after), criteria=list(criteria),
                fallback=list(fallback), checks=[f'check-{sid}'] if checks is None else list(checks), ownedPaths=[f'{sid}.py'])


class BudgetControllerUnitTest(unittest.TestCase):
    def test_attempt_seconds_mirrors_policy_ceiling(self):
        self.assertEqual(attempt_seconds(STEP_MS), 87000)
        self.assertEqual(attempt_seconds(60_000), 3300)
        self.assertEqual(attempt_seconds(3_600_000), 3300)

    def test_begin_clamps_duration_to_parent_deadline_and_window(self):
        clock = Clock(1_000_000_000)
        budget = BudgetController(budget_policy(stepWallMs=10_000), clock, lambda: None)
        budget.begin('s1', {'deadline_ns': clock() + 2_000_000_000})  # parent 2s, reserve 0.1s -> 1.9s left
        window = budget.window()
        self.assertEqual(window['step_end_ns'] - clock(), 1_900_000_000)
        self.assertEqual(window['outer_end_ns'], clock() + 2_000_000_000)
        self.assertEqual(window['reserve_ns'], 100_000_000)

    def test_begin_refuses_exhausted_parent_and_non_monotonic_clock(self):
        clock = Clock(1_000_000_000)
        budget = BudgetController(budget_policy(), clock, lambda: None)
        with self.assertRaisesRegex(ValueError, 'parent_time'):
            budget.begin('s1', {'deadline_ns': clock() + 100_000_000})  # deadline - reserve == now
        # Refused begin still clamped _parent_end monotonically, so clock advancing stays inside parent only if headroom existed:
        clock2 = Clock(1_000_000_000)
        budget2 = BudgetController(budget_policy(), clock2, lambda: None)
        budget2.begin('s1', {'deadline_ns': clock2() + 10_000_000_000})
        with self.assertRaisesRegex(ValueError, 'adaptive_clock_invalid'):
            budget2.observe(clock2() - 1)
        with self.assertRaisesRegex(ValueError, 'adaptive_clock_invalid'):
            budget2.observe(True)

    def test_usage_must_be_monotonic_nonnegative_int(self):
        clock = Clock(0)
        budget = BudgetController(budget_policy(), clock, lambda: None)
        budget.begin('s1', {'deadline_ns': 100_000_000_000})
        budget.observe(1, usage=50)
        with self.assertRaisesRegex(ValueError, 'adaptive_usage_invalid'):
            budget.observe(2, usage=49)
        with self.assertRaisesRegex(ValueError, 'adaptive_usage_invalid'):
            budget.observe(3, usage=-1)

    def test_delivery_requires_matching_pending_instruction(self):
        clock = Clock(0)
        budget = BudgetController(budget_policy(), clock, lambda: None)
        budget.begin('s1', {'deadline_ns': 100_000_000_000})
        result = budget.observe(250_000_000)  # 25% of 1s step
        self.assertEqual(result, {'events': ('warning',), 'stop': None})
        self.assertEqual(budget.pending(), 'warning')
        with self.assertRaisesRegex(ValueError, 'adaptive_delivery_mismatch'):
            budget.delivered('checkpoint_requested')
        with self.assertRaisesRegex(ValueError, 'adaptive_delivery_mismatch'):
            budget.delivered('')
        self.assertEqual(budget.delivered('warning'), 'instruction_delivered')
        self.assertIsNone(budget.pending())
        self.assertEqual(budget.last_delivery, 'warning')

    def test_multi_threshold_jump_reports_ordered_events_once(self):
        clock = Clock(0)
        budget = BudgetController(budget_policy(), clock, lambda: None)
        budget.begin('s1', {'deadline_ns': 100_000_000_000})
        result = budget.observe(600_000_000)  # 60% of 1s step jumps 25 and 50 together
        self.assertEqual(result['events'], ('warning', 'checkpoint_requested'))
        self.assertIsNone(result['stop'])
        self.assertEqual(budget.pending(), 'checkpoint_requested')
        self.assertEqual(budget.observe(610_000_000), {'events': (), 'stop': None})
        self.assertEqual(budget.pending(), 'checkpoint_requested')

    def test_newer_crossing_supersedes_unacknowledged_instruction_without_losing_events(self):
        clock = Clock(0)
        budget = BudgetController(budget_policy(), clock, lambda: None)
        budget.begin('s1', {'deadline_ns': 100_000_000_000})
        # Cross warning and checkpoint_requested before any delivery: both crossings are
        # reported in `events`, while only the latest instruction is queued for the prompt.
        jumped = budget.observe(600_000_000)
        self.assertEqual(jumped, {'events': ('warning', 'checkpoint_requested'), 'stop': None})
        self.assertEqual(budget.pending(), 'checkpoint_requested')
        with self.assertRaisesRegex(ValueError, 'adaptive_delivery_mismatch'):
            budget.delivered('warning')
        self.assertFalse(hasattr(budget, 'last_delivery'))
        # Advance to handoff_requested before checkpoint_requested was delivered: it too is
        # superseded and reported once, and delivering checkpoint_requested now mismatches.
        second = budget.observe(800_000_000)
        self.assertEqual(second, {'events': ('handoff_requested',), 'stop': None})
        self.assertEqual(budget.pending(), 'handoff_requested')
        with self.assertRaisesRegex(ValueError, 'adaptive_delivery_mismatch'):
            budget.delivered('checkpoint_requested')
        self.assertEqual(budget.delivered('handoff_requested'), 'instruction_delivered')
        self.assertEqual(budget.last_delivery, 'handoff_requested')
        self.assertIsNone(budget.pending())
        # Reaching budget_exhausted stops the step and clears any queued prompt instruction.
        stopped = budget.observe(1_000_000_000)
        self.assertEqual(stopped, {'events': ('budget_exhausted',), 'stop': 'step_time'})
        self.assertIsNone(budget.pending())
        self.assertEqual(budget.last_delivery, 'handoff_requested')

    def test_next_deadline_uses_ceil_and_holds_at_stop(self):
        clock = Clock(0)
        budget = BudgetController(budget_policy(), clock, lambda: None)
        budget.begin('s1', {'deadline_ns': 100_000_000_000})
        self.assertEqual(budget.next_deadline_ns(), (1_000_000_000 * 25 + 99) // 100)
        stopped = budget.observe(1_000_000_000)
        self.assertEqual(stopped, {'events': ('warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted'), 'stop': 'step_time'})
        self.assertIsNone(budget.pending())
        self.assertEqual(budget.last_stop, 'step_time')
        self.assertEqual(budget.next_deadline_ns(), 1_000_000_000)
        self.assertEqual(budget.observe(1_100_000_000), {'events': (), 'stop': 'step_time'})

    def test_stop_reason_distinguishes_step_tokens_from_parent_tokens(self):
        clock = Clock(0)
        budget = BudgetController(budget_policy(stepOutputTokens=40), clock, lambda: None)
        budget.begin('s1', {'deadline_ns': 100_000_000_000, 'tokens': 100})
        result = budget.observe(10, usage=40)
        self.assertEqual(result['stop'], 'step_tokens')

        clock2 = Clock(0)
        budget2 = BudgetController(budget_policy(), clock2, lambda: None)
        budget2.begin('s1', {'deadline_ns': 100_000_000_000, 'tokens': 50})
        self.assertEqual(budget2.observe(10, usage=50)['stop'], 'parent_tokens')

        clock3 = Clock(0)
        budget3 = BudgetController(budget_policy(), clock3, lambda: None)
        budget3.begin('s1', {'deadline_ns': 1_000_000_000})  # parent end at 0.9s
        self.assertEqual(budget3.observe(900_000_000)['stop'], 'parent_time')

    def test_remaining_samples_clock_while_observed_remaining_does_not(self):
        clock = Clock(0)
        budget = BudgetController(budget_policy(), clock, lambda: None)
        budget.begin('s1', {'deadline_ns': 100_000_000_000, 'tokens': 100})
        budget.observe(200_000_000, usage=10)
        clock.now = 700_000_000
        observed = budget.observed_remaining()
        self.assertEqual(observed['time_ns'], 800_000_000)  # still measured at 200ms despite clock moving
        sampled = budget.remaining()  # remaining() advances the controller clock to 500ms... here 700ms
        self.assertEqual(sampled['time_ns'], 300_000_000)
        self.assertEqual(budget.observed_remaining()['time_ns'], 300_000_000)
        budget.observe(clock.now, usage=1000)  # usage exceeds limit -> balance clamped to 0
        self.assertEqual(budget.observed_remaining()['tokens'], 0)


class StepSchedulerUnitTest(unittest.TestCase):
    def test_empty_plan_and_blocked_head_refused(self):
        with self.assertRaisesRegex(ValueError, 'adaptive_empty_plan'):
            StepScheduler([])
        scheduler = StepScheduler([step('b', ['cb'], after=['a']), step('a', ['ca'])])
        with self.assertRaisesRegex(ValueError, 'adaptive_not_ready'):
            scheduler.next_ready()

    def test_complete_rejects_conflict_and_preserves_order(self):
        scheduler = StepScheduler([step('a', ['c1']), step('b', ['c2'], after=['a'])])
        with self.assertRaisesRegex(ValueError, 'adaptive_completion_conflict'):
            scheduler.complete('b')
        scheduler.complete('a')
        # b is now ready; overlapping criteria with an already completed step still conflict
        conflict = StepScheduler([step('x', ['shared']), step('y', ['shared'], after=['x'])])
        conflict.complete('x')
        with self.assertRaisesRegex(ValueError, 'adaptive_completion_conflict'):
            conflict.complete('y')
        self.assertFalse(scheduler.is_complete())

    def test_split_partitions_parent_and_reaches_parent_on_children(self):
        fallback = [step('f1', ['c1a']), step('f2', ['c1b'])]
        parent = step('s1', ['c1a', 'c1b'], fallback=fallback)
        after = step('s2', ['c2'], after=['s1'])
        scheduler = StepScheduler([parent, after])
        scheduler.split_remaining('s1', 'step_time', dict(depth=1, activations=10, calls=10, checks=10, context=1000, time=True))
        self.assertEqual([s['id'] for s in scheduler.pending()], ['f1', 'f2', 's2'])
        scheduler.complete('f1')
        self.assertFalse(scheduler.is_complete())
        self.assertEqual(scheduler.next_ready()['id'], 'f2')
        # s2 depends on 's1' which is only covered once both children cover its criteria
        scheduler.complete('f2')
        self.assertEqual(scheduler.next_ready()['id'], 's2')
        scheduler.complete('s2')
        self.assertTrue(scheduler.is_complete())

    def test_split_checks_partition_and_capacity_before_mutating(self):
        fallback = [step('f1', ['c1a']), step('f2', ['c1b'])]
        parent = step('s1', ['c1a', 'c1b'], fallback=fallback)
        base_remaining = dict(depth=1, activations=5, calls=5, checks=5, context=100, time=True)

        bad_part = StepScheduler([step('s1', ['c1a', 'c1b'], fallback=[step('f1', ['c1a']), step('f2', ['c1a'])])])
        with self.assertRaisesRegex(ValueError, 'adaptive_invalid_partition'):
            bad_part.split_remaining('s1', 'step_time', base_remaining)

        for override in [dict(activations=1), dict(checks=1), dict(context=0), dict(time=False)]:
            rem = dict(base_remaining, **override)
            s = StepScheduler([parent, step('s2', ['c2'], checks=['k', 'k2'])])  # pending checks count 1+1 vs override
            if override == dict(checks=1):
                s = StepScheduler([parent])  # pending checks = 2 > 1
            with self.assertRaisesRegex(ValueError, 'adaptive_insufficient_capacity'):
                s.split_remaining('s1', 'step_time', rem)
            self.assertEqual(s.next_ready()['id'], 's1')  # unchanged

        s2 = StepScheduler([parent])
        with self.assertRaisesRegex(ValueError, 'adaptive_split_ineligible'):
            s2.split_remaining('s1', 'invalid_reason', base_remaining)
        with self.assertRaisesRegex(ValueError, 'adaptive_split_ineligible'):
            s2.split_remaining('wrong', 'step_time', base_remaining)
        with self.assertRaisesRegex(ValueError, 'adaptive_split_ineligible'):
            s2.split_remaining('s1', 'step_time', dict(base_remaining, depth=0))

    def test_single_child_fallback_and_one_to_one_step_not_splittable(self):
        parent = step('s1', ['c1a'], fallback=[step('f1', ['c1a'])])
        s = StepScheduler([parent])
        with self.assertRaisesRegex(ValueError, 'adaptive_split_ineligible'):
            s.split_remaining('s1', 'step_time', dict(depth=1, activations=5, calls=5, checks=5, context=1, time=True))


class CheckpointStoreUnitTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='wave-cp-unit-')
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'ledger'

    def test_create_reopen_and_exclusive_refusal(self):
        store = CheckpointStore(self.path, {'run': 'r1'})
        self.assertEqual(oct(self.path.stat().st_mode & 0o777), '0o700')
        head, records = store.load()
        self.assertEqual(head, digest({'version': 1, 'binding': {'run': 'r1'}}))
        self.assertEqual(records, [])
        head1 = store.append(head, {'step': 1})
        reopened = CheckpointStore(self.path, {'run': 'r1'})
        self.assertEqual(reopened.load(), (head1, [{'step': 1}]))
        with self.assertRaisesRegex(ValueError, 'adaptive_recovery_required'):
            CheckpointStore(self.path, {'run': 'r1'}, exclusive=True)
        # Different binding on existing directory starts from its own head digest -> chain mismatch refused
        with self.assertRaisesRegex(ValueError, 'adaptive_(chain|digest)_mismatch'):
            CheckpointStore(self.path, {'run': 'other'}).load()

    def test_append_is_idempotent_and_refuses_stale_writer(self):
        store = CheckpointStore(self.path, 'bind-a')
        base = store.load()[0]
        head1 = store.append(base, {'x': 1})
        self.assertEqual(store.append(base, {'x': 1}), head1)
        self.assertEqual(len(store.load()[1]), 1)
        with self.assertRaisesRegex(ValueError, 'adaptive_stale_writer'):
            store.append(base, {'x': 2})
        self.assertEqual(store.load()[0], head1)

    def test_committed_ignores_unpublished_orphan_only_when_pinned_to_head(self):
        store = CheckpointStore(self.path, 'bind-a')
        h0 = store.load()[0]
        h1 = store.append(h0, {'n': 1})
        h2 = store.append(h1, {'n': 2})
        self.assertEqual(store.committed(h2), [{'n': 1}, {'n': 2}])
        with self.assertRaisesRegex(ValueError, 'adaptive_archive_head_mismatch'):
            store.committed(h1)  # stale pin != current head file
        # Simulate crash after writing successor record but before replacing 'head': orphan hex file
        orphan = {'binding': store.binding, 'previous': h2, 'record': {'n': 3}}
        orphan_name = digest(orphan)
        (self.path / orphan_name).write_bytes(digest_bytes(orphan))
        self.assertEqual(store.committed(h2), [{'n': 1}, {'n': 2}])  # fenced recovery ignores unpublished orphan
        with self.assertRaisesRegex(ValueError, 'adaptive_ambiguous_checkpoint'):
            store.load()  # unfenced load refuses ambiguous unpublished record

    def test_tampered_chain_and_unexpected_files_fail_closed(self):
        store = CheckpointStore(self.path, 'bind-a')
        h0 = store.load()[0]
        h1 = store.append(h0, {'n': 1})
        # Canonicality: rewrite record file with non-canonical JSON
        rec_file = self.path / h1
        raw = rec_file.read_bytes()
        rec_file.write_bytes(b' ' + raw)
        with self.assertRaisesRegex(ValueError, 'adaptive_invalid_record'):
            store.load()

        # Clean store then drop an unexpected regular file
        self.path.rename(Path(self.tmp.name) / 'ledger-old')
        store2 = CheckpointStore(self.path, 'bind-a')
        store2.append(store2.load()[0], {'n': 1})
        (self.path / 'stray').write_text('x')
        with self.assertRaisesRegex(ValueError, 'adaptive_ambiguous_checkpoint'):
            store2.load()

    def test_root_permissions_hardlinks_and_size_limits_enforced(self):
        store = CheckpointStore(self.path, 'bind-a')
        os.chmod(self.path, 0o755)
        with self.assertRaisesRegex(ValueError, 'adaptive_unsafe_root'):
            store.load()
        os.chmod(self.path, 0o700)

        head = store.load()[0]
        h1 = store.append(head, {'payload': 'x' * 100})
        alias = ('f' if h1[0] != 'f' else 'e') * 64
        os.link(self.path / h1, self.path / alias)
        with self.assertRaisesRegex(ValueError, 'adaptive_(chain|unsafe)_'):
            store.load()
        (self.path / alias).unlink()

        with self.assertRaisesRegex(ValueError, 'adaptive_record_overflow'):
            store.append(h1, {'big': 'x' * (_LIMIT + 10)})

    def test_digest_is_canonical_and_rejects_nan(self):
        self.assertEqual(digest({'a': 1, 'b': 2}), digest({'b': 2, 'a': 1}))
        with self.assertRaises(ValueError):
            digest({'v': math.nan})


if __name__ == '__main__':
    unittest.main()
