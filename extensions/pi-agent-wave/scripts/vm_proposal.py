"""Validate one provider message against the broker's trusted capability set."""
import json
import os
import time
from pathlib import Path
from subprocess import SubprocessError, TimeoutExpired, run

from vm_diagnostic import HINTS


class ProposalDeadline(TimeoutError):
    """The shared proposal budget elapsed, not an arbitrary I/O timeout."""


class Rejection(ValueError):
    def __init__(self, reason, blocks=None):
        self.shape = None
        if blocks is not None:
            kinds = [b['type'] if b['type'] in ('text', 'toolCall') else 'other' for b in blocks[:3]]
            self.shape = '+'.join(kinds) or 'empty'
            if len(blocks) > 3:
                self.shape += '+more'
        self.reason = reason if reason in HINTS else 'validator-failure'
        super().__init__(self.reason)


def schema(spec, deadline, **request):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ProposalDeadline()
    try:
        payload = json.dumps(request, allow_nan=False)
    except (ValueError, RecursionError):
        raise Rejection('syntax') from None
    try:
        result = run([spec.get('schemaNode', 'node'), str(Path(__file__).with_name('vm-tools.mjs'))],
                     input=payload, text=True, capture_output=True, timeout=remaining, check=True,
                     env={'PATH': os.environ.get('PATH', '')})
        value = json.loads(result.stdout)
    except TimeoutExpired:
        raise
    except (OSError, SubprocessError, ValueError, RecursionError):
        raise Rejection('validator-failure') from None
    if 'call' not in request:
        if not isinstance(value, list) or not value:
            raise Rejection('validator-failure')
    elif value is None:
        raise Rejection('schema-policy')
    elif not isinstance(value, (dict, list)):
        raise Rejection('validator-failure')
    return value


def unique_object(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise Rejection('duplicate-key')
    return value


def parse(text):
    try:
        return json.loads(text, object_pairs_hook=unique_object)
    except Rejection:
        raise
    except (ValueError, RecursionError):
        raise Rejection('syntax') from None


def decode(spec, deadline, policy, message, native):
    blocks = [b for b in message['content'] if b['type'] != 'thinking']
    if len(blocks) != 1:
        raise Rejection('blocks', blocks)
    block = blocks[0]
    if block['type'] == 'toolCall' and native:
        if not isinstance(block.get('rawArguments'), str) or block.get('argumentsParseError'):
            raise Rejection('argument-integrity')
        args = parse(block['rawArguments'])
        if args != block.get('arguments'):
            raise Rejection('argument-integrity')
        call = dict(name=block.get('name'), arguments=args)
    elif block['type'] == 'text' and isinstance(block.get('text'), str):
        if message['stopReason'] != 'stop':
            raise Rejection('stop')
        call = parse(block['text'].strip())
    else:
        raise Rejection('blocks', blocks)
    if (not isinstance(call, dict) or set(call) != {'name', 'arguments'}
            or not isinstance(call['name'], str) or not isinstance(call['arguments'], dict)):
        raise Rejection('envelope')
    return schema(spec, deadline, policy=policy, call=call)
