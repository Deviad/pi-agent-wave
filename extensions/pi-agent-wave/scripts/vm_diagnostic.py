"""Only these broker errors can cross the provider and settlement boundaries."""
import re


# Empty hints are terminal: the model cannot repair a stopped stream or a broken validator.
HINTS = {
    'syntax': 'Return complete JSON. Escape quotes, backslashes and newlines inside strings.',
    'duplicate-key': 'Supply each JSON property exactly once, including nested fields.',
    'blocks': 'Send one response block only, without commentary, fences or parallel calls.',
    'envelope': 'Supply exactly name as a string and arguments as an object, not a string or array.',
    'argument-integrity': 'Resend one complete tool call with intact JSON arguments.',
    'schema-policy': 'Choose a currently offered tool and match its required fields, types and bounds exactly. Omit extra fields.',
    'stop': '',
    'validator-failure': '',
}
REASON = '(?:' + '|'.join(map(re.escape, HINTS)) + ')'
SHAPE = r'(?:empty|fence|object|array|prose)'
PROVIDER_FAILURE = re.compile(
    r'VM provider (?:HTTP (?:[45][0-9]{2}|429 rate limited|400 unsupported model|400 check Claude headers|403 access denied)|stream failed|request failed|invalid event stream|invalid proposal JSON'
    rf'(?: \({SHAPE} then {SHAPE}\))?)'
    rf'|VM provider invalid proposal \({REASON}(?: then {REASON})?\)'
    r'|VM execution invalid JSON'
)
