"""Shared opt-in per-call policy validation, canonical digest and bounded stop codes."""
import hashlib
import json

POLICY_KEYS = ('version', 'normalMaxMs', 'finalMaxMs', 'minUsefulMs', 'reapMaxMs', 'finishReserveMs', 'maxFinalCalls')
DEFAULT_CALL_POLICY = {
    'version': 1,
    'normalMaxMs': 600000,
    'finalMaxMs': 180000,
    'minUsefulMs': 15000,
    'reapMaxMs': 5000,
    'finishReserveMs': 60000,
    'maxFinalCalls': 1,
}
MAX_SAFE_INT = 9007199254740991

STOP_MESSAGES = {
    'call.deadline': 'call deadline exceeded',
    'final.deadline': 'final call deadline exceeded',
    'call.insufficient_capacity': 'call insufficient capacity',
    'final.invalid_response': 'final invalid response',
    'final.missing_evidence': 'final missing evidence',
    'call.cleanup_unconfirmed': 'call cleanup unconfirmed',
}
STOP_CODES = tuple(STOP_MESSAGES)
CODE_BY_STOP_MESSAGE = {message: code for code, message in STOP_MESSAGES.items()}


def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def validate_call_policy(value):
    if not isinstance(value, dict) or set(value) != set(POLICY_KEYS):
        raise ValueError('call_policy_invalid')
    for key in POLICY_KEYS:
        item = value[key]
        if key in ('version', 'maxFinalCalls'):
            if type(item) is not int or item != 1:
                raise ValueError('call_policy_invalid')
        elif type(item) is not int or not 1 <= item <= MAX_SAFE_INT:
            raise ValueError('call_policy_invalid')
    if value['minUsefulMs'] > min(value['normalMaxMs'], value['finalMaxMs']):
        raise ValueError('call_policy_invalid')
    total_ms = value['normalMaxMs'] + value['finalMaxMs'] + value['reapMaxMs'] + value['finishReserveMs']
    if total_ms * 1_000_000 > MAX_SAFE_INT:
        raise ValueError('call_policy_invalid')
    return {key: value[key] for key in sorted(POLICY_KEYS)}


def call_policy_digest(policy):
    canonical = validate_call_policy(policy)
    return hashlib.sha256(canonical_json(canonical).encode()).hexdigest()


class CallLeaseExpired(Exception):
    """Raised only after ProviderRunner confirmed child process-group cleanup on a lease cutoff."""


class CallStop(ValueError):
    """Typed broker stop for a per-call capacity or final-turn failure (no retry grant)."""

    def __init__(self, code, *, secondary=(), verified=0):
        if code not in STOP_MESSAGES:
            raise ValueError('call_policy_invalid')
        super().__init__(STOP_MESSAGES[code])
        self.code = code
        self.secondary = tuple(dict.fromkeys(s for s in secondary if s in STOP_MESSAGES and s != code))
        self.verified = verified
        self.call_summary = dict(code=code, mode='final' if code.startswith('final.') else 'normal',
                                 verified=verified, secondary=list(self.secondary))


class AdaptiveCallStopped(ValueError):
    """Raised by ChainVerifier only after validating every paired call in the ledger."""

    def __init__(self, code, *, secondary=(), verified=0):
        if code not in STOP_MESSAGES:
            raise ValueError('call_policy_invalid')
        super().__init__(STOP_MESSAGES[code])
        self.code = code
        self.secondary = tuple(dict.fromkeys(s for s in secondary if s in STOP_MESSAGES and s != code))
        self.verified = verified
        self.call_summary = dict(code=code, mode='final' if code.startswith('final.') else 'normal',
                                 verified=verified, secondary=list(self.secondary))
