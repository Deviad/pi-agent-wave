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
        self.issues = None
        self.omitted = 0
        self.draft = None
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


SPEC_ISSUE_KIND_BOUNDS = {
    'recipe_bytes': (8192, 'canonical_bytes'),
    'string_bytes': (1024, 'utf8_bytes'),
    'list_count': (32, 'count'),
}
SPEC_ISSUE_CODES = frozenset((
    'SPEC_CAPACITY', 'SPEC_FIELD_MISSING', 'SPEC_PHASE_MISMATCH', 'SPEC_CASE_MISSING', 'SPEC_REFERENCE_INVALID',
    'SPEC_AUTHORITY_CONFLICT', 'SPEC_SOURCE_AMBIGUOUS', 'SPEC_BINDING_STALE', 'SPEC_UNSUPPORTED_MODE',
    'SPEC_CORRECTION_EXHAUSTED', 'SPEC_CORRECTION_UNCERTAIN',
))
SPEC_ISSUE_SEGMENTS = frozenset((
    'recipe', 'units', 'design', 'recipes', 'slices', 'spans', 'budget', 'fields', 'artifacts', 'collaborators',
    'decisions', 'steps', 'cases', 'exclusions', 'obligations', 'done', 'proofRefs', 'kind', 'unitId', 'paths',
    'after', 'checks', 'goal', 'symbol', 'path', 'action', 'ref', 'relation', 'choice', 'basis', 'strength',
    'op', 'target', 'detail', 'id', 'input', 'expect', 'predicate', 'contextWindow', 'maxTokens', 'remainingMs',
    'calls', 'requestBytes', 'unresolved',
))
SPEC_UNIT_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$')
SPEC_PATH_RE = re.compile(r'^(recipe|units|design|recipes|slices|spans|budget)(\.[a-zA-Z][a-zA-Z0-9]{0,31}|\[[0-9]{1,2}\]){0,8}$')


def _safe_path(field):
    if not isinstance(field, str) or not (1 <= len(field) <= 240) or not SPEC_PATH_RE.fullmatch(field):
        return False
    for token in re.findall(r'\.([a-zA-Z][a-zA-Z0-9]{0,31})|\[([0-9]{1,2})\]', field):
        if token[0]:
            if token[0] not in SPEC_ISSUE_SEGMENTS:
                return False
        elif int(token[1]) > 31:
            return False
    return True


def _safe_int(value, minimum=0, maximum=9007199254740991):
    return type(value) is int and minimum <= value <= maximum


def validate_spec_issue(item):
    """Strict cross-language mirror of limits.ts validateSpecIssue. Never echoes input."""
    keys = ('version', 'code', 'kind', 'unitId', 'field', 'limit', 'actual', 'measure', 'correctable')
    if not isinstance(item, dict) or set(item) != set(keys):
        return None
    if item['version'] != 1 or type(item['version']) is not int or not isinstance(item['code'], str) or item['code'] not in SPEC_ISSUE_CODES:
        return None
    kind = item['kind']
    if kind not in ('recipe_bytes', 'string_bytes', 'list_count', 'execution_budget'):
        return None
    unit_id = item['unitId']
    if not isinstance(unit_id, str) or (unit_id != 'plan' and not SPEC_UNIT_RE.fullmatch(unit_id)):
        return None
    if not _safe_path(item['field']) or not _safe_int(item['limit']) or not _safe_int(item['actual']):
        return None
    if type(item['correctable']) is not bool or not isinstance(item['measure'], str):
        return None
    if kind == 'execution_budget':
        if item['code'] != 'SPEC_CAPACITY' or item['measure'] != 'budget_units' or item['correctable'] is not False or item['actual'] <= item['limit']:
            return None
    else:
        bound_limit, bound_measure = SPEC_ISSUE_KIND_BOUNDS[kind]
        expected_ok = item['code'] == 'SPEC_CAPACITY' and item['actual'] > bound_limit
        if (item['code'] != 'SPEC_CAPACITY' or item['limit'] != bound_limit or item['measure'] != bound_measure or
                item['actual'] <= bound_limit or (item['correctable'] and not expected_ok)):
            return None
    return {k: item[k] for k in keys}


def parse_spec_issues(raw_issues, raw_omitted):
    if not isinstance(raw_issues, list) or not raw_issues or len(raw_issues) > 8 or not _safe_int(raw_omitted, 0, 1000000):
        return None
    cleaned = []
    for item in raw_issues:
        valid = validate_spec_issue(item)
        if valid is None:
            return None
        cleaned.append(valid)
    return cleaned, raw_omitted


def parse_spec_draft(draft):
    if not isinstance(draft, dict) or draft.get('version') != 1 or type(draft.get('version')) is not int:
        return None
    if draft.get('mode') not in ('adaptive', 'ordinary', 'v1'):
        return None
    unaffected = draft.get('unaffectedCanonical')
    affected = draft.get('affectedUnitIds')
    if not isinstance(unaffected, dict) or not all(isinstance(k, str) and len(k) <= 256 and isinstance(v, str) for k, v in unaffected.items()):
        return None
    if (not isinstance(affected, list) or not affected or len(affected) > 128
            or not all(isinstance(x, str) and 1 <= len(x) <= 128 for x in affected) or len(set(affected)) != len(affected)):
        return None
    if len(json.dumps(draft, ensure_ascii=True).encode('utf-8')) > 4 * 1024 * 1024:
        return None
    return draft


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
        if tag == 'schema-policy' and isinstance(value.get('specCode'), str) and re.fullmatch(r'SPEC_[A-Z_]+', value.get('specCode', '')) and 'issues' in value:
            expected_keys = {'rejected', 'specCode', 'issues', 'omitted'} | ({'unitId'} if 'unitId' in value else set()) | ({'draft'} if 'draft' in value else set())
            spec_code = value['specCode']
            if (set(value) != expected_keys or ('draft' in value and spec_code != 'SPEC_CAPACITY') or
                    ('unitId' in value and (not isinstance(value['unitId'], str) or not SPEC_UNIT_RE.fullmatch(value['unitId'])))):
                raise Rejection('schema-policy', spec_code=spec_code, unit_id=value.get('unitId'))
            parsed = parse_spec_issues(value.get('issues'), value.get('omitted'))
            draft = parse_spec_draft(value.get('draft')) if 'draft' in value else None
            if parsed is None or ('draft' in value and draft is None):
                raise Rejection('schema-policy', spec_code=spec_code, unit_id=value.get('unitId'))
            issues, omitted = parsed
            error = Rejection('schema-policy', spec_code=spec_code, unit_id=value.get('unitId'))
            error.issues = issues
            error.omitted = omitted
            error.draft = draft
            raise error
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
