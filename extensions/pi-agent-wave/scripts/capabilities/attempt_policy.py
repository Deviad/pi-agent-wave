"""Pure authorization for the local inspection v2 attempt profile."""
import re

from .frozen_input_reader import FrozenInputReader


_FIELDS = {'version', 'run', 'operation', 'attempt', 'graph', 'node', 'owned', 'methods',
           'epoch', 'expires', 'requestDigest'}
_METHODS = ('readFiles', 'readInput', 'readOutput', 'runCheck')


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _eligible(spec):
    workflow = spec.get('workflow')
    readable = spec.get('readableInputs')
    if (not isinstance(workflow, dict) or workflow.get('graph') not in ('build', 'research')
            or 'adaptive' in workflow or 'implementation' in workflow or 'adaptive' in spec
            or spec.get('evidenceOnly', False) is not False or spec.get('network', False) is not False
            or 'interactive' in spec or 'operation' in spec or not isinstance(readable, dict) or not readable):
        return False
    inventory = FrozenInputReader(spec).inventory()
    return len(inventory) == len(readable) and all(
        readable[item['key']] == {'bytes': item['bytes'], 'sha256': item['sha256']} for item in inventory)


def attempt_methods(spec):
    if 'workspaceTools' not in spec:
        return _METHODS
    if (spec['workspaceTools'] is not True or not _eligible(spec) or spec['workflow']['graph'] != 'build'
            or spec.get('graphNode') != 'implement' or spec.get('readOnly') is not False
            or not isinstance(spec.get('owned'), list) or not spec['owned'] or not all(map(_text, spec['owned']))
            or not _text(spec.get('revision')) or spec['revision'] == 'vm-create-only'
            or not isinstance(spec.get('buildInput'), dict) or spec['buildInput'].get('revision') != spec['revision']):
        raise ValueError('ineligible workspace grant')
    return _METHODS + ('workspaceRead', 'workspaceEdit', 'workspaceRun')


class AttemptPolicy:
    def __init__(self, manifest, spec, request_digest):
        if (not isinstance(manifest, dict) or manifest.keys() != _FIELDS or not isinstance(spec, dict)
                or type(manifest['version']) is not int or manifest['version'] != 2
                or manifest['methods'] != list(attempt_methods(spec)) or type(manifest['expires']) is not int
                or not _text(manifest['epoch']) or not re.fullmatch('[0-9a-f]{32}', manifest['epoch'])
                or not _text(request_digest) or not re.fullmatch('[0-9a-f]{64}', request_digest)
                or manifest['requestDigest'] != request_digest):
            raise ValueError('invalid attempt manifest')
        if (not all(_text(manifest[key]) for key in ('run', 'operation', 'attempt', 'graph', 'node'))
                or not isinstance(manifest['owned'], list) or not all(map(_text, manifest['owned']))
                or manifest['attempt'] != spec.get('attempt') or manifest['owned'] != spec.get('owned')
                or manifest['node'] != spec.get('graphNode') or not _eligible(spec)
                or manifest['graph'] != spec['workflow']['graph']):
            raise ValueError('invalid attempt assignment')
        # ACPX keys carry both coordinates; opaque keys rely on the pinned manifest.
        coordinates = manifest['attempt'].split(':', 2)
        if len(coordinates) == 3 and coordinates[:2] != [manifest['run'], manifest['operation']]:
            raise ValueError('attempt coordinate mismatch')
        self._methods = tuple(manifest['methods'])
        self._epoch = manifest['epoch']
        self._expires = manifest['expires']

    def require(self, method, resource, now) -> None:
        if (method is not None and method not in self._methods) or resource != self._epoch:
            raise ValueError('unauthorized attempt method or epoch')
        if type(now) not in (int, float) or not self._expires - 3300 <= now < self._expires:
            raise ValueError('invalid attempt deadline')
