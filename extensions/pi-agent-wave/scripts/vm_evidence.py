"""Private VM evidence. Only brokerGuest is verified; nothing drives staging or retry policy."""
import base64
import difflib
import hashlib
import json
import os
import re
import tempfile
import traceback
from pathlib import Path
from urllib.parse import quote, quote_plus

from stopped_tree import valid
from vm_diagnostic import DETAIL_HINTS, HINTS, REVIEW_REPORT_FIELDS

MASK = '[redacted]'
LIMIT = 65536
_CONTROLS = re.compile(r'[\x00-\x08\x0b-\x1f\x7f-\x9f]')
_FRAGMENT = 6
_FIELD = re.compile(r'(?i)(?:password|passwd|secret|token|api[-_]?key|authorization|cookie|private[-_]?key|credential|session[-_]?id|email|account[-_]?id)\Z')
_KEY = re.compile(r'(?i)-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----.*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|\Z)', re.S)
_HEADER = re.compile(r'(?i)\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)[\'\"]?\s*[:=][^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*')
_ASSIGN = re.compile(r'''(?ix)\b[\w-]{0,80}(?:password|passwd|secret|token|api[-_]?key|private[-_]?key|session[-_]?id)['"]?\s*[:=]\s*(?:"(?:\\.|[^"\\])*(?:"|\Z)|'(?:\\.|[^'\\])*(?:'|\Z)|[^\s,;]+)''')
_TOKEN = re.compile(r'(?i)\b(?:bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w.+/=-]{8,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)')
_URL = re.compile(r'(://)[^\s/@]+@')
_HOST = re.compile(r'/(?:Users|home|private|var/folders|tmp|root|opt|Volumes)/[^\s\'"<>]+')


def _strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


def _known(root):
    values = set()
    for relative in ('pi-agent/auth.json', 'codex/auth.json', 'claude/setup-token'):
        path = root / 'providers' / relative
        if not path.exists():
            continue
        if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()) or path.stat().st_size > 262144:
            raise ValueError('unsafe credential snapshot')
        raw = path.read_text().strip()
        for value in _strings(raw if path.name == 'setup-token' else json.loads(raw)):
            if not value:
                continue
            values.update((value, quote(value, safe=''), quote_plus(value), json.dumps(value)[1:-1]))
            for encode in (base64.b64encode, base64.urlsafe_b64encode):
                values.add(encode(value.encode()).decode().rstrip('='))
    normalized = {_CONTROLS.sub('', value) for value in values}
    return sorted(normalized - {''}, key=len, reverse=True)


def _input_filter(inputs):
    # Index once per entry, not once per diff line. Merge overlapping matches
    # before replacement so one mask cannot hide the start of the next match.
    windows = {}
    words = set()
    for encoded in inputs.values():
        data = base64.b64decode(encoded, validate=True)
        text = _CONTROLS.sub('', data.decode(errors='replace'))
        words.update(word for word in re.findall(r'\w+', text) if len(word) < _FRAGMENT)
        for value in (text, encoded.rstrip('='), base64.urlsafe_b64encode(data).decode().rstrip('=')):
            if not value:
                continue
            width = min(len(value), _FRAGMENT)
            windows.setdefault(width, set()).update(value[i:i + width] for i in range(len(value) - width + 1))

    def redact(value):
        pieces = []
        end = 0
        for i in range(len(value)):
            for width, matches in windows.items():
                if i + width <= end or value[i:i + width] not in matches:
                    continue
                if not end or i > end:
                    pieces.extend((value[end:i], MASK))
                end = i + width
        pieces.append(value[end:])
        return re.sub(r'\w+', lambda m: MASK if m[0] in words else m[0], ''.join(pieces))
    return redact


def sanitizer(root, inputs=None):
    known = _known(root)
    redact = _input_filter(inputs) if inputs else None

    def clean(value):
        if isinstance(value, dict):
            return {clean(k): MASK if _FIELD.search(_CONTROLS.sub('', k)) else clean(v) for k, v in value.items()}
        if isinstance(value, list):
            return [clean(v) for v in value]
        if not isinstance(value, str):
            return value
        value = _CONTROLS.sub('', value)
        for secret in known:
            value = value.replace(secret, MASK)
        for pattern in (_KEY, _HEADER, _ASSIGN, _TOKEN):
            value = pattern.sub(MASK, value)
        value = _HOST.sub('[host-path]', _URL.sub(r'\1[redacted]@', value))
        return redact(value) if redact else value
    return clean


def safe_sanitizer(root):
    try:
        clean = sanitizer(root)
    except (OSError, ValueError, RecursionError):
        return lambda _: '[evidence unavailable]'

    def guarded(value):
        try:
            return clean(value)
        except (ValueError, RecursionError, TypeError):
            return '[evidence unavailable]'
    return guarded


def _patch(request, tree, clean):
    chunks = []
    size = 0
    for name in sorted(tree):
        if not valid(name) or not any(name == p or name.startswith(p + '/') for p in request['owned']):
            continue
        if tree[name] is None or '__pycache__' in name.split('/'):
            continue
        old = request['source'].get(name, '')
        if len(tree[name]) > LIMIT * 2 or len(old) > LIMIT or old.startswith('\0'):
            chunks.append('[binary or large file omitted]\n')
            break
        data = base64.b64decode(tree[name], validate=True)
        if data == old.encode() and name in request['source']:
            continue
        if b'\0' in data:
            chunks.append('[binary omitted]\n')
            continue
        new = data.decode(errors='replace')
        size += len(old) + len(new) + len(name) * 2
        if size > LIMIT or old.count('\n') + new.count('\n') > 3000:
            chunks.append('[patch truncated]\n')
            break
        chunks.extend(difflib.unified_diff(clean(old).splitlines(True), clean(new).splitlines(True),
                                          'a/' + clean(name), 'b/' + clean(name)))
    return ''.join(chunks)


