"""Host-only scratch journal and independent supervisor pin callbacks."""
from collections.abc import Callable
from copy import deepcopy
from pathlib import Path

from .guest_workspace import GuestWorkspace
from .workspace_recovery import recover, retain


# Bind execution inputs, not provider paths or per-attempt presentation metadata.
_FIELDS = ('attempt', 'revision', 'buildInput', 'graphNode', 'readOnly', 'network', 'evidenceOnly',
           'owned', 'protected', 'source', 'inputs', 'readableInputs', 'policy', 'generation',
           'node', 'pip', 'npm', 'workspaceTools')


class WorkspaceLink:
    def __init__(self, path: Path, required: list[dict], publish: Callable[[str, str], None],
                 previous: Callable[[str], tuple[str, str] | None] | None = None, *,
                 previous_path: Path | None = None):
        self.previous_path = previous_path
        self.path = path
        self.required = deepcopy(required)
        self.publish = publish
        self.previous = previous

    @staticmethod
    def assignment(spec):
        base = {key: spec[key] for key in _FIELDS if key in spec}
        base['workflow'] = {'graph': spec['workflow']['graph']}
        return base

    def open(self, spec, authorize, boot_check):
        base = self.assignment(spec)
        if self.previous is None:
            return GuestWorkspace(base, authorize, boot_check)
        pin = self.previous(base['attempt'])
        if pin is None:
            raise ValueError('no eligible interrupted predecessor')
        source, head = pin

        def predecessor(current):
            if self.previous(current) != (source, head):
                raise ValueError('stale recovery')
            return source

        return recover(self.previous_path or self.path, base, self.required, head, predecessor, authorize, boot_check)

    def interrupt(self, spec, workspace, failure):
        if failure.startswith(('VM provider HTTP 401', 'VM provider HTTP 403', 'VM provider invalid proposal')) \
                or 'invalid_api_key' in failure:
            return
        base = self.assignment(spec)
        try:
            head = retain(self.path, base, self.required, workspace)
        except ValueError as error:
            if str(error) == 'missing checkpoint edits':
                return
            raise
        self.publish(base['attempt'], head)
