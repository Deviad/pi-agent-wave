"""US-003: the accumulator keeps bounded work facts only — counters, balances,
one active call, one latest work signal and one repeat streak. Comparison facts
live in a 32-observation ephemeral window and never reach the frozen detail.
Synthetic data only; no provider, filesystem, workspace or source text.
"""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from progress_accumulator import ProgressAccumulator

TOOLS = ('readInput', 'readFiles', 'readOutput', 'workspaceRead', 'workspaceEdit', 'workspaceRun', 'runCheck')
REMAINING = ('readBytes', 'repositoryBytes', 'checks', 'milliseconds', 'providerCalls', 'outputTokens')
FREEZE_KEYS = {'version', 'attempt', 'sequence', 'inspection', 'lastWork', 'active', 'tools', 'remaining', 'repeat', 'adaptive',
               'completedCalls', 'completedCallsAtLastWork', 'offered', 'exits'}
COUNTERS = {'started', 'ok', 'blocked', 'failed', 'replayed'}


def range_novelty(key, cursor=0, count=10):
    return dict(signal='range', key=key, detail=(cursor, count))


def check_novelty(key, revision=0, cls='zero'):
    return dict(signal='check', key=key, revision=revision, **{'class': cls})


class Accumulator(unittest.TestCase):
    def setUp(self):
        self.acc = ProgressAccumulator('digest')
        self.acc.offer(TOOLS)

    def freeze(self, sequence=1):
        return self.acc.freeze(sequence)

    def test_offered_unused_tools_have_zero_counters_and_absent_tools_stay_absent(self):
        detail = self.freeze()
        self.assertEqual(set(detail['tools']), set(TOOLS))
        for counters in detail['tools'].values():
            self.assertEqual(counters, dict.fromkeys(COUNTERS, 0))
        partial = ProgressAccumulator('digest')
        partial.offer(('readInput',))
        self.assertEqual(set(partial.freeze(1)['tools']), {'readInput'})
        partial.offer(('readInput', 'bogus'))
        self.assertEqual(set(partial.freeze(2)['tools']), {'readInput'})

    def test_begin_complete_counts_each_outcome_once_and_keeps_the_invariant(self):
        for index, outcome in enumerate(('ok', 'blocked', 'failed', 'replayed')):
            self.acc.begin('readInput', 1000 + index)
            self.acc.complete('readInput', outcome, None, {}, 1001 + index)
        counters = self.freeze()['tools']['readInput']
        self.assertEqual(counters, dict(started=4, ok=1, blocked=1, failed=1, replayed=1))
        self.assertLessEqual(sum(counters[k] for k in ('ok', 'blocked', 'failed', 'replayed')), counters['started'])
        self.acc.begin('bogus', 2000)
        self.acc.complete('bogus', 'ok', None, {}, 2001)
        self.assertNotIn('bogus', self.freeze()['tools'])

    def test_active_is_null_or_kind_started_deadline(self):
        self.assertIsNone(self.freeze()['active'])
        self.acc.begin('runCheck', 1000, deadline_at=5000)
        self.assertEqual(self.freeze()['active'], dict(kind='runCheck', startedAt=1000, deadlineAt=5000))
        self.acc.complete('runCheck', 'blocked', None, {}, 1050)
        self.acc.begin('readInput', 1100)
        self.assertEqual(self.freeze()['active'], dict(kind='readInput', startedAt=1100, deadlineAt=None))
        self.acc.complete('readInput', 'ok', None, {}, 1200)
        self.assertIsNone(self.freeze()['active'])

    def test_remaining_are_exact_nonnegative_ints_or_null_never_invented(self):
        balances = dict(readBytes=42000, repositoryBytes=82000, checks=2, milliseconds=91000)
        self.acc.begin('readInput', 1000)
        self.acc.complete('readInput', 'ok', range_novelty('a'), balances, 1001)
        remaining = self.freeze()['remaining']
        self.assertEqual(set(remaining), set(REMAINING))
        for key, value in balances.items():
            self.assertEqual(remaining[key], value)
        self.assertIsNone(remaining['providerCalls'])
        self.assertIsNone(remaining['outputTokens'])
        for bad in (-1, 2**53, 1.5, True, '42', None):
            self.acc.complete('readInput', 'ok', range_novelty('b'), dict(readBytes=bad), 1002)
            self.assertIsNone(self.freeze()['remaining']['readBytes'])
        self.acc.complete('readInput', 'ok', range_novelty('c'), None, 1003)
        self.assertEqual(self.freeze()['remaining'], dict(remaining, readBytes=None))

    def test_new_range_advances_and_replayed_range_repeats_without_advancing(self):
        self.acc.begin('readInput', 1000)
        self.acc.complete('readInput', 'ok', range_novelty('a', 0, 10), {}, 1001)
        detail = self.freeze()
        self.assertEqual(detail['lastWork'], dict(at=1001, kind='new_input_range'))
        self.assertEqual(detail['repeat'], dict(kind='none', consecutive=0, since=None, lastCompletedAt=None))
        for index, now in enumerate((1002, 1003), 1):
            self.acc.complete('readInput', 'ok', range_novelty('a', 0, 10), {}, now)
            repeat = self.freeze()['repeat']
            self.assertEqual(repeat, dict(kind='same_read', consecutive=index, since=1002, lastCompletedAt=now))
            self.assertEqual(self.freeze()['lastWork'], dict(at=1001, kind='new_input_range'))
        self.acc.complete('readInput', 'ok', range_novelty('a', 10, 10), {}, 1004)
        self.assertEqual(self.freeze()['repeat'], dict(kind='none', consecutive=0, since=None, lastCompletedAt=None))
        self.assertEqual(self.freeze()['lastWork'], dict(at=1004, kind='new_input_range'))

    def test_empty_eof_and_replayed_id_never_advance(self):
        eof = dict(signal='range', empty=True, key='a', detail=(10, 0))
        self.acc.complete('readInput', 'ok', eof, {}, 1000)
        self.assertIsNone(self.freeze()['lastWork'])
        self.assertEqual(self.freeze()['repeat']['kind'], 'same_read')
        self.acc.complete('readInput', 'replayed', eof, {}, 1001)
        self.assertEqual(self.freeze()['repeat'], dict(kind='same_read', consecutive=2, since=1000, lastCompletedAt=1001))
        self.assertIsNone(self.freeze()['lastWork'])

    def test_batch_ranges_advance_only_for_fresh_items(self):
        items = [('a', (0, 10)), ('b', (0, 10))]
        self.acc.complete('readFiles', 'ok', dict(signal='ranges', items=items, empty=False), {}, 1000)
        self.assertEqual(self.freeze()['lastWork'], dict(at=1000, kind='new_input_range'))
        self.acc.complete('readFiles', 'ok', dict(signal='ranges', items=items, empty=False), {}, 1001)
        self.assertEqual(self.freeze()['repeat']['kind'], 'same_read')
        self.assertEqual(self.freeze()['lastWork']['at'], 1000)
        self.acc.complete('readFiles', 'ok', dict(signal='ranges', items=items + [('c', (0, 10))], empty=False), {}, 1002)
        self.assertEqual(self.freeze()['lastWork'], dict(at=1002, kind='new_input_range'))
        self.acc.complete('readFiles', 'ok', dict(signal='ranges', items=[], empty=True), {}, 1003)
        self.assertEqual(self.freeze()['repeat']['kind'], 'none')

    def test_edit_advances_only_on_actual_digest_change(self):
        self.acc.complete('workspaceEdit', 'ok', dict(signal='edit', key='a', digest='d1', expected='d0'), {}, 1000)
        self.assertEqual(self.freeze()['lastWork'], dict(at=1000, kind='content_changed'))
        self.acc.complete('workspaceEdit', 'ok', dict(signal='edit', key='a', digest='d1', expected='d1'), {}, 1001)
        self.assertEqual(self.freeze()['repeat'], dict(kind='unknown', consecutive=1, since=1001, lastCompletedAt=1001))
        self.assertEqual(self.freeze()['lastWork']['at'], 1000)
        self.acc.complete('workspaceEdit', 'ok', dict(signal='edit', key='a', digest='d2', expected='d1'), {}, 1002)
        self.assertEqual(self.freeze()['lastWork'], dict(at=1002, kind='content_changed'))
        self.assertEqual(self.freeze()['repeat'], dict(kind='none', consecutive=0, since=None, lastCompletedAt=None))

    def test_check_advances_on_changed_revision_or_class_and_repeats_otherwise(self):
        self.acc.complete('workspaceRun', 'ok', check_novelty('cmd', 0, 'zero'), {}, 1000)
        self.assertEqual(self.freeze()['lastWork'], dict(at=1000, kind='check_observed'))
        self.acc.complete('workspaceRun', 'ok', check_novelty('cmd', 0, 'zero'), {}, 1001)
        self.assertEqual(self.freeze()['repeat'], dict(kind='unknown', consecutive=1, since=1001, lastCompletedAt=1001))
        self.acc.complete('workspaceRun', 'ok', check_novelty('cmd', 1, 'zero'), {}, 1002)
        self.assertEqual(self.freeze()['lastWork']['at'], 1002)
        self.acc.complete('runCheck', 'ok', check_novelty('cmd2', 1, 'nonzero'), {}, 1003)
        self.assertEqual(self.freeze()['lastWork']['at'], 1003)
        self.acc.complete('runCheck', 'ok', check_novelty('cmd2', 1, 'nonzero'), {}, 1004)
        self.assertEqual(self.freeze()['repeat'], dict(kind='same_failure', consecutive=1, since=1004, lastCompletedAt=1004))

    def test_unknown_check_class_is_ambiguous_not_a_verified_repeat(self):
        self.acc.complete('runCheck', 'ok', check_novelty('cmd', 0, 'zero'), {}, 1000)
        self.acc.complete('runCheck', 'ok', check_novelty('cmd', 0, 'unknown'), {}, 1001)
        detail = self.freeze()
        self.assertEqual(detail['repeat'], dict(kind='none', consecutive=0, since=None, lastCompletedAt=None))
        self.assertEqual(detail['lastWork']['at'], 1000)
        self.acc.complete('runCheck', 'ok', check_novelty('cmd', 0, 'zero'), {}, 1002)
        self.acc.complete('runCheck', 'ok', check_novelty('cmd', 0, 'zero'), {}, 1003)
        self.acc.complete('runCheck', 'ok', check_novelty('cmd', 0, 'unknown'), {}, 1004)
        repeat = self.freeze()['repeat']
        self.assertEqual(repeat, dict(kind='none', consecutive=0, since=None, lastCompletedAt=None))

    def test_check_exits_counted_by_status_class_separately_from_transport(self):
        self.acc.complete('runCheck', 'ok', check_novelty('a', 0, 'zero'), {}, 1000)
        self.acc.complete('workspaceRun', 'ok', check_novelty('b', 0, 'zero'), {}, 1001)
        self.acc.complete('workspaceRun', 'ok', check_novelty('c', 0, 'nonzero'), {}, 1002)
        self.acc.complete('runCheck', 'failed', None, {}, 1003)
        self.acc.complete('runCheck', 'blocked', None, {}, 1004)
        self.acc.complete('runCheck', 'replayed', None, {}, 1005)
        self.assertEqual(self.acc.exits, dict(runCheck=dict(zero=1, nonzero=0, unknown=1),
                                              workspaceRun=dict(zero=1, nonzero=1, unknown=0)))
        self.assertEqual(self.freeze()['tools']['runCheck'], dict(started=4, ok=1, blocked=1, failed=1, replayed=1))

    def test_denial_and_failure_repeat_families_reset_on_verified_work(self):
        self.acc.complete('readInput', 'blocked', dict(key='a'), {}, 1000)
        self.acc.complete('readInput', 'blocked', dict(key='a'), {}, 1001)
        self.assertEqual(self.freeze()['repeat'], dict(kind='same_refusal', consecutive=2, since=1000, lastCompletedAt=1001))
        self.acc.complete('readInput', 'failed', dict(key='a'), {}, 1002)
        self.assertEqual(self.freeze()['repeat'], dict(kind='same_failure', consecutive=1, since=1002, lastCompletedAt=1002))
        self.acc.complete('readInput', 'ok', range_novelty('a'), {}, 1003)
        self.assertEqual(self.freeze()['repeat'], dict(kind='none', consecutive=0, since=None, lastCompletedAt=None))

    def test_comparison_window_is_ephemeral_and_bounded_to_32(self):
        for index in range(33):
            self.acc.complete('readInput', 'ok', range_novelty(f'key-{index}'), {}, 1000 + index)
        self.acc.complete('readInput', 'ok', range_novelty('key-0'), {}, 2000)
        self.assertEqual(self.freeze()['lastWork'], dict(at=2000, kind='new_input_range'))
        self.acc.complete('readInput', 'ok', range_novelty('key-32'), {}, 2001)
        self.assertEqual(self.freeze()['repeat']['kind'], 'same_read')
        detail = self.freeze()
        self.assertNotIn('window', detail)
        self.assertEqual(detail['exits'], self.acc.exits)

    def test_freeze_shape_bounded_and_copied(self):
        self.acc.begin('readInput', 1000, deadline_at=5000)
        self.acc.complete('readInput', 'ok', range_novelty('a'), dict(checks=2), 1001)
        detail = self.freeze(88)
        self.assertEqual(set(detail), FREEZE_KEYS)
        self.assertEqual(detail['version'], 2)
        self.assertEqual(detail['attempt'], 'digest')
        self.assertEqual(detail['sequence'], 88)
        self.assertEqual(detail['inspection'], 'unknown')
        self.assertIsNone(detail['adaptive'])
        self.assertLessEqual(len(json.dumps(detail).encode()), 8192)
        detail['tools']['readInput']['ok'] = 999
        detail['remaining']['checks'] = 999
        self.assertEqual(self.freeze(89)['tools']['readInput']['ok'], 1)
        self.assertEqual(self.freeze(89)['remaining']['checks'], 2)
        maximal = ProgressAccumulator('d' * 64, inspection='v2')
        maximal.offer(TOOLS)
        for tool in TOOLS:
            maximal.begin(tool, 2**53 - 1)
            maximal.complete(tool, 'ok', None, dict.fromkeys(REMAINING, 2**53 - 1), 2**53 - 1)
        self.assertLessEqual(len(json.dumps(maximal.freeze(2**53 - 1)).encode()), 8192)

    def test_adaptive_stays_null_but_enabled_state_is_distinguishable(self):
        self.assertFalse(self.acc.adaptive_enabled)
        self.acc.adaptive('warning', dict(callsLeft=13, note='canary-text'), 1000)
        self.assertTrue(self.acc.adaptive_enabled)
        detail = self.freeze()
        self.assertIsNone(detail['adaptive'])
        self.assertNotIn('canary-text', json.dumps(detail))
        self.assertEqual(detail['inspection'], 'unknown')
        self.acc.inspection = 'v2'
        self.assertEqual(self.freeze()['inspection'], 'v2')

    def test_submission_milestone_advances_last_work_without_a_tool_call(self):
        self.acc.complete('readInput', 'blocked', None, {}, 1000)
        self.acc.milestone('proposal_submitted', 1001)
        detail = self.freeze()
        self.assertEqual(detail['lastWork'], dict(at=1001, kind='proposal_submitted'))
        self.assertEqual(detail['repeat'], dict(kind='none', consecutive=0, since=None, lastCompletedAt=None))
        self.assertEqual(detail['tools']['readInput'], dict(started=1, ok=0, blocked=1, failed=0, replayed=0))


if __name__ == '__main__':
    unittest.main()
