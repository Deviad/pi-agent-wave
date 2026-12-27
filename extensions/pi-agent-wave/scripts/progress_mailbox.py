"""Latest-value handoff from a worker to its publisher. Memory only, never disk.

One producer offers immutable snapshots; one consumer drains them. At most one
snapshot is pending: a newer offer replaces (coalesces) the older one, so a slow
consumer always sees the latest complete state rather than a backlog. The producer
never waits on the consumer, serialization or I/O; only ``take`` waits, and only on
the in-memory condition. ``close`` records the terminal value and a closed flag (not
a sentinel competing for capacity); the consumer drains the last value, then ``END``.
"""
import threading

# Returned by take() once the mailbox is closed and its final value has been drained.
END = object()


class LatestMailbox:
    """A single pending immutable snapshot with consumer-only waiting."""

    def __init__(self):
        self._cond = threading.Condition()
        self._pending = None
        self._closed = False

    def offer(self, snapshot):
        """Replace the pending snapshot. A no-op once closed; never blocks on I/O."""
        with self._cond:
            if not self._closed:
                self._pending = snapshot
                self._cond.notify()

    def close(self, final=None):
        """Store the terminal value (when given) and close. Never blocks on disk."""
        with self._cond:
            if final is not None:
                self._pending = final
            self._closed = True
            self._cond.notify()

    def take(self, timeout=None):
        """Wait for a pending snapshot or closure; return it, or END after drain.

        With ``timeout`` the wait is bounded: returns the pending snapshot if one is
        (or becomes) available, END if closed and drained, else None on timeout. The
        caller is the only party that ever waits.
        """
        with self._cond:
            self._cond.wait_for(lambda: self._pending is not None or self._closed, timeout)
            if self._pending is not None:
                snapshot, self._pending = self._pending, None
                return snapshot
            if self._closed:
                return END
            return None
