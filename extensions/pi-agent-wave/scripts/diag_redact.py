"""Control stripping, credential redaction and path classification for diagnostic history.

Never export private host paths, provider credentials or unredacted source from this module.
"""
import hashlib
import posixpath
import re

ANSI_RE = re.compile(r'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)')
CONTROL_RE = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]')
CREDENTIAL_PATTERNS = [
    (re.compile(r'sk-(?:live-)?[A-Za-z0-9_-]{16,}'), '[redacted]'),
    (re.compile(r'(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{16,}'), r'\1[redacted]'),
    (re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----'), '[redacted-private-key]'),
    (re.compile(r'(?i)(password|token|secret|api[_-]?key)(["\']?\s*[:=]\s*["\'])([^"\'\s]{6,})(["\'])'), r'\1\2[redacted]\4'),
]
HOST_ABS_PREFIXES = ('/Users/', '/private/', '/var/', '/tmp/', '/home/', '/etc/', '/opt/')

OMIT_DATA_KEYS = frozenset({'program', 'source', 'code', 'rawSource', 'fullSource', 'fileContent', 'privateSource'})


def strip_controls(text):
    if not isinstance(text, str):
        text = str(text)
    return CONTROL_RE.sub('', ANSI_RE.sub('', text))


def redact_text(text, secrets=(), clean_fn=None):
    """Return (redacted_text, changed) with controls and known credentials removed."""
    original = text if isinstance(text, str) else str(text)
    s = strip_controls(original)
    for secret in secrets:
        if secret and len(secret) >= 6:
            s = s.replace(secret, '[redacted]')
    for pattern, repl in CREDENTIAL_PATTERNS:
        s = pattern.sub(repl, s)
    if clean_fn is not None:
        try:
            cleaned = clean_fn(s)
            if isinstance(cleaned, str):
                s = cleaned
        except Exception:
            s = '[redaction-unavailable]'
    # Collapse any obvious host home paths unless caller keeps logical path fields explicitly.
    s = re.sub(r'/Users/[^/\s"\']+', '[host-user]', s)
    return s, s != original


def redact_chunk_sequence(chunks, secrets=(), clean_fn=None):
    """Redact across chunk boundaries so split secrets cannot leak."""
    combined = ''.join(chunks or [])
    clean, _ = redact_text(combined, secrets, clean_fn=clean_fn)
    return clean


def classify_path(raw, source_keys=(), input_keys=()):
    """Classify a requested path by root kind and basename/hash only; never expose host directories."""
    raw_s = str(raw or '')
    digest = hashlib.sha256(raw_s.encode('utf-8', 'replace')).hexdigest()
    norm = posixpath.normpath(raw_s) if raw_s else ''
    basename = posixpath.basename(norm) if norm and norm != '.' else ''
    source_set = set(source_keys or ())
    input_set = set(input_keys or ())
    out = {'pathSha256': digest, 'basename': basename[:120]}
    if raw_s.startswith('/inputs/'):
        out['rootKind'] = 'input-mount'
        out['relativePath'] = raw_s[len('/inputs/'):][:200]
    elif raw_s == '/inputs':
        out['rootKind'] = 'input-mount'
        out['relativePath'] = ''
    elif raw_s.startswith(HOST_ABS_PREFIXES) or (raw_s.startswith('/') and norm not in source_set):
        out['rootKind'] = 'absolute-host-path'
    elif norm in source_set:
        out['rootKind'] = 'snapshot-key'
        out['relativePath'] = norm[:200]
    elif norm in input_set:
        out['rootKind'] = 'input-key'
        out['relativePath'] = norm[:200]
    else:
        out['rootKind'] = 'relative-path'
        if norm and norm != '.':
            out['relativePath'] = norm[:200]
    return out


def safe_data(value, clean_fn=None, depth=0):
    if depth > 6:
        return '[depth-limited]'
    if isinstance(value, str):
        clean, _ = redact_text(value, (), clean_fn=clean_fn)
        return clean[:2000]
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    if isinstance(value, (list, tuple)):
        return [safe_data(v, clean_fn=clean_fn, depth=depth + 1) for v in list(value)[:64]]
    if isinstance(value, dict):
        out = {}
        for k, v in list(value.items())[:64]:
            ks = str(k)
            if ks in OMIT_DATA_KEYS:
                continue
            if any(word in ks.lower() for word in ('password', 'secret', 'privatekey', 'access_token', 'refresh_token')):
                out[ks] = '[redacted]'
                continue
            out[ks[:80]] = safe_data(v, clean_fn=clean_fn, depth=depth + 1)
        return out
    return str(value)[:200]
