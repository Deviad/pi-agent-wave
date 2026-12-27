"""US-002 M04: the latest-value mailbox is memory-only, bounded and non-blocking.

Synchronization uses barriers/events, never timing guesses, for the stalled-consumer
stress. No filesystem, provider or network work happens here.
"""
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from progress_mailbox import END, LatestMailbox


class Mailbox(unittest.TestCase):
    def test_offer_coalesces_to_the_latest_pending(self):
        box = LatestMailbox()
        for n in range(10000):
            box.offer(dict(n=n))
        self.assertEqual(box.take(), dict(n=9999))
        self.assertIsNone(box.take(0))  # open and empty after the drain

    def test_take_returns_pending_then_waits(self):
        box = LatestMailbox()
        box.offer(dict(v=1))
        self.assertEqual(box.take(), dict(v=1))
        result = []
        ready = threading.Barrier(2)

        def consumer():
            ready.wait()
            result.append(box.take())

        thread = threading.Thread(target=consumer, daemon=True)
        thread.start()
        ready.wait()
        box.offer(dict(v=2))
        thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(result, [dict(v=2)])

    def test_close_stores_final_and_drains_then_end(self):
        box = LatestMailbox()
        box.offer(dict(a=1))
        box.close(dict(final=True))
        self.assertEqual(box.take(), dict(final=True))
        self.assertIs(box.take(), END)
        self.assertIs(box.take(), END)

    def test_close_without_final_drains_pending(self):
        box = LatestMailbox()
        box.offer(dict(a=1))
        box.close()
        self.assertEqual(box.take(), dict(a=1))
        self.assertIs(box.take(), END)

    def test_offer_after_close_is_ignored(self):
        box = LatestMailbox()
        box.close(dict(f=1))
        box.offer(dict(x=2))
        self.assertEqual(box.take(), dict(f=1))
        self.assertIs(box.take(), END)

    def test_take_timeout_returns_none_while_open_and_empty(self):
        box = LatestMailbox()
        self.assertIsNone(box.take(0.01))
        box.offer(dict(v=1))
        self.assertEqual(box.take(0.01), dict(v=1))
        box.close()
        self.assertIs(box.take(0.01), END)

    def test_stalled_consumer_producer_never_blocks_and_memory_is_bounded(self):
        box = LatestMailbox()
        ready = threading.Barrier(2)
        release = threading.Event()
        taken = []

        def consumer():
            ready.wait()
            release.wait(5)  # stall the consumer; the producer must not wait on it
            taken.append(box.take())

        thread = threading.Thread(target=consumer, daemon=True)
        thread.start()
        ready.wait()
        for n in range(10000):
            box.offer(dict(n=n))  # completes while the consumer is stalled
        release.set()
        thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(taken, [dict(n=9999)])

    def test_close_never_blocks_on_a_stalled_consumer(self):
        box = LatestMailbox()
        ready = threading.Barrier(2)
        release = threading.Event()

        def consumer():
            ready.wait()
            release.wait(5)
            box.take()

        thread = threading.Thread(target=consumer, daemon=True)
        thread.start()
        ready.wait()
        box.offer(dict(a=1))
        box.close(dict(done=True))  # must return immediately, memory-only
        release.set()
        thread.join(2)
        self.assertFalse(thread.is_alive())


if __name__ == '__main__':
    unittest.main()
