"""Bounded attempt-local work facts for the optional vm-work.json detail.

Stores counters, balances, one active call, one latest work signal and one
repeat streak — never source text, paths, arguments or output. Comparison keys
are opaque digests supplied by the caller and live only in a 32-observation
ephemeral window; after eviction no global uniqueness is claimed. The frozen
detail matches the landed reader contract (lib/vm-work.ts): fixed enums, exact
key sets, and ok + blocked + failed + replayed <= started with at most one call
in flight across all tools. ``adaptive`` records bounded events; freeze projects the
latest one only when it is a complete, valid bridge observation, so enabled and
disabled stay distinguishable and partial evidence never fabricates detail.
"""
from collections import deque
from adaptive.budget_controller import STEP_MS
import re

TOOLS = ('readInput', 'readFiles', 'readOutput', 'workspaceRead', 'workspaceEdit', 'workspaceRun', 'runCheck')
_CHECKS = frozenset(('workspaceRun', 'runCheck'))
_OUTCOMES = frozenset(('ok', 'blocked', 'failed', 'replayed'))
_REMAINING = ('readBytes', 'repositoryBytes', 'checks', 'milliseconds', 'providerCalls', 'outputTokens')
_MILESTONES = frozenset(('proposal_submitted', 'checkpoint_verified'))
_MAX_SAFE = 2**53 - 1
_WINDOW = 32
_STEP_SLUG = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')
_ADAPTIVE_EVENTS = frozenset(('warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted',
                              'step_started', 'instruction_delivered', 'step_verified', 'step_split', 'recovery_blocked'))
_ADAPTIVE_PROMPTS = ('warning', 'checkpoint_requested', 'handoff_requested')
_CROSSINGS = ('warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted')
_ADAPTIVE_STOPS = ('parent_time', 'parent_tokens', 'step_time', 'step_tokens')
_ADAPTIVE_TEXT_KEYS = ('step', 'event', 'queued', 'delivered', 'stop')
_ADAPTIVE_LIST_KEYS = ('thresholds', 'crossed')


