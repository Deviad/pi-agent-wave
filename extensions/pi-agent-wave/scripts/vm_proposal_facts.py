"""Private proposal observations. Never consulted by the validator or retry policy."""
import json
import re

from vm_diagnostic import DETAIL_HINTS, HINTS
import vm_evidence


def number(value):
    return type(value) is int and 0 <= value <= 2147483647


def event_ok(event, previous, calls):
    if not isinstance(event, dict) or not {'call', 'reason'} <= event.keys():
        return False
    call, reason = event['call'], event['reason']
    if reason not in HINTS:
        return False
    if call is None:
        return reason == 'validator-failure' and len(event) == 2
    if not number(call) or not previous < call <= calls:
        return False
    if reason == 'blocks':
        if set(event) != {'call', 'reason', 'kinds', 'count'}:
            return False
        kinds, count = event['kinds'], event['count']
        return (isinstance(kinds, list) and all(k in ('text', 'toolCall', 'other') for k in kinds)
                and (count == '256+' or number(count) and count <= 255)
                and len(kinds) == (3 if count == '256+' else min(3, count)))
    return len(event) == 2 or (len(event) == 3 and reason == 'schema-policy' and event.get('detail') in DETAIL_HINTS)


def transitions(facts):
    calls, validated, rejected = (facts[k] for k in ('calls', 'validatedReplies', 'rejectedReplies'))
    if not all(map(number, (calls, validated, rejected))) or not rejected <= validated <= calls:
        return False
    events = facts['events']
    if not isinstance(events, list) or len(events) > 2:
        return False
    previous = replies = snapshots = 0
    for event in events:
        if previous is None or not event_ok(event, previous, calls):
            return False
        previous = event['call']
        if previous is not None:
            if event['reason'].startswith('snapshot.'):
                snapshots += 1
            else:
                replies += 1
    if rejected != replies or snapshots + replies > validated or calls - validated > 1:
        return False
    if events and (previous is None or len(events) == 2) and validated != calls:
        return False
    if previous and (previous > validated or len(events) == 2 and previous != calls):
        return False
    correction = facts['correction']
    if correction is None:
        return len(events) <= 1 and (not events or previous in (None, calls))
    if not events or not isinstance(correction, dict) or set(correction) != {'afterCall', 'hint', 'nextCall', 'result'}:
        return False
    after, hint, nxt, result = (correction[k] for k in ('afterCall', 'hint', 'nextCall', 'result'))
    if not number(after) or after != events[0]['call'] or hint != events[0]['reason'] or not HINTS[hint]:
        return False
    last = events[1] if len(events) == 2 else None
    if nxt is None:
        return result == 'scheduled' and calls == after and previous in (None, after)
    if not number(nxt) or nxt != after + 1 or nxt > calls:
        return False
    if result in ('sent', 'interrupted'):
        return not last and calls == nxt
    if result == 'rejected':
        return calls == nxt and previous == nxt and not last['reason'].startswith('snapshot.')
    return (result == 'accepted' and validated >= nxt and
            (previous != nxt or last['reason'].startswith('snapshot.')))


def valid(facts, binding):
    try:
        return (isinstance(facts, dict) and set(facts) == {'version', 'binding', 'calls', 'validatedReplies',
                                                          'rejectedReplies', 'events', 'correction'}
                and number(facts['version']) and facts['version'] == 1 and facts['binding'] == binding
                and bool(re.fullmatch('[a-f0-9]{64}', binding)) and transitions(facts)
                and len(json.dumps(facts).encode()) <= 4096)
    except (ValueError, TypeError, RecursionError, KeyError):
        return False


class ProposalFacts:
    def __init__(self, path, attempt):
        self.path, self.attempt = path, attempt
        binding = vm_evidence._binding(attempt) if isinstance(attempt, str) and attempt else ''
        self.data = dict(version=1, binding=binding, calls=0,
                         validatedReplies=0, rejectedReplies=0, events=[], correction=None)

    def publish(self, final=False):
        if not self.path or not valid(self.data, self.data['binding']):
            return
        try:
            target = self.path.with_suffix('.debug')
            state = vm_evidence.load(self.path, self.attempt)
            if state is None:
                if target.exists() or target.is_symlink():
                    return
                state = dict(binding=self.data['binding'], checks=[])
            state.update(proposalDiagnostic=self.data, proposalFinal=final)
            vm_evidence._publish(target, state)
        except Exception:
            # Even a broken diagnostic writer must not replace the original outcome.
            return

    def start(self):
        self.data['calls'] += 1
        correction = self.data['correction']
        if correction and correction['result'] == 'scheduled':
            correction.update(nextCall=self.data['calls'], result='sent')
        self.publish()

    def validating(self):
        self.data['validatedReplies'] += 1
        self.publish()

    def finish(self, result):
        correction = self.data['correction']
        if correction and correction['result'] == 'sent':
            correction['result'] = result
        if self.data['calls']:
            self.publish()

    def observe(self, reason, error=None, *, catalog=False):
        event = dict(call=None if catalog else self.data['calls'], reason=reason)
        if error and not catalog:
            self.data['rejectedReplies'] += 1
            if reason == 'blocks':
                event.update(kinds=error.kinds, count=error.count)
            if reason == 'schema-policy' and error.detail in DETAIL_HINTS:
                event['detail'] = error.detail
        self.data['events'] = (self.data['events'] + [event])[-2:]
        if error and not catalog:
            self.finish('rejected')
        else:
            self.publish()

    def schedule(self, reason):
        self.data['correction'] = dict(afterCall=self.data['calls'], hint=reason, nextCall=None, result='scheduled')
        self.publish()
