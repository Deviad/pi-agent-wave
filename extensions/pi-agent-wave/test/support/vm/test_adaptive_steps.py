"""M4 deterministic adaptive budget; no real provider or VM."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from adaptive.budget_controller import BudgetController


class Budget(unittest.TestCase):
    def setUp(self):
        self.now = 10
        self.tokens = None
        self.policy = dict(thresholds=[70, 85, 95, 100], stepWallMs=1, reserveMs=1)
        self.budget = BudgetController(self.policy, lambda: self.now, lambda: self.tokens)
        self.budget.begin('timer', dict(deadline_ns=4_000_010))

    def test_exact_crossings_and_no_stream_reset(self):
        for pct, event in zip((70, 85, 95, 100), ('warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted')):
            boundary = 10 + pct * 10_000
            self.assertEqual(self.budget.next_deadline_ns(), boundary)
            self.now = boundary - 1
            self.assertEqual(self.budget.observe()['events'], ())
            self.now += 1
            self.assertEqual(self.budget.observe()['events'], (event,))
            self.now += 1
            self.assertEqual(self.budget.observe()['events'], ())
        self.assertIsNone(self.budget.pending())
        self.assertEqual(self.budget.remaining()['time_ns'], 0)
        self.assertIsNone(self.budget.remaining()['tokens'])
        self.assertEqual(self.budget.observe()['stop'], 'step_time')

    def test_jump_delivery_and_verification_are_distinct(self):
        self.now += 960_000
        event = self.budget.observe()
        self.assertEqual(event['events'], ('warning', 'checkpoint_requested', 'handoff_requested'))
        self.assertEqual(self.budget.pending(), 'handoff_requested')
        self.assertEqual(self.budget.observe()['events'], ())
        self.assertEqual(self.budget.delivered('handoff_requested'), 'instruction_delivered')
        self.assertIsNone(self.budget.pending())
        with self.assertRaises(ValueError):
            self.budget.delivered('handoff_requested')

    def test_parent_wins_tie_and_reserve_is_not_spendable(self):
        self.budget.begin('short', dict(deadline_ns=1_000_011))
        self.now += 1
        self.assertEqual(len(self.budget.observe()['events']), 4)
        self.assertEqual(self.budget.observe()['stop'], 'parent_time')
        self.assertIsNone(self.budget.pending())
        with self.assertRaises(ValueError):
            self.budget.begin('late', dict(deadline_ns=1_000_011))

    def test_token_jump_and_unknown_accounting(self):
        self.budget.begin('child', dict(deadline_ns=4_000_010, tokens=50))
        self.assertIsNone(self.budget.remaining()['tokens'])
        self.tokens = 43
        self.assertEqual(self.budget.observe()['events'], ('warning', 'checkpoint_requested'))
        self.assertEqual(self.budget.remaining()['tokens'], 7)
        self.tokens = 50
        self.assertEqual(self.budget.observe()['stop'], 'parent_tokens')
        self.assertIsNone(self.budget.pending())

    def test_cannot_replenish_parent_or_rewind_clock(self):
        self.budget.begin('child', dict(deadline_ns=8_000_010))
        self.assertEqual(self.budget.remaining()['parent_ns'], 3_000_000)
        self.now -= 1
        with self.assertRaises(ValueError):
            self.budget.observe()


if __name__ == '__main__':
    unittest.main()
