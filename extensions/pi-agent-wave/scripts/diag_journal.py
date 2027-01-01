"""Durable append-only per-attempt diagnostic journal with caps, retention, sweep and tombstones.

All writes are best-effort with respect to the worker: I/O, locking or disk-full errors never escape emit().
"""
import contextlib
import fcntl
import hashlib
import json
import os
import shutil
import tempfile
import time
import uuid
from pathlib import Path

import diag_redact

SCHEMA_POLICY = 'wave-diag-policy/1'
SCHEMA_TOMBSTONE = 'wave-diag-tombstone/1'
DEFAULT_MAX_TOTAL_BYTES = 268435456  # 256 MiB (measured baseline 347,940 B per multi-turn attempt)
DEFAULT_MAX_ATTEMPT_BYTES = 4194304  # 4 MiB
DEFAULT_MAX_ATTEMPT_TRACE_BYTES = 16777216  # 16 MiB
MAX_SINGLE_TRACE_BYTES = 524288  # 512 KiB per source version
MIN_MAX_TOTAL_BYTES = 1048576  # 1 MiB
MIN_ATTEMPT_BYTES = 32768  # 32 KiB
MS_PER_DAY = 86_400_000

DEFAULTS = {
    'version': 1,
    'summary': True,
    'privateTraces': False,
    'summaryRetentionDays': 7,
    'traceRetentionDays': 7,
    'maxTotalBytes': DEFAULT_MAX_TOTAL_BYTES,
    'maxAttemptSummaryBytes': DEFAULT_MAX_ATTEMPT_BYTES,
    'maxAttemptTraceBytes': DEFAULT_MAX_ATTEMPT_TRACE_BYTES,
}


def now_ms():
    return int(time.time() * 1000)


def attempt_hash(attempt_id):
    return hashlib.sha256(str(attempt_id).encode('utf-8')).hexdigest()[:32]


def run_hash(run_id):
    return hashlib.sha256(str(run_id).encode('utf-8')).hexdigest()[:32]


def validate_policy(policy):
    if not isinstance(policy, dict):
        raise ValueError('diagnostics policy must be an object')
    merged = dict(DEFAULTS)
    for key in DEFAULTS:
        if key in policy:
            merged[key] = policy[key]
    if type(merged['summary']) is not bool or type(merged['privateTraces']) is not bool:
        raise ValueError('diagnostics summary/privateTraces must be booleans')
    for key in ('summaryRetentionDays', 'traceRetentionDays'):
        v = merged[key]
        if type(v) is not int or not (1 <= v <= 365):
            raise ValueError(f'diagnostics {key} must be an integer 1..365')
    total = merged['maxTotalBytes']
    att = merged['maxAttemptSummaryBytes']
    if type(total) is not int or not (MIN_MAX_TOTAL_BYTES <= total <= 1073741824):
        raise ValueError(f'diagnostics maxTotalBytes must be {MIN_MAX_TOTAL_BYTES}..1073741824')
    if type(att) is not int or not (MIN_ATTEMPT_BYTES <= att <= 67108864):
        raise ValueError('diagnostics maxAttemptSummaryBytes must be 32768..67108864')
    tcap = merged['maxAttemptTraceBytes']
    if type(tcap) is not int or not (MIN_ATTEMPT_BYTES <= tcap <= 67108864):
        raise ValueError('diagnostics maxAttemptTraceBytes must be 32768..67108864')
    return merged


def default_policy(private_traces=False, **overrides):
    data = dict(DEFAULTS, privateTraces=bool(private_traces))
    data.update(overrides)
    return validate_policy(data)


def write_policy(diag_root, run_id, policy):
    pol = validate_policy(policy)
    d = Path(diag_root) / 'policy'
    d.mkdir(parents=True, exist_ok=True)
    target = d / f'{run_hash(run_id)}.json'
    _atomic_json(target, dict(pol, schema=SCHEMA_POLICY))
    return pol


def read_policy(diag_root, run_id):
    p = Path(diag_root) / 'policy' / f'{run_hash(run_id)}.json'
    try:
        if p.is_file():
            data = json.loads(p.read_text(encoding='utf-8'))
            data.pop('schema', None)
            return validate_policy(data)
    except Exception:
        pass
    return default_policy()


