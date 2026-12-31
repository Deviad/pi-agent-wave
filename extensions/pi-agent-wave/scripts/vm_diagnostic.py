"""Only these broker errors can cross the provider and settlement boundaries."""
import binascii
import json
import re

from call_policy import CODE_BY_STOP_MESSAGE, STOP_MESSAGES


# Exact internal literals only. Never return the input, even for an unknown validator.
_SETTLEMENT_CODES = {
    'unsupported VM operation': 'request.operation',
    'invalid VM argv or missing runtime': 'request.argv',
    'operation requires an inline program or frozen input name': 'request.program',
    'VM operational argv mismatch': 'request.operation-binding',
    'invalid VM checks': 'request.checks',
    'invalid VM observation': 'request.observation',
    'VM attempt binding mismatch': 'request.binding',
    'request binding changed': 'journal.binding',
    'no stopped inventory': 'journal.no-stopped-inventory',
    'ambiguous worker launch': 'journal.ambiguous-launch',
    'generated source invalid': 'source.invalid',
    'generated checker unavailable': 'source.unavailable',
    'source assignment changed': 'source.integrity',
    'invalid result digest': 'journal.result-digest',
    'invalid tree digest': 'journal.tree-digest',
    'cancelled': 'journal.cancelled',
    'verifier retry exhausted': 'verification.exhausted',
    'image digest mismatch': 'verification.image-digest',
    'missing shutdown or complete unique frame': 'verification.incomplete-frame',
    'unauthenticated guest frame': 'verification.unauthenticated-frame',
    'guest supervisor rejected execution': 'verification.guest-rejected',
    'oversize fixture': 'verification.oversize',
    'read-only inventory mismatch': 'inventory.read-only-mismatch',
    'unsafe or ambiguous path': 'inventory.unsafe-path',
    'missing inventory or ownership': 'inventory.missing-tree-or-ownership',
    'missing baseline entry or unexpected directories': 'inventory.baseline-or-directories',
    'protected asset changed': 'inventory.protected-asset',
    'unsupported cache change': 'inventory.unsupported-cache',
    'unsupported candidate bytes': 'inventory.oversize-edit',
    'unowned change': 'inventory.unowned-change',
    'missing owned edit': 'inventory.missing-owned-edit',
    'unverified cache': 'inventory.unverified-cache',
}


def _stop_code(error):
    code = getattr(error, 'code', None)
    if code in STOP_MESSAGES and isinstance(error, ValueError) and error.args == (STOP_MESSAGES[code],):
        return code
    return None


def settlement_code(error: ValueError) -> str:
    if _stop_code(error) is not None:
        return _stop_code(error)
    if isinstance(error, json.JSONDecodeError):
        return 'validation.invalid-json'
    if isinstance(error, binascii.Error):
        return 'validation.invalid-encoding'
    if type(error) is ValueError and len(error.args) == 1 and isinstance(error.args[0], str):
        return _SETTLEMENT_CODES.get(error.args[0], 'validation.unknown')
    return 'validation.unknown'