def _binding(attempt):
    return hashlib.sha256(attempt.encode()).hexdigest()


def settlement_trace(error, code):
    # No frame locals, host directories, subprocess argv or untrusted validator text.
    frames = traceback.extract_tb(error.__traceback__, limit=-20)
    lines = [f'  File "{Path(f.filename).name}", line {f.lineno}, in {f.name}' for f in frames]
    message = str(error) if type(error) is ValueError and code not in ('validation.unknown', 'broker.internal') else code
    return '\n'.join(['Traceback (most recent call last):', *lines, f'{type(error).__name__}: {message}'])


def record(path, request, tree, status, output):
    """One latest program plus bounded checks; a failed write cannot change execution."""
    try:
        try:
            clean = sanitizer(path.parent, request.get('inputs'))
        except (ValueError, TypeError, AttributeError):
            clean = None
        cap = 4096 if request['kind'] == 'check' else LIMIT + 1
        # A secret crossing an upstream byte boundary cannot be matched reliably.
        if len(output.encode()) >= cap:
            output = '[output omitted at capture limit]'
        if clean is None:
            entry = dict(status=status, program=MASK, output=MASK, patch=MASK)
        else:
            entry = dict(status=status, program=clean(request['command']), output=clean(output),
                         patch=_patch(request, tree, clean))
        for key in ('program', 'output', 'patch'):
            if len(entry[key]) > LIMIT:
                entry[key] = entry[key][:LIMIT] + '\n[truncated]'
        target = path.with_suffix('.debug')
        state = load(path, request['attempt']) or dict(binding=_binding(request['attempt']), checks=[])
        if request['kind'] == 'check':
            state['checks'] = (state['checks'] + [entry])[-3:]
        else:
            state['execution'] = entry
        _publish(target, state)
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        return


def _publish(target, state):
    with tempfile.NamedTemporaryFile(dir=target.parent, mode='w', delete=False) as out:
        json.dump(state, out)
    os.replace(out.name, target)


def record_rejection(path, attempt, call, reason, *, detail=None, shape=None, namespace=None, context=None, field=None):
    if path is None or reason not in HINTS:
        return
    category = dict(call=call if type(call) is int and call > 0 else None, reason=reason)
    if reason == 'schema-policy' and detail in DETAIL_HINTS:
        category['detail'] = detail
    if category.get('detail') == 'review-report' and field in REVIEW_REPORT_FIELDS:
        category['field'] = field
    if reason == 'blocks' and shape and re.fullmatch(r'empty|(?:text|toolCall|other)(?:\+(?:text|toolCall|other)){0,2}(?:\+more)?', shape):
        category['shape'] = shape
    if reason == 'snapshot.unknown-key' and namespace in ('declared-input', 'tracked-but-absent', 'unknown'):
        category['namespace'] = namespace
    # Coarse categorical context only; invalid context fields are dropped field-by-field.
    if isinstance(context, dict):
        if context.get('offered') in ('offered', 'not-offered', 'unknown'):
            category['offered'] = context['offered']
        remaining = context.get('remaining')
        if (isinstance(remaining, dict) and set(remaining) == {'reads', 'checks', 'services'}
                and all(type(v) is int for v in remaining.values())
                and 0 <= remaining['reads'] <= 64 and 0 <= remaining['checks'] <= 3 and 0 <= remaining['services'] <= 3):
            category['remaining'] = dict(reads=remaining['reads'], checks=remaining['checks'], services=remaining['services'])
        if context.get('size') in ('lt-4k', '4k-32k', '32k-128k', '128k+'):
            category['size'] = context['size']
    try:
        state = load(path, attempt) or dict(binding=_binding(attempt), checks=[])
        state['proposalRejections'] = [*state.get('proposalRejections', []), category][-2:]
        _publish(path.with_suffix('.debug'), state)
    except Exception:
        # A broken optional publisher must not suppress a correction or replace the rejection.
        return


def record_broker_failure(path, attempt, error, code):
    try:
        state = load(path, attempt) or dict(binding=_binding(attempt), checks=[])
        if (code == 'verification.guest-rejected' and type(error) is ValueError
                and error.args == ('guest supervisor rejected execution',)):
            detail = getattr(error, 'vm_guest_detail', None)
            if detail is not None:
                from vm.guest import valid_guest_detail
                if valid_guest_detail(detail):
                    state.setdefault('brokerGuest', detail)
        state['broker'] = safe_sanitizer(path.parent)(settlement_trace(error, code))
        _publish(path.with_suffix('.debug'), state)
    except (OSError, ValueError, TypeError, RecursionError):
        return


def load(path: Path, attempt: str, settlement=None):
    state = _read(path, attempt)
    if settlement:
        state = state or dict(binding=_binding(attempt), checks=[])
        state['settlement'] = settlement
    return state


def _read(path, attempt):
    target = path.with_suffix('.debug')
    if not target.is_file() or target.is_symlink() or target.stat().st_size > 4194304:
        return None
    state = json.loads(target.read_bytes())
    if isinstance(state, dict) and state.get('binding') == _binding(attempt):
        if 'brokerGuest' in state:
            from vm.guest import valid_guest_detail
            if not valid_guest_detail(state['brokerGuest']):
                del state['brokerGuest']
        return state
    return None
