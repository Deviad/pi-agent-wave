"""Private intermediate evidence. Only the trusted offline runner supplies stopped trees."""
import base64
from collections.abc import Callable
from copy import deepcopy
from hashlib import sha256
import json

from adaptive.checkpoint_store import digest
from stopped_tree import MAX_DISPATCH_SPEC, derive_delta, parents, source_bytes

from .workspace_command import check_program
from .workspace_files import WorkspaceFiles


def _program(check: dict) -> str:
    if not isinstance(check, dict) or set(check) != {'argv', 'cwd', 'timeoutMs'}:
        raise ValueError('invalid checkpoint check')
    return check_program(check['argv'], check['cwd'], check['timeoutMs'])


class CheckpointVerifier:
    def __init__(self, base: dict, required: list[dict], boot_check: Callable[[dict], dict]):
        workflow = base.get('workflow')
        if (not isinstance(workflow, dict) or workflow.get('graph') != 'build'
                or base.get('graphNode') != 'implement' or base.get('readOnly') is not False
                or base.get('network', False) is not False or base.get('evidenceOnly', False) is not False
                or any(key in base for key in ('adaptive', 'interactive', 'operation'))
                or 'adaptive' in workflow or 'implementation' in workflow
                or any(not isinstance(base.get(key), str) or not base[key].strip() for key in ('attempt', 'revision'))
                or not isinstance(base.get('inputs'), dict) or not isinstance(base.get('source'), dict)):
            raise ValueError('ineligible checkpoint base')
        if not isinstance(required, list) or not required:
            raise ValueError('missing checkpoint checks')
        self._programs = [_program(check) for check in required]
        self._base = deepcopy(base)
        self._identity = dict(version=1, baseSha256=digest(self._base), requiredSha256=digest(required))
        self._boot_check = boot_check

    def _validate_tree(self, tree: dict, delta: dict) -> None:
        derived = derive_delta(self._base['source'], self._base['owned'], tree, lambda *_: False,
                               protected=self._base.get('protected', []))
        if derived['owned'] != delta or derived['excluded']:
            raise ValueError('checkpoint delta mismatch')

    def _reconstruct(self, delta: dict) -> tuple[dict, dict]:
        source = self._base['source']
        if not isinstance(delta, dict) or not delta:
            raise ValueError('missing checkpoint edits')
        for path, text in delta.items():
            if not isinstance(text, str) or '\0' in text or source.get(path, '').startswith('\0'):
                raise ValueError('binary checkpoint edit')
        merged = WorkspaceFiles(source | delta, self._base['owned']).snapshot()
        tree: dict[str, str | None] = {
            path: base64.b64encode(source_bytes(value)).decode() for path, value in merged.items()
        }
        tree.update(dict.fromkeys(parents(set(merged))))
        self._validate_tree(tree, delta)
        return merged, tree

    def seal(self, delta: dict) -> dict:
        self._reconstruct(delta)
        return dict(self._identity, deltaSha256=digest(delta))

    def verify(self, manifest: dict, delta: dict, pin: str) -> dict:
        delta = deepcopy(delta)
        expected = dict(self._identity, deltaSha256=digest(delta))
        if not isinstance(manifest, dict) or digest(manifest) != pin or digest(expected) != pin:
            raise ValueError('checkpoint pin or identity mismatch')
        merged, tree = self._reconstruct(delta)
        checks = []
        for program in self._programs:
            request = dict(deepcopy(self._base), source=merged.copy(), kind='check', command=program)
            if len(json.dumps(request)) > MAX_DISPATCH_SPEC:
                raise ValueError('checkpoint request too large')
            result = self._boot_check(request)
            if (not isinstance(result, dict) or type(result.get('status')) is not int
                    or result['status'] != 0 or result.get('tree') != tree):
                raise ValueError('checkpoint check failed or changed workspace')
            self._validate_tree(result['tree'], delta)
            checks.append(dict(status=result['status'], programSha256=sha256(program.encode()).hexdigest()))
        return dict(manifestSha256=pin, checks=checks)
