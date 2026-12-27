"""US-002 M03/M04: publishing stays cheap, bounded and non-fatal for a long attempt.

Synthetic data only: a temporary directory, the golden fixture binding, and patched
or real local writes. No provider, network, credentials or real workspace. The
stalled-writer stress rendezvous with a barrier rather than guessing timing.
"""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_progress as progress

GOLDEN = Path(__file__).resolve().parents[1] / 'progress-golden'
BINDING = json.loads((GOLDEN / 'binding.json').read_text())
TERMINAL = ('finished', 'failed')


def _wait_for(predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.005)
    return predicate()


class Publish(unittest.TestCase):
    def test_provider_call_matches_activity_past_sequence_96(self):
        activity = json.loads((GOLDEN / 'vm-activity.json').read_text())
        terminal = threading.Event()

        def write(target, state):
            if target.name == 'vm-progress.json' and state.get('phase') in TERMINAL:
                terminal.set()

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', write):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, BINDING['key']):
                state, _, observer = progress._active.get()
                self.assertEqual(state['attempt'], BINDING['digest'])
                for _ in range(60):
                    progress.mark('provider')
                    progress.mark('returned')
                self.assertGreater(state['sequence'], 96)
                self.assertGreater(state['calls'], 16)
                progress.mark('provider')
                call = progress.provider_call()
                self.assertEqual(call, state['calls'])
                self.assertIsNotNone(observer)
                observer.observe(call, activity['lastEventAt'])
                self.assertEqual(observer.latest,
                                 dict(attempt=BINDING['digest'], call=call, lastEventAt=activity['lastEventAt']))
                self.assertEqual(set(observer.latest), set(activity))
            self.assertTrue(terminal.wait(5))

    def test_alternating_marks_across_10000_events_keep_counters_and_identity(self):
        captured = []
        terminal = threading.Event()

        def write(target, state):
            if target.name == 'vm-progress.json':
                captured.append(state)
                if state.get('phase') in TERMINAL:
                    terminal.set()

        events = 0
        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', write):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, BINDING['key']):
                state, _, _ = progress._active.get()
                calls = 0
                for i in range(5000):
                    progress.mark('provider')
                    calls += 1
                    events += 1
                    progress.adaptive_progress(dict(step='s', event='warning', verified=0, verifiedAt=None,
                                                    callsLeft=1, queued=None, timeLeft=i))
                    events += 1
                    progress.mark('returned')
                    events += 1
                self.assertEqual(events, 15000)
                self.assertEqual(progress.provider_call(), calls)
                self.assertEqual(state['calls'], calls)
                self.assertEqual(state['sequence'], 1 + events)
            self.assertTrue(terminal.wait(5))
        final = captured[-1]
        self.assertEqual(final['phase'], 'finished')
        self.assertEqual(final['calls'], calls)
        self.assertEqual(final['sequence'], 1 + events + 1)
        self.assertEqual(final['attempt'], BINDING['digest'])
        self.assertEqual(final['adaptive']['step'], 's')

    def test_stalled_writer_producer_completes_and_drains_latest(self):
        ready = threading.Barrier(2)
        release = threading.Event()
        first = threading.Event()
        terminal = threading.Event()
        written = []

        def write(target, state):
            if target.name != 'vm-progress.json':
                return
            if not first.is_set():
                first.set()
                ready.wait()
                release.wait(5)  # freeze the writer on "disk"
            written.append(state)
            if state.get('phase') in TERMINAL:
                terminal.set()

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', write):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, BINDING['key']):
                self.assertTrue(first.wait(2))
                ready.wait()  # the writer is now stalled; the producer must not wait
                for _ in range(2000):
                    progress.mark('provider')
                    progress.mark('returned')
                state = progress._active.get()[0]
                self.assertEqual(state['calls'], 2000)
                self.assertEqual(state['sequence'], 1 + 4000)
            # tracking exited (close returned) while the writer was still stalled
            self.assertFalse(terminal.is_set())
            release.set()
            self.assertTrue(terminal.wait(5))
        self.assertEqual(written[-1]['phase'], 'finished')
        self.assertEqual(written[-1]['calls'], 2000)
        self.assertEqual(written[-1]['sequence'], 1 + 4000 + 1)
        self.assertLessEqual(len(written), 4)  # coalesced, not one write per event

    def test_failed_writes_do_not_change_worker_result(self):
        terminal = threading.Event()

        def write(target, state):
            if state.get('phase') in TERMINAL:
                terminal.set()
            raise OSError('synthetic disk failure')

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', write):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'key'):
                progress.mark('provider')
                result = 'worker-result'
            self.assertEqual(result, 'worker-result')
            self.assertTrue(terminal.wait(5))

    def test_shutdown_exception_preserves_original_and_signals_failed(self):
        captured = []
        terminal = threading.Event()

        def write(target, state):
            if target.name == 'vm-progress.json':
                captured.append(state)
                if state.get('phase') == 'failed':
                    terminal.set()

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', write):
            path = Path(tmp) / 'vm.json'
            with self.assertRaisesRegex(ValueError, 'worker boom'):
                with progress.tracking(path, 'key'):
                    progress.mark('provider')
                    raise ValueError('worker boom')
            self.assertTrue(terminal.wait(5))
        self.assertEqual(captured[-1]['phase'], 'failed')

    def test_publisher_failure_never_masks_worker_exception(self):
        terminal = threading.Event()

        def write(target, state):
            if state.get('phase') in TERMINAL:
                terminal.set()
            raise OSError('synthetic disk failure')

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', write):
            path = Path(tmp) / 'vm.json'
            with self.assertRaisesRegex(ValueError, 'worker boom'):
                with progress.tracking(path, 'key'):
                    raise ValueError('worker boom')
            self.assertTrue(terminal.wait(5))

    def test_steady_state_cadence_bounded_and_terminal_bypasses(self):
        writes = []

        def write(target, state):
            if target.name == 'vm-progress.json':
                writes.append((time.monotonic(), state.get('phase')))

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', write):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'key'):
                start = time.monotonic()
                while time.monotonic() - start < 1.0:
                    progress.mark('provider')
                    progress.mark('returned')
            self.assertTrue(_wait_for(lambda: any(p in TERMINAL for _, p in writes)))
        steady = [t for t, p in writes if p not in TERMINAL]
        self.assertGreaterEqual(len(steady), 1)
        self.assertLessEqual(len(steady), 8)  # ~4/s over one second, not one write per event
        if len(steady) >= 3:
            span = steady[-1] - steady[1]
            rate = (len(steady) - 2) / span if span > 0 else float('inf')
            self.assertLessEqual(rate, 4.2)
        self.assertTrue(any(p in TERMINAL for _, p in writes))

    def test_published_snapshots_are_immutable_copies(self):
        state = dict(attempt='d', sequence=1, adaptive=dict(step='s', queued=None))
        snap = progress._snapshot(state)
        state['sequence'] = 2
        state['adaptive']['step'] = 'changed'
        self.assertEqual(snap['sequence'], 1)
        self.assertEqual(snap['adaptive']['step'], 's')
        self.assertIsNot(snap['adaptive'], state['adaptive'])

        offers = []
        terminal = threading.Event()

        class Recording(progress.LatestMailbox):
            def offer(self, snapshot):
                offers.append(snapshot)
                super().offer(snapshot)

        def write(target, state):
            if target.name == 'vm-progress.json' and state.get('phase') in TERMINAL:
                terminal.set()

        with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', write), \
                patch.object(progress, 'LatestMailbox', Recording):
            path = Path(tmp) / 'vm.json'
            with progress.tracking(path, 'key'):
                progress.mark('provider')
                live = progress._active.get()[0]
                live['calls'] = 999  # mutate after the offer
            self.assertTrue(terminal.wait(5))
        provider = next(s for s in offers if s.get('phase') == 'provider')
        self.assertEqual(provider['calls'], 1)

    def test_private_atomic_file_protocol_and_no_symlink_follow(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            milestone = path.with_name('vm-progress.json')
            canary = Path(tmp) / 'canary'
            canary.write_text('secret')
            milestone.symlink_to(canary)
            published = threading.Event()
            write = progress._write

            def record_publication(target, state):
                write(target, state)
                if target == milestone and state.get('phase') == 'finished':
                    published.set()

            # Inspect only after replacement. A concurrent stat can race the symlink rename.
            with patch.object(progress, '_write', record_publication):
                with progress.tracking(path, 'key'):
                    progress.mark('provider')
                self.assertTrue(published.wait(5))
            self.assertFalse(milestone.is_symlink())
            data = milestone.read_bytes()
            self.assertLessEqual(len(data), 1024)
            self.assertTrue(stat.S_ISREG(milestone.stat().st_mode))
            self.assertEqual(milestone.stat().st_mode & 0o777, 0o600)
            self.assertEqual(canary.read_text(), 'secret')  # the symlink target was never written
            state = json.loads(data)
            self.assertEqual(state['attempt'], hashlib.sha256(b'key').hexdigest())
            self.assertEqual(state['phase'], 'finished')


if __name__ == '__main__':
    unittest.main()