def _atomic_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='.diag-', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(json.dumps(obj, sort_keys=True, ensure_ascii=False))
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        with contextlib.suppress(Exception):
            os.unlink(tmp)
        raise


@contextlib.contextmanager
def _locked(lock_path, blocking=True):
    os.makedirs(os.path.dirname(str(lock_path)), exist_ok=True)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    locked = False
    try:
        flags = fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB
        try:
            fcntl.flock(fd, flags)
            locked = True
        except OSError:
            locked = False
        yield locked
    finally:
        if locked:
            with contextlib.suppress(OSError):
                fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def tombstone_path(diag_root, run_id, attempt_id=None):
    base = Path(diag_root) / 'tombstones'
    if attempt_id is None:
        return base / f'{run_hash(run_id)}.json'
    return base / f'{run_hash(run_id)}__{attempt_hash(attempt_id)}.json'


def _read_tombstone(diag_root, run_id, attempt_id=None):
    for p in ([tombstone_path(diag_root, run_id, None)] + ([tombstone_path(diag_root, run_id, attempt_id)] if attempt_id is not None else [])):
        try:
            if p.is_file():
                return json.loads(p.read_text(encoding='utf-8'))
        except Exception:
            continue
    return None


def _attempt_dir(diag_root, run_id, attempt_id):
    return Path(diag_root) / 'runs' / run_hash(run_id) / 'attempts' / attempt_hash(attempt_id)


_WAVE_REV_CACHE = None


def default_wave_revision():
    global _WAVE_REV_CACHE
    if _WAVE_REV_CACHE is not None:
        return _WAVE_REV_CACHE
    import subprocess
    repo_root = str(Path(__file__).resolve().parents[3])
    rev = 'unknown'
    try:
        r = subprocess.run(['git', '-C', repo_root, 'rev-parse', 'HEAD'], capture_output=True, text=True, timeout=3)
        if r.returncode == 0:
            candidate = r.stdout.strip()
            if len(candidate) == 40 and all(c in '0123456789abcdef' for c in candidate):
                rev = candidate
    except Exception:
        pass
    _WAVE_REV_CACHE = rev
    return rev


def _new_meta(cfg, now=None):
    ts = now or now_ms()
    return {
        'schema': 'wave-diag-attempt/1',
        'attemptId': cfg['attemptId'], 'attemptHash': attempt_hash(cfg['attemptId']),
        'runId': cfg['runId'], 'operationId': cfg.get('operationId', ''),
        'parentAttemptId': cfg.get('parentAttemptId'),
        'previousAttemptId': cfg.get('previousAttemptId'),
        'graphNode': cfg.get('graphNode'),
        'waveRevision': cfg.get('waveRevision') or default_wave_revision(),
        'origin': cfg.get('origin') or 'broker',
        'startedAt': ts, 'endedAt': None, 'terminalState': None,
        'complete': False, 'truncated': False, 'droppedEvents': 0,
        'eventCount': 0, 'lastSeq': 0, 'summaryBytes': 0, 'traceBytes': 0,
        'traceEvicted': False, 'traceExpired': False,
        'lastRelevantEventId': None, 'lastRelevantSummary': None,
    }


def read_meta(diag_root, run_id, attempt_id):
    t = _read_tombstone(diag_root, run_id, attempt_id)
    if t is not None:
        kind = t.get('kind', 'deleted')
        return ('deleted' if kind == 'deleted' else kind), t
    mp = _attempt_dir(diag_root, run_id, attempt_id) / 'meta.json'
    try:
        if mp.is_file():
            meta = json.loads(mp.read_text(encoding='utf-8'))
            return 'recorded', meta
    except Exception:
        pass
    return 'never-recorded', None


