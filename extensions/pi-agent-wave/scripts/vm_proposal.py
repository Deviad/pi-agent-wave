"""Validate one provider message against the broker's trusted capability set."""
import json
import os
import time
from pathlib import Path
from subprocess import run


def schema(spec, deadline, **request):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError('VM proposal deadline exceeded')
    result = run([spec.get('schemaNode', 'node'), str(Path(__file__).with_name('vm-tools.mjs'))],
                 input=json.dumps(request, allow_nan=False), text=True, capture_output=True,
                 timeout=remaining, check=True, env={'PATH': os.environ.get('PATH', '')})
    return json.loads(result.stdout)


def unique_object(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise json.JSONDecodeError('duplicate key', '{}', 0)
    return value


def decode(spec, deadline, policy, message, native):
    blocks = [b for b in message['content'] if b['type'] != 'thinking']
    if len(blocks) == 1 and blocks[0]['type'] == 'toolCall' and native:
        block = blocks[0]
        if not isinstance(block.get('rawArguments'), str) or block.get('argumentsParseError'):
            raise json.JSONDecodeError('missing tool arguments', '{}', 0)
        args = json.loads(block['rawArguments'], object_pairs_hook=unique_object)
        if args != block.get('arguments'):
            raise json.JSONDecodeError('tool arguments changed', '{}', 0)
        call = dict(name=block.get('name'), arguments=args)
    elif len(blocks) == 1 and blocks[0]['type'] == 'text' and message['stopReason'] == 'stop':
        call = json.loads(blocks[0]['text'].strip(), object_pairs_hook=unique_object)
    else:
        raise json.JSONDecodeError('expected one call', '{}', 0)
    normalized = schema(spec, deadline, policy=policy, call=call)
    if normalized is None:
        raise json.JSONDecodeError('tool schema mismatch', '{}', 0)
    return normalized