class ProgressAccumulator:
    """One attempt's bounded work facts. A completion without a matching begin
    still counts as started, so per-tool outcomes never exceed started."""

    def __init__(self, attempt, inspection='unknown'):
        self.attempt = attempt
        self.inspection = inspection
        self._tools = {}
        self._remaining = dict.fromkeys(_REMAINING)
        self._active = None
        self._last_work = None
        self._reset_repeat()
        self._window = deque(maxlen=_WINDOW)
        self._exits = {name: dict(zero=0, nonzero=0, unknown=0) for name in _CHECKS}
        self._offered = []
        self._invalid = False
        self.completed_calls = self._at_work = 0
        self._adaptive_enabled = False
        self._adaptive_events = deque(maxlen=_WINDOW)

    @property
    def adaptive_enabled(self):
        return self._adaptive_enabled

    @property
    def exits(self):
        """Check exit classes, separate from the transport outcome counters."""
        return {name: dict(counts) for name, counts in self._exits.items()}

    def offer(self, methods):
        """Register offered tools with zero counters; an absent tool is not instrumented."""
        self._offered = [name for name in TOOLS if name in methods]
        for method in self._offered:
            self._register(method)

    def _register(self, method):
        if method not in self._tools:
            self._tools[method] = dict(started=0, ok=0, blocked=0, failed=0, replayed=0)

    def balances(self, values):
        if isinstance(values, dict):
            for key in _REMAINING:
                if key in values:
                    value = values[key]
                    self._remaining[key] = value if type(value) is int and 0 <= value <= _MAX_SAFE else None

    def begin(self, method, now, *, deadline_at=None):
        if method not in TOOLS:
            return
        if self._active is not None:
            self._invalid = True
            return
        self._register(method)
        self._tools[method]['started'] += 1
        self._active = dict(kind=method, startedAt=now, deadlineAt=deadline_at)

    def complete(self, kind, outcome, novelty, balances, now):
        if kind not in TOOLS or outcome not in _OUTCOMES:
            return
        self._register(kind)
        if self._active is not None:
            if self._active['kind'] != kind:
                self._invalid = True
                return
            self._active = None
        else:
            self._tools[kind]['started'] += 1
        self._tools[kind][outcome] += 1
        self.balances(balances)
        if kind in _CHECKS:
            if outcome == 'ok':
                cls = novelty.get('class') if isinstance(novelty, dict) else None
                self._exits[kind][cls if cls in ('zero', 'nonzero', 'unknown') else 'unknown'] += 1
            elif outcome == 'failed' and (not novelty or novelty.get('launched', True)):
                self._exits[kind]['unknown'] += 1
        self._classify(kind, outcome, novelty, now)

    def milestone(self, kind, now):
        """A verified non-tool advancement (submission, verified checkpoint)."""
        if kind not in _MILESTONES:
            return
        self._advance(kind, now)

    def _advance(self, kind, now):
        self._last_work = dict(at=now, kind=kind)
        self._at_work = self.completed_calls
        self._reset_repeat()

    def _reset_repeat(self):
        self._repeat = dict(kind='none', consecutive=0, since=None, lastCompletedAt=None)
        self._identity = None

    def adaptive(self, event, effective, now):
        """Bounded adaptive facts; unknown keys and free-form values never survive the freeze."""
        self._adaptive_enabled = True
        budgets = {key: value for key, value in effective.items() if type(value) is int} if isinstance(effective, dict) else {}
        if isinstance(effective, dict):
            for key in _ADAPTIVE_TEXT_KEYS:
                value = effective.get(key)
                if value is None or type(value) is str:
                    budgets[key] = value
            for key in _ADAPTIVE_LIST_KEYS:
                value = effective.get(key)
                if type(value) is list:
                    budgets[key] = list(value)
        self._adaptive_events.append(dict(event=event, effective=budgets, at=now))
        bridge = self._project_adaptive()
        if bridge:
            self.balances(dict(providerCalls=bridge['callsLeft'], outputTokens=bridge['tokens']))
            if event == 'step_verified' and bridge['verified'] and bridge['verifiedAt'] is not None:
                self.milestone('checkpoint_verified', bridge['verifiedAt'])

    def refresh_adaptive(self, balances):
        if self._adaptive_events:
            self._adaptive_events[-1]['effective'].update(balances)
            self.balances(dict(providerCalls=balances['callsLeft'], outputTokens=balances['tokens']))

    def freeze(self, sequence):
        """One immutable detail snapshot bound to the attempt digest and base sequence."""
        if self._active and self._active['deadlineAt'] is not None:
            deadline = self._active['deadlineAt']
            if type(deadline) is not int or not self._active['startedAt'] <= deadline <= _MAX_SAFE:
                return None
        if (self._invalid or self.completed_calls > _MAX_SAFE or sequence > _MAX_SAFE
                or sum(tool['started'] for tool in self._tools.values()) > _MAX_SAFE):
            return None
        return dict(version=2, attempt=self.attempt, sequence=sequence, inspection=self.inspection,
                    completedCalls=self.completed_calls, completedCallsAtLastWork=self._at_work,
                    offered=list(self._offered), exits=self.exits,
                    lastWork=dict(self._last_work) if self._last_work is not None else None,
                    active=dict(self._active) if self._active is not None else None,
                    tools={name: dict(counters) for name, counters in self._tools.items()},
                    remaining=dict(self._remaining), repeat=dict(self._repeat), adaptive=self._project_adaptive())

    def _project_adaptive(self):
        """The latest bounded bridge observation, or None when disabled, partial or invalid.

        Mirrors the reader bounds in lib/vm-work.ts so a malformed observation drops only
        the adaptive detail, never the surrounding work facts. Fixed enums and bounded
        ordinals only: no free-form step text, paths, arguments or prompts.
        """
        if not self._adaptive_events:
            return None
        record = self._adaptive_events[-1]
        facts = record['effective']
        event = record['event']
        step, ordinal = facts.get('step'), facts.get('ordinal')
        verified, verified_at = facts.get('verified'), facts.get('verifiedAt')
        queued, delivered = facts.get('queued'), facts.get('delivered')
        calls_left, time_left = facts.get('callsLeft'), facts.get('timeLeft')
        thresholds, crossed = facts.get('thresholds'), facts.get('crossed')
        stop, tokens = facts.get('stop'), facts.get('tokens')
        if type(step) is not str or not _STEP_SLUG.match(step):
            return None
        if type(ordinal) is not int or not 1 <= ordinal <= 4096:
            return None
        if type(event) is not str or event not in _ADAPTIVE_EVENTS:
            return None
        if facts.get('event') != event:
            return None
        if type(verified) is not int or not 0 <= verified <= 3:
            return None
        if not (verified_at is None or type(verified_at) is int and 1 <= verified_at <= _MAX_SAFE):
            return None
        if type(calls_left) is not int or not 0 <= calls_left <= 12:
            return None
        if type(time_left) is not int or not 0 <= time_left <= STEP_MS:
            return None
        if not (tokens is None or type(tokens) is int and 0 <= tokens <= _MAX_SAFE):
            return None
        if type(thresholds) is not list or len(thresholds) != 4 or thresholds[-1] != 100:
            return None
        previous = 0
        for percent in thresholds:
            if type(percent) is not int or not previous < percent <= 100:
                return None
            previous = percent
        if type(crossed) is not list or crossed != list(_CROSSINGS[:len(crossed)]):
            return None
        # Queued guidance is a crossed prompt below exhaustion; delivery needs a real
        # acknowledgement and a stop needs the full crossing sequence.
        if not (queued is None or queued in _ADAPTIVE_PROMPTS and 1 <= len(crossed) <= 3 and queued in crossed):
            return None
        if not (delivered is None or delivered in _ADAPTIVE_PROMPTS and delivered in crossed):
            return None
        if not (stop is None or stop in _ADAPTIVE_STOPS and len(crossed) == 4):
            return None
        return dict(step=step, ordinal=ordinal, event=event, verified=verified, verifiedAt=verified_at,
                    queued=queued, delivered=delivered, callsLeft=calls_left, timeLeft=time_left,
                    thresholds=list(thresholds), crossed=list(crossed), stop=stop, tokens=tokens)

    def _classify(self, kind, outcome, novelty, now):
        facts = novelty if isinstance(novelty, dict) else {}
        signal, key = facts.get('signal'), facts.get('key')
        identity = (kind, key, facts.get('revision'), facts.get('reason'))
        repeat = None
        if outcome in ('blocked', 'failed') and key:
            repeat = 'same_refusal' if outcome == 'blocked' else 'same_failure'
        elif outcome in ('ok', 'replayed') and signal in ('range', 'ranges'):
            items = facts.get('items') if signal == 'ranges' else [(key, facts.get('detail'))]
            entries = tuple((kind, resource, interval) for resource, interval in items or [] if resource and interval)
            if entries:
                if not facts.get('empty') and outcome == 'ok':
                    fresh = any(entry not in self._window for entry in entries)
                    self._window.extend(entries)
                    if fresh:
                        return self._advance('new_input_range', now)
                identity = entries
                repeat = 'same_read'
        elif outcome == 'ok' and signal == 'edit' and key:
            if facts.get('digest') != facts.get('expected'):
                return self._advance('content_changed', now)
            identity += (facts.get('digest'),)
            repeat = 'unknown'
        elif outcome == 'ok' and signal == 'check' and key:
            cls = facts.get('class')
            if cls in ('zero', 'nonzero'):
                identity += (cls,)
                fresh = identity not in self._window
                self._window.append(identity)
                if fresh:
                    return self._advance('check_observed', now)
                repeat = 'same_failure' if cls == 'nonzero' else 'unknown'
        if repeat is None:
            self._reset_repeat()
        elif (self._identity == identity and self._repeat['kind'] == repeat
              and now >= self._repeat['lastCompletedAt']):
            self._repeat['consecutive'] += 1
            self._repeat['lastCompletedAt'] = now
        else:
            self._identity = identity
            self._repeat = dict(kind=repeat, consecutive=1, since=now, lastCompletedAt=now)