def attempt_status(diag_root, run_id, attempt_id=None):
    if attempt_id is not None:
        status, meta = read_meta(diag_root, run_id, attempt_id)
        return status, meta
    t = _read_tombstone(diag_root, run_id, None)
    if t is not None:
        return ('deleted' if t.get('kind') == 'deleted' else t.get('kind', 'expired')), t
    adir = Path(diag_root) / 'runs' / run_hash(run_id) / 'attempts'
    try:
        subdirs = [p for p in adir.iterdir() if p.is_dir()]
    except OSError:
        return 'never-recorded', None
    statuses = []
    metas = []
    for p in subdirs:
        mp = p / 'meta.json'
        if mp.is_file():
            try:
                m = json.loads(mp.read_text(encoding='utf-8'))
                statuses.append('recorded')
                metas.append(m)
            except Exception:
                pass
    if statuses:
        return 'recorded', metas
    if subdirs:
        for p in subdirs:
            # Attempt tombstone recorded inside run tombstones dir
            pass
        tdir = Path(diag_root) / 'tombstones'
        kinds = []
        if tdir.is_dir():
            for tf in tdir.glob(f'{run_hash(run_id)}__*.json'):
                try:
                    kinds.append(json.loads(tf.read_text(encoding='utf-8')).get('kind', 'expired'))
                except Exception:
                    pass
        if kinds:
            return ('deleted' if 'deleted' in kinds else kinds[0]), None
    return 'never-recorded', None


