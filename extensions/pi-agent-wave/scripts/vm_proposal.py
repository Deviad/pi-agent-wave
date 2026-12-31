"""Validate one provider message against the broker's trusted capability set."""
import json
import os
import re
import time
from pathlib import Path
from subprocess import SubprocessError, TimeoutExpired, run

from vm_diagnostic import DETAIL_HINTS, HINTS, REVIEW_REPORT_FIELDS


class ProposalDeadline(TimeoutError):
    """The shared proposal budget elapsed, not an arbitrary I/O timeout."""


class Rejection(ValueError):
    def __init__(self, reason, blocks=None, *, detail=None, spec_code=None, unit_id=None, field=None):
        self.detail = detail if reason == 'schema-policy' and detail in DETAIL_HINTS else None
        self.field = field if self.detail == 'review-report' and field in REVIEW_REPORT_FIELDS else None
        self.spec_code = spec_code if isinstance(spec_code, str) and re.fullmatch(r'SPEC_[A-Z_]+', spec_code) else None
        self.unit_id = unit_id if isinstance(unit_id, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}', unit_id) else None
        self.shape = self.count = self.kinds = None
        self.name = None
        self.context = None
        if blocks is not None:
            self.count = len(blocks) if len(blocks) <= 255 else '256+'
            self.kinds = [b['type'] if b['type'] in ('text', 'toolCall') else 'other' for b in blocks[:3]]
            self.shape = '+'.join(self.kinds) or 'empty'
            if len(blocks) > 3:
                self.shape += '+more'
        self.reason = reason if reason in HINTS else 'validator-failure'
        super().__init__(self.reason)


class CatalogFailure(Rejection):
    """No provider invocation occurred for this turn."""


def schema(spec, deadline, **request):
    failure = Rejection if 'call' in request else CatalogFailure
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ProposalDeadline()
    try:
        payload = json.dumps(request, allow_nan=False)
    except (ValueError, RecursionError):
        raise failure('syntax' if 'call' in request else 'validator-failure') from None
    try:
        result = run([spec.get('schemaNode', 'node'), str(Path(__file__).with_name('vm-tools.mjs'))],
                     input=payload, text=True, capture_output=True, timeout=remaining, check=True,
                     env={'PATH': os.environ.get('PATH', '')})
        value = json.loads(result.stdout, object_pairs_hook=unique_object)
    except TimeoutExpired:
        raise
    except (OSError, SubprocessError, ValueError, TypeError, RecursionError):
        raise failure('validator-failure') from None
    if 'call' not in request:
        if not isinstance(value, list) or not value or not all(
                isinstance(tool, dict) and set(tool) == {'name', 'description', 'parameters'}
                and isinstance(tool['name'], str) and isinstance(tool['description'], str)
                and isinstance(tool['parameters'], dict) for tool in value):
            raise CatalogFailure('validator-failure')
    elif value is None:
        raise Rejection('schema-policy')
    elif isinstance(value, dict) and 'rejected' in value:
        tag = value['rejected']
        if not isinstance(tag, str):
            raise Rejection('validator-failure')
        if tag == 'schema-policy' and set(value) in ({'rejected', 'specCode'}, {'rejected', 'specCode', 'unitId'}) \
                and isinstance(value.get('specCode'), str) and re.fullmatch(r'SPEC_[A-Z_]+', value['specCode']):
            raise Rejection('schema-policy', spec_code=value['specCode'], unit_id=value.get('unitId'))
        if tag == 'review-report':
            if set(value) in ({'rejected'}, {'rejected', 'field'}) and (value.get('field') is None or (isinstance(value.get('field'), str) and value['field'] in REVIEW_REPORT_FIELDS)):
                raise Rejection('schema-policy', detail='review-report', field=value.get('field'))
            raise Rejection('validator-failure')
        if len(value) != 1 or (tag != 'schema-policy' and tag not in DETAIL_HINTS):
            raise Rejection('validator-failure')
        raise Rejection('schema-policy', detail=tag)
    elif not normalized(request['call'], value):
        raise Rejection('validator-failure')
    return value


def normalized(call, value):
    """Check the validator's output envelope, not the tool availability policy."""
    name = call['name']
    args = call['arguments']
    if name == 'read_files':
        reads = args.get('reads')
        if not isinstance(reads, list) or not reads or not all(
                isinstance(item, dict) and set(item) == {'read', 'offset'} for item in reads):
            return False
        if 'version' in args:
            return value == {'readFiles': args} and set(args) == {'version', 'id', 'reads'}
        return value == reads
    if not isinstance(value, dict):
        return False
    if name == 'read_input':
        return value == {'readInput': args} and set(args) == {'version', 'id', 'key', 'cursor', 'maxBytes'}
    if name == 'read_output':
        return value == {'readOutput': args} and set(args) == {'version', 'id', 'handle', 'stream', 'cursor'}
    if name == 'workspace_read':
        return value == {'workspaceRead': args} and set(args) == {'version', 'id', 'path', 'offset'}
    if name == 'workspace_edit':
        replacements = args.get('replacements')
        return (value == {'workspaceEdit': args}
                and set(args) == {'version', 'id', 'path', 'expectedDigest', 'replacements'}
                and isinstance(replacements, list) and bool(replacements)
                and all(isinstance(item, dict) and set(item) == {'old', 'new'} for item in replacements))
    if name == 'workspace_run':
        return value == {'workspaceRun': args} and set(args) == {'version', 'id', 'argv', 'cwd', 'timeoutMs'}
    if name == 'run_check' and 'version' in args:
        return value == {'runCheck': args} and set(args) == {'version', 'id', 'check'}
    if name == 'load_skill':
        return value == {'skill': args} and set(args) == {'name', 'key'}
    if not all(isinstance(field, str) for field in value.values()):
        return False
    if name in ('submit_plan', 'submit_review', 'submit_answer'):
        return set(value) == {'answer', 'program'} and value['program'] == '' and bool(value['answer'].strip())
    keys = {'run_check': {'check'}, 'call_service': {'service', 'message'}, 'submit_changes': {'answer', 'program'}}
    return set(value) == keys.get(name) and value == args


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
    if len(blocks) == 1:
        block = blocks[0]
    elif native and len(blocks) == 2:
        # Commentary is never a fallback proposal, even when it contains valid JSON.
        block, commentary = blocks if blocks[0]['type'] == 'toolCall' else reversed(blocks)
        if block['type'] != 'toolCall' or commentary['type'] != 'text' or not isinstance(commentary.get('text'), str):
            raise Rejection('blocks', blocks)
    else:
        raise Rejection('blocks', blocks)
    if block['type'] == 'toolCall' and native:
        if not isinstance(block.get('rawArguments'), str) or block.get('argumentsParseError'):
            error = Rejection('argument-integrity')
            error.name = block['name'] if isinstance(block.get('name'), str) else None
            raise error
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
    try:
        return schema(spec, deadline, policy=policy, call=call)
    except Rejection as error:
        error.name = call['name']
        raise
