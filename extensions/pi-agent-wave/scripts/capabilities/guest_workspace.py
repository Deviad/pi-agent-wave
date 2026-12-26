"""Attempt-local edit queue. Only the trusted VM runner may supply boot_check."""
from copy import deepcopy
from threading import Event, Lock

from .workspace_command import check_program
from .workspace_files import WorkspaceFiles


class GuestWorkspace:
    def __init__(self, spec, authorize, boot_check):
        workflow = spec.get('workflow')
        if (not isinstance(workflow, dict) or workflow.get('graph') != 'build'
                or spec.get('graphNode') != 'implement' or spec.get('readOnly') is not False
                or not isinstance(spec.get('attempt'), str) or not spec['attempt'].strip()
                or spec.get('network', False) is not False or spec.get('evidenceOnly', False) is not False
                or any(key in spec for key in ('adaptive', 'interactive', 'operation'))
                or 'adaptive' in workflow or 'implementation' in workflow):
            raise ValueError('ineligible workspace')
        self._spec = deepcopy(spec)
        self._authorize = authorize
        self._boot_check = boot_check
        self._queue = Lock()
        self._aborted = Event()
        self._sealed = False
        self._require('open')
        self._files = WorkspaceFiles(self._spec['source'], self._spec['owned'])

    def _active(self):
        if self._aborted.is_set() or self._sealed:
            raise ValueError('workspace closed')

    def _require(self, method):
        self._active()
        self._authorize(self._spec['attempt'], method)
        self._active()

    def require_assignment(self, spec):
        with self._queue:
            self._require('open')
            if self._spec != spec:
                raise ValueError('workspace assignment mismatch')

    def read(self, path, offset=0):
        with self._queue:
            self._require('read')
            page = self._files.read(path, offset)
            self._active()
            return page

    def edit(self, path, expected_digest, replacements):
        with self._queue:
            self._require('edit')
            if path in self._spec.get('protected', ()):
                raise ValueError('protected asset')
            digest = self._files.edit(path, expected_digest, replacements)
            self._active()
            return digest

    def run(self, argv, cwd, timeout_ms):
        with self._queue:
            self._require('run')
            program = check_program(argv, cwd, timeout_ms)
            request = dict(deepcopy(self._spec), kind='check', command=program, source=self._files.snapshot())
            self._active()
            result = self._boot_check(request)
            # The stopped check tree is disposable, never an edit source.
            observation = {key: result[key] for key in ('status', 'output', 'streams') if key in result}
            self._require('observe')
            return observation

    def seal(self):
        with self._queue:
            self._require('seal')
            delta = self._files.delta()
            self._active()
            self._sealed = True
            return delta

    def abort(self):
        # Do not wait behind a running VM. Its process group belongs to the broker.
        self._aborted.set()