class JournalWriter:
    def __init__(self, cfg, policy=None, clean_fn=None):
        self.cfg = dict(cfg)
        self.policy = validate_policy(policy or read_policy(cfg['diagnosticsDir'], cfg['runId']))
        self.clean_fn = clean_fn
        self.attempt_dir = str(_attempt_dir(cfg['diagnosticsDir'], cfg['runId'], cfg['attemptId']))
        self.meta_path = os.path.join(self.attempt_dir, 'meta.json')
        self.events_path = os.path.join(self.attempt_dir, 'events.jsonl')
        self.lock_path = os.path.join(self.attempt_dir, '.lock')
        self.last_event_id = None
        try:
            self._ensure_meta()
        except Exception:
            pass

    def _tombstoned(self):
        return _read_tombstone(self.cfg['diagnosticsDir'], self.cfg['runId'], self.cfg['attemptId']) is not None

    def _ensure_meta(self):
        with _locked(self.lock_path):
            if self._tombstoned():
                return None
            mp = Path(self.meta_path)
            if mp.is_file():
                try:
                    return json.loads(mp.read_text(encoding='utf-8'))
                except Exception:
                    pass
            meta = _new_meta(self.cfg)
            Path(self.attempt_dir).mkdir(parents=True, exist_ok=True)
            _atomic_json(mp, meta)
            return meta

    def emit(self, kind, stage='lifecycle', actor='broker', summary='', data=None, severity='info',
             provenance='observed', links=None, terminal_state=None):
        try:
            diag_root = self.cfg['diagnosticsDir']
            if self._tombstoned():
                return None
            summary_clean, _ = diag_redact.redact_text(summary or '', (), clean_fn=self.clean_fn)
            summary_clean = summary_clean.strip()[:240]
            links_clean = diag_redact.safe_data(links or {}, clean_fn=self.clean_fn)
            links_clean = {k: v for k, v in links_clean.items() if isinstance(v, (str, int))}
            data_clean = diag_redact.safe_data(data or {}, clean_fn=self.clean_fn)
            with _locked(self.lock_path):
                if self._tombstoned():
                    return None
                mp = Path(self.meta_path)
                meta = json.loads(mp.read_text(encoding='utf-8')) if mp.is_file() else _new_meta(self.cfg)
                current_bytes = os.path.getsize(self.events_path) if os.path.exists(self.events_path) else 0
                cap = self.policy['maxAttemptSummaryBytes']
                ev = {
                    'id': f'ev-{meta["lastSeq"] + 1:08d}-{uuid.uuid4().hex[:8]}',
                    'seq': meta['lastSeq'] + 1, 'kind': str(kind)[:48], 'stage': str(stage)[:32],
                    'actor': str(actor)[:32], 'severity': severity if severity in ('info', 'warn', 'error') else 'info',
                    'provenance': provenance, 'summary': summary_clean, 'data': data_clean, 'links': links_clean,
                    'attemptId': self.cfg['attemptId'], 'runId': self.cfg['runId'],
                    'at': now_ms(), 'waveRevision': (meta.get('waveRevision') if meta.get('waveRevision') not in (None, '', 'unknown') else default_wave_revision()),
                }
                if terminal_state:
                    ev['terminalState'] = str(terminal_state)[:32]
                line = (json.dumps(ev, sort_keys=True, ensure_ascii=False) + '\n').encode('utf-8')
                if current_bytes + len(line) > cap:
                    meta['truncated'] = True
                    meta['complete'] = False
                    meta['droppedEvents'] = int(meta.get('droppedEvents', 0)) + 1
                    # Append a single durable loss.gap marker if space permits; never exceed cap.
                    if not meta.get('gapMarkerWritten'):
                        gap = dict(ev)
                        gap['kind'] = 'loss.gap'
                        gap['severity'] = 'warn'
                        gap['summary'] = 'Event cap reached; further events dropped and completeness marked false.'
                        gap['data'] = {'reason': 'per-attempt-cap', 'droppedEvents': meta['droppedEvents']}
                        gap_line = (json.dumps(gap, sort_keys=True, ensure_ascii=False) + '\n').encode('utf-8')
                        lines = []
                        ep = Path(self.events_path)
                        if ep.is_file():
                            lines = ep.read_bytes().splitlines(keepends=True)
                        while lines and sum(len(x) for x in lines) + len(gap_line) > cap:
                            lines.pop(0)
                        new_bytes = b''.join(lines) + gap_line
                        if len(new_bytes) <= cap:
                            with open(self.events_path, 'wb') as f:
                                f.write(new_bytes)
                                f.flush()
                                os.fsync(f.fileno())
                            meta['lastSeq'] = int(gap['seq'])
                            meta['eventCount'] = len(lines) + 1
                            meta['gapMarkerWritten'] = True
                            meta['lastRelevantEventId'] = gap['id']
                            meta['lastRelevantSummary'] = gap['summary']
                    _atomic_json(mp, meta)
                    return None
                fd = os.open(self.events_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
                try:
                    written = os.write(fd, line)
                    if written != len(line):
                        raise OSError('partial diagnostic journal write')
                    os.fsync(fd)
                finally:
                    os.close(fd)
                meta['lastSeq'] = ev['seq']
                meta['eventCount'] = int(meta.get('eventCount', 0)) + 1
                meta['summaryBytes'] = current_bytes + len(line)
                kind = str(ev.get('kind') or '')
                sev = str(ev.get('severity') or 'info')
                is_signal = (sev in ('error', 'warn') and kind != 'lifecycle.terminal') or kind in (
                    'validator', 'check.result', 'lifecycle.error', 'provider.decoding')
                if is_signal or not meta.get('lastRelevantSummary'):
                    meta['lastRelevantEventId'] = ev['id']
                    meta['lastRelevantSummary'] = ev['summary']
                if terminal_state:
                    meta['terminalState'] = ev['terminalState']
                    meta['endedAt'] = ev['at']
                meta['complete'] = bool(meta.get('terminalState')) and not bool(meta.get('truncated'))
                _atomic_json(mp, meta)
                self.last_event_id = ev['id']
                return ev
        except Exception:
            return None

    def put_trace(self, logical_id, category, text, original_sha256=None, clean_fn=None):
        if not self.policy.get('privateTraces') or len(text.encode('utf-8')) > MAX_SINGLE_TRACE_BYTES:
            return None
        try:
            if self._tombstoned():
                return None
            original_sha = original_sha256 or hashlib.sha256(text.encode('utf-8')).hexdigest()
            clean_text, changed = diag_redact.redact_text(text, (), clean_fn=clean_fn or self.clean_fn)
            tdir = Path(self.attempt_dir) / 'trace'
            tdir.mkdir(parents=True, exist_ok=True)
            fname = f'{hashlib.sha256((logical_id + ":" + original_sha).encode()).hexdigest()[:32]}.json'
            rec = {
                'schema': 'wave-diag-trace/1', 'logicalId': logical_id, 'category': category,
                'originalSha256': original_sha,
                'storedSha256': hashlib.sha256(clean_text.encode('utf-8')).hexdigest(),
                'redacted': bool(changed or clean_text != text), 'createdAt': now_ms(), 'text': clean_text,
            }
            target = tdir / fname
            with _locked(self.lock_path):
                if self._tombstoned():
                    return None
                mp = Path(self.meta_path)
                meta = json.loads(mp.read_text(encoding='utf-8')) if mp.is_file() else _new_meta(self.cfg)
                existing_bytes = sum(p.stat().st_size for p in tdir.glob('*.json') if p.is_file() and p.name != fname)
                other_files = [p for p in tdir.glob('*.json') if p.is_file() and p.name != fname]
                cap = int(self.policy.get('maxAttemptTraceBytes') or DEFAULT_MAX_ATTEMPT_TRACE_BYTES)
                _atomic_json(target, rec)
                os.chmod(target, 0o600)
                total = existing_bytes + target.stat().st_size
                if total > cap:
                    try:
                        target.unlink()
                    except OSError:
                        pass
                    meta['traceBytes'] = sum(p.stat().st_size for p in other_files)
                    _atomic_json(mp, meta)
                    return None
                meta['traceBytes'] = total
                _atomic_json(mp, meta)
            return f'trace/{fname}'
        except Exception:
            return None


def append_event(diag_root, run_id, operation_id, attempt_id, kind, **kw):
    cfg = {'runId': run_id, 'operationId': operation_id, 'attemptId': attempt_id,
           'diagnosticsDir': str(diag_root), 'origin': 'lifecycle-note'}
    w = JournalWriter(cfg)
    return w.emit(kind, **kw)


def read_attempt_events(diag_root, run_id, attempt_id, query=None):
    query = query or {}
    status, meta = read_meta(diag_root, run_id, attempt_id)
    if status != 'recorded':
        return {'status': status, 'events': [], 'nextCursor': None, 'complete': False}
    ep = _attempt_dir(diag_root, run_id, attempt_id) / 'events.jsonl'
    try:
        raw_lines = ep.read_bytes().splitlines() if ep.is_file() else []
    except OSError:
        return {'status': 'unavailable', 'events': [], 'nextCursor': None}
    cursor_raw = query.get('cursor') if query.get('cursor') is not None else query.get('after')
    after = int(str(cursor_raw)) if cursor_raw is not None and str(cursor_raw).lstrip('-').isdigit() else None
    op_filter = query.get('operationId')
    if op_filter and (meta.get('operationId') or '') != op_filter:
        return {'status': status, 'events': [], 'nextCursor': None, 'complete': bool(meta.get('complete'))}
    kinds = set(query.get('kinds') or [])
    severities = set(query.get('severities') or [])
    stages = set(query.get('stages') or [])
    limit = min(max(int(query.get('limit') or 100), 1), 1000)
    matched = []
    more = False
    for raw in raw_lines:
        if not raw.strip():
            continue
        try:
            ev = json.loads(raw.decode('utf-8'))
        except Exception:
            continue
        if after is not None and int(ev.get('seq', 0)) <= after:
            continue
        if kinds and ev.get('kind') not in kinds:
            continue
        if severities and ev.get('severity') not in severities:
            continue
        if stages and ev.get('stage') not in stages:
            continue
        if len(matched) < limit:
            matched.append(ev)
        else:
            more = True
            break
    cursor = matched[-1]['seq'] if (matched and more) else None
    return {'status': status, 'events': matched, 'nextCursor': cursor, 'complete': bool(meta.get('complete'))}


def _write_tombstone(diag_root, run_id, attempt_id, kind, reason, now=None):
    t = {
        'schema': SCHEMA_TOMBSTONE, 'kind': kind, 'runId': run_id, 'attemptId': attempt_id,
        'reason': reason, 'at': now or now_ms(),
        'retainedMandatoryEvidence': 'Mandatory SQLite graph rows, settlement manifests and evidence/<runId> records are retained.',
    }
    _atomic_json(tombstone_path(diag_root, run_id, attempt_id), t)
    return t


def _purge_attempt_files(diag_root, run_id, attempt_id):
    adir = _attempt_dir(diag_root, run_id, attempt_id)
    shutil.rmtree(adir / 'trace', ignore_errors=True)
    for name in ('events.jsonl',):
        with contextlib.suppress(OSError):
            os.unlink(adir / name)


def _dir_bytes_size(root):
    total = 0
    for dirpath, _dirnames, filenames in os.walk(str(root)):
        for fn in filenames:
            with contextlib.suppress(OSError):
                total += os.lstat(os.path.join(dirpath, fn)).st_size
    return total


def sweep(diag_root, policy=None, now_ms=None):
    now = now_ms if now_ms is not None else now_ms_now()
    runs_dir = Path(diag_root) / 'runs'
    res = {'expiredSummaries': 0, 'expiredTraces': 0, 'evictedTraces': 0, 'evictedSummaries': 0,
           'bytesBefore': _dir_bytes_size(runs_dir) if runs_dir.exists() else 0, 'bytesAfter': 0}
    default_pol = policy if policy is not None else None
    # Collect active vs ended attempts.
    all_attempts = []
    if runs_dir.is_dir():
        for run_dir in sorted(runs_dir.iterdir()):
            if not run_dir.is_dir():
                continue
            attempts_dir = run_dir / 'attempts'
            if not attempts_dir.is_dir():
                continue
            for adir in sorted(attempts_dir.iterdir()):
                mp = adir / 'meta.json'
                if not mp.is_file():
                    continue
                try:
                    meta = json.loads(mp.read_text(encoding='utf-8'))
                except Exception:
                    continue
                run_id = meta.get('runId')
                att_id = meta.get('attemptId')
                if not run_id or not att_id:
                    continue
                if _read_tombstone(diag_root, run_id, att_id):
                    continue
                pol = validate_policy(policy) if policy is not None else read_policy(diag_root, run_id)
                all_attempts.append((run_id, att_id, adir, meta, pol))

    # Age-based expiry for completed attempts only.
    for run_id, att_id, adir, meta, pol in list(all_attempts):
        ended = meta.get('endedAt')
        if ended is None:
            continue  # Active attempts never expire by age.
        age = now - int(ended)
        if age > pol['summaryRetentionDays'] * MS_PER_DAY:
            _write_tombstone(diag_root, run_id, att_id, 'expired', 'summary-retention-expired', now)
            _purge_attempt_files(diag_root, run_id, att_id)
            meta['complete'] = False
            res['expiredSummaries'] += 1
            all_attempts.remove((run_id, att_id, adir, meta, pol))
            continue
        if age > pol['traceRetentionDays'] * MS_PER_DAY and (adir / 'trace').is_dir():
            shutil.rmtree(adir / 'trace', ignore_errors=True)
            meta['traceBytes'] = 0
            meta['traceExpired'] = True
            _atomic_json(adir / 'meta.json', meta)
            res['expiredTraces'] += 1

    # Storage cap eviction when configured policy cap is exceeded.
    pol_for_cap = validate_policy(policy) if policy is not None else default_policy()
    cap = pol_for_cap['maxTotalBytes']
    cur_bytes = _dir_bytes_size(runs_dir) if runs_dir.exists() else 0
    if cur_bytes > cap:
        ended_entries = [entry for entry in all_attempts if entry[3].get('endedAt') is not None]
        ended_entries.sort(key=lambda e: int(e[3].get('endedAt') or 0))
        # 1. Evict private traces of ended attempts, oldest first.
        for run_id, att_id, adir, meta, _pol in ended_entries:
            if cur_bytes <= cap:
                break
            tdir = adir / 'trace'
            if tdir.is_dir():
                before_t = _dir_bytes_size(tdir)
                shutil.rmtree(tdir, ignore_errors=True)
                meta['traceBytes'] = 0
                meta['traceEvicted'] = True
                _atomic_json(adir / 'meta.json', meta)
                cur_bytes = max(0, cur_bytes - before_t)
                res['evictedTraces'] += 1
        # 2. Evict oldest completed summaries if traces were insufficient.
        for run_id, att_id, adir, meta, _pol in ended_entries:
            if cur_bytes <= cap:
                break
            if _read_tombstone(diag_root, run_id, att_id):
                continue
            before_s = _dir_bytes_size(adir)
            _write_tombstone(diag_root, run_id, att_id, 'evicted', 'storage-cap-evicted', now)
            _purge_attempt_files(diag_root, run_id, att_id)
            cur_bytes = max(0, cur_bytes - before_s)
            res['evictedSummaries'] += 1
    res['bytesAfter'] = _dir_bytes_size(runs_dir) if runs_dir.exists() else 0
    return res


def now_ms_now():
    return now_ms()


def delete_scope(diag_root, run_id, attempt_id=None, confirm=False):
    base = Path(diag_root) / 'runs' / run_hash(run_id) / 'attempts'
    targets = []
    if attempt_id is not None:
        st, meta = read_meta(diag_root, run_id, attempt_id)
        targets.append((attempt_id, st, meta))
    elif base.is_dir():
        for adir in sorted(base.iterdir()):
            mp = adir / 'meta.json'
            if mp.is_file():
                try:
                    m = json.loads(mp.read_text(encoding='utf-8'))
                    targets.append((m['attemptId'], read_meta(diag_root, run_id, m['attemptId'])[0], m))
                except Exception:
                    pass
    t = _read_tombstone(diag_root, run_id, attempt_id)
    retained_msg = 'Mandatory SQLite graph records, settlement manifests and evidence/<runId> are retained.'
    if not confirm:
        return {
            'preview': True, 'runId': run_id, 'attemptId': attempt_id,
            'status': (t or {}).get('kind') or (targets[0][1] if len(targets) == 1 else 'recorded'),
            'affectedAttempts': [{'attemptId': a, 'status': st} for a, st, _m in targets],
            'retainedMandatoryEvidence': retained_msg,
        }
    if t is not None and attempt_id is not None:
        return {'preview': False, 'status': t.get('kind', 'deleted'), 'deletedAttempts': 0, 'retainedMandatoryEvidence': retained_msg}
    # Write tombstones BEFORE removing data so concurrent active writers stop immediately.
    written = 0
    if attempt_id is None and base.is_dir() and not any(p for p in Path(diag_root, 'tombstones').glob(f'{run_hash(run_id)}.json') if p.exists()):
        _write_tombstone(diag_root, run_id, None, 'deleted', 'operator-delete', now_ms())
    for att, _st, _m in targets:
        if _read_tombstone(diag_root, run_id, att) and attempt_id is not None:
            continue
        _write_tombstone(diag_root, run_id, att, 'deleted', 'operator-delete', now_ms())
        _purge_attempt_files(diag_root, run_id, att)
        written += 1
    return {'preview': False, 'status': 'deleted', 'deletedAttempts': written, 'runId': run_id, 'attemptId': attempt_id,
            'retainedMandatoryEvidence': retained_msg}


def storage_stats(diag_root, policy=None, run_id=None):
    root = Path(diag_root)
    base = (root / 'runs' / run_hash(run_id)) if run_id else (root / 'runs')
    runs_bytes = _dir_bytes_size(base) if base.exists() else 0
    trace_bytes = 0
    summaries = 0
    traces = 0
    active = 0
    tdir = root / 'tombstones'
    tombstones = sum(1 for _ in tdir.iterdir()) if tdir.is_dir() else 0
    pattern = 'attempts/*/meta.json' if run_id else '*/attempts/*/meta.json'
    for mp in base.glob(pattern) if base.is_dir() else []:
        try:
            m = json.loads(mp.read_text(encoding='utf-8'))
            summaries += 1
            trace_bytes += int(m.get('traceBytes') or 0)
            if m.get('endedAt') is None:
                active += 1
            t_path = mp.parent / 'trace'
            if t_path.is_dir() and any(t_path.iterdir()):
                traces += 1
        except Exception:
            pass
    pol = validate_policy(policy) if policy is not None else default_policy()
    return {
        'summaryBytes': max(0, runs_bytes - trace_bytes), 'traceBytes': trace_bytes,
        'totalBytes': runs_bytes, 'capBytes': pol['maxTotalBytes'],
        'attemptSummaries': summaries, 'attemptsWithTraces': traces, 'activeAttempts': active,
        'tombstones': tombstones, 'policy': pol,
    }