# Empty hints are terminal: the model cannot repair a stopped stream or a broken validator.
HINTS = {
    'snapshot.unknown-key': 'Use only exact inventory keys for nonempty text files, or continue without the missing file.',
    'snapshot.invalid-offset': 'Choose an offset from zero up to but excluding the inventory length. Skip empty files.',
    'syntax': 'Return complete JSON. Escape quotes, backslashes and newlines inside strings.',
    'duplicate-key': 'Supply each JSON property exactly once, including nested fields.',
    'blocks': 'Send one response block only, without commentary, fences or parallel calls.',
    'envelope': 'Supply exactly name as a string and arguments as an object, not a string or array.',
    'argument-integrity': 'Resend one complete tool call with intact JSON arguments.',
    'schema-policy': 'Choose a currently offered tool and match its required fields, types and bounds exactly. Omit extra fields.',
    'stop': '',
    'validator-failure': '',
}
DETAIL_HINTS = {
    'tool-unavailable': 'Choose only from the tools offered this turn. If no further inspection is available, submit the final response.',
    'missing-field': 'Include every required field, including those in nested objects and array items.',
    'review-report': 'Submit findings of exactly two lines: line 1 is the compact 12-field JSON report tuple (first element is your Binding array verbatim), line 2 is REVISION: followed by your REVISION hash. Match verdict to rubric: High, Medium or incomplete claims/risks mean FAIL; otherwise PASS. Do not include a VERDICT line inside findings; Wave appends it.',
}
REASON = '(?:' + '|'.join(map(re.escape, HINTS)) + ')'
SHAPE = r'(?:empty|fence|object|array|prose)'
_BROKER_CODES = {
    'unknown VM snapshot key': 'snapshot.unknown-key',
    'invalid VM snapshot offset': 'snapshot.invalid-offset',
    'invalid or exhausted VM snapshot read': 'snapshot.read-budget',
    'only snapshot reads can be batched': 'snapshot.invalid-batch',
    'invalid or exhausted check': 'check.invalid-or-exhausted',
    'read-only check changed workspace': 'check.read-only-change',
    'exhausted interactive service exchanges': 'service.exchange-limit',
    'interactive service binding changed': 'service.binding',
    'invalid interactive service request': 'service.invalid-request',
    'interactive service exited': 'service.exited',
    'invalid interactive response': 'service.invalid-response',
    'invalid interactive service': 'service.invalid',
    'interactive service unavailable': 'service.unavailable',
    'interactive service shutdown unconfirmed': 'service.shutdown',
    'invalid proposal': 'proposal.invalid',
    'missing answer or invalid access': 'proposal.answer-or-access',
    'invalid guest execution frame': 'guest.invalid-frame',
    'guest program failed': 'guest.program-failed',
    'source assignment changed': 'source.integrity',
    'source syntax rejected': 'preflight.syntax',
    'source validator unavailable': 'preflight.unavailable',
    'source correction unavailable': 'preflight.correction-unavailable',
}


def broker_code(error):
    if _stop_code(error) is not None:
        return _stop_code(error)
    if type(error) in (ValueError, TypeError) and len(error.args) == 1 and isinstance(error.args[0], str):
        if error.args[0] in _BROKER_CODES:
            return _BROKER_CODES[error.args[0]]
    if isinstance(error, ValueError):
        return settlement_code(error)
    return 'broker.internal'


_SPEC_CODES = {
    'SPEC_FIELD_MISSING': 'spec.field-missing',
    'SPEC_PHASE_MISMATCH': 'spec.phase-mismatch',
    'SPEC_CASE_MISSING': 'spec.case-missing',
    'SPEC_REFERENCE_INVALID': 'spec.reference-invalid',
    'SPEC_AUTHORITY_CONFLICT': 'spec.authority-conflict',
    'SPEC_SOURCE_AMBIGUOUS': 'spec.source-ambiguous',
    'SPEC_BINDING_STALE': 'spec.binding-stale',
    'SPEC_CAPACITY': 'spec.capacity',
    'SPEC_UNSUPPORTED_MODE': 'spec.unsupported-mode',
    'SPEC_CORRECTION_EXHAUSTED': 'spec.correction-exhausted',
    'SPEC_CORRECTION_UNCERTAIN': 'spec.correction-uncertain',
}
_SETTLEMENT_CODES.update(_SPEC_CODES)
_BROKER_CODES.update(_SPEC_CODES)
_SETTLEMENT_CODES.update(CODE_BY_STOP_MESSAGE)
_BROKER_CODES.update(CODE_BY_STOP_MESSAGE)

_EXECUTION = frozenset(_BROKER_CODES.values()) | frozenset(_SETTLEMENT_CODES.values()) | {
    'ValueError', 'validation.unknown', 'validation.invalid-encoding', 'validation.invalid-json', 'broker.internal'}
PROVIDER_FAILURE = re.compile(
    r'VM provider (?:HTTP (?:[45][0-9]{2}|429 rate limited|400 unsupported model|400 check Claude headers|403 access denied)|stream failed'
    r'(?:: (?:no-response|incomplete|event (?:model_not_found|unsupported_model|invalid_request_error|invalid_api_key|context_length_exceeded|server_error|unknown)))?'
    r'|request failed|invalid event stream|invalid proposal JSON'
    rf'(?: \({SHAPE} then {SHAPE}\))?)'
    rf'|VM provider invalid proposal \({REASON}(?: then {REASON})?\)'
    r'|VM execution invalid JSON'
)
TERMINAL_FAILURE = re.compile(
    PROVIDER_FAILURE.pattern + r'|VM proposal deadline exceeded|VM execution failed: (?:' + '|'.join(map(re.escape, sorted(_EXECUTION))) + ')'
)
