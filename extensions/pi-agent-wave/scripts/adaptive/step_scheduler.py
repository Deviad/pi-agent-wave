"""Pure queue transitions. Call only with validated plans and trusted ledger events."""


class StepScheduler:
    def __init__(self, steps):
        if not steps:
            raise ValueError('adaptive_empty_plan')
        self._queue = [(step, 0) for step in steps]
        self._covered = set()
        self._groups = {}
        self._criteria = set()

    def next_ready(self):
        if not self._queue or not set(self._queue[0][0]['after']) <= self._covered:
            raise ValueError('adaptive_not_ready')
        return self._queue[0][0]

    def complete(self, name):
        step = self.next_ready()
        if name != step['id'] or self._criteria.intersection(step['criteria']):
            raise ValueError('adaptive_completion_conflict')
        self._criteria.update(step['criteria'])
        self._covered.add(name)
        self._queue.pop(0)
        for parent, required in self._groups.items():
            if required <= self._criteria:
                self._covered.add(parent)

    def pending(self):
        return [step for step, _ in self._queue]

    def after_split(self):
        return [*self.next_ready()['fallback'], *self.pending()[1:]]

    def split_remaining(self, name, reason, remaining):
        step = self.next_ready()
        children = step['fallback']
        depth = self._queue[0][1] + 1
        if (reason not in ('step_time', 'step_tokens', 'length') or step['id'] != name
                or len(children) < 2 or depth > remaining['depth'] or name in self._groups):
            raise ValueError('adaptive_split_ineligible')
        required = set(step['criteria'])
        partition = [key for child in children for key in child['criteria']]
        if (required & self._criteria or len(partition) != len(required) or set(partition) != required
                or not all(0 < len(child['criteria']) < len(required) for child in children)):
            raise ValueError('adaptive_invalid_partition')
        pending = [(child, depth) for child in children] + self._queue[1:]
        if (len(pending) > min(remaining['activations'], remaining['calls'])
                or sum(len(item['checks']) for item, _ in pending) > remaining['checks']
                or not remaining['context'] or not remaining['time']):
            raise ValueError('adaptive_insufficient_capacity')
        self._groups[name] = required
        self._queue = pending

    def is_complete(self):
        return not self._queue and self._groups.keys() <= self._covered
