"""Offline non-executing diagnostic replay and approved fresh-VM execution replay.

Offline replay never executes code, never spawns processes, never touches the network, and never
mutates graph storage or attempt journals. Results are stored separately and labelled diagnosticOnly.
"""
import ast
import hashlib
import json
import os
import secrets
import shutil
import sys
import socket
import tempfile
import time
from pathlib import Path

import diag_journal
import diag_redact

PREVIEW_TTL_MS = 10 * 60 * 1000


class ReplayRefusal(Exception):
    def __init__(self, code, message=''):
        super().__init__(message or code)
        self.code = code


def _now(now_ms=None):
    return int(now_ms if now_ms is not None else time.time() * 1000)


def _results_dir(diag_root, run_id):
    return Path(diag_root) / 'replay-results' / diag_journal.run_hash(run_id)


def _store_result(diag_root, run_id, kind, result):
    rdir = _results_dir(diag_root, run_id)
    ts = int(time.time() * 1000)
    name = f'{kind}-{ts}-{secrets.token_hex(4)}.json'
    rec = dict(result, storedAt=ts, resultId=name[:-5])
    path = rdir / name
    diag_journal._atomic_json(path, rec)
    return str(path), rec


def load_replay_results(diag_root, run_id, kind=None):
    rdir = _results_dir(diag_root, run_id)
    out = []
    if rdir.is_dir():
        for p in sorted(rdir.glob('*.json'), key=lambda x: x.stat().st_mtime_ns):
            if kind and not p.name.startswith(kind + '-'):
                continue
            try:
                out.append(json.loads(p.read_text(encoding='utf-8')))
            except Exception:
                pass
    out.sort(key=lambda r: r.get('storedAt', 0))
    return {'results': out}


def _load_trace(attempt_dir, trace_ref):
    if not trace_ref or not trace_ref.startswith('trace/') or '..' in trace_ref or '/' in trace_ref[6:]:
        return None, 'source-not-retained'
    tpath = Path(attempt_dir) / trace_ref
    if not tpath.is_file():
        return None, 'source-not-retained'
    try:
        data = json.loads(tpath.read_text(encoding='utf-8'))
        return data, None
    except Exception:
        return None, 'source-not-retained'


def _attempt_dir(diag_root, run_id, attempt_id):
    return Path(diag_root) / 'runs' / diag_journal.run_hash(run_id) / 'attempts' / diag_journal.attempt_hash(attempt_id)


def _ast_compile_only(source):
    try:
        compile(source, '<diagnostic-replay>', 'exec', flags=ast.PyCF_ONLY_AST, dont_inherit=True)
        return {'syntaxOk': True, 'line': None, 'column': None, 'diagnostic': None}
    except SyntaxError as exc:
        return {'syntaxOk': False, 'line': exc.lineno, 'column': exc.offset, 'diagnostic': f'{exc.msg} at line {exc.lineno}, column {exc.offset}'}
    except Exception as exc:
        return {'syntaxOk': False, 'line': None, 'column': None, 'diagnostic': f'{type(exc).__name__}: compile rejected'}


def _snapshot_journal_files(diag_root, run_id):
    snap = {}
    base = Path(diag_root) / 'runs' / diag_journal.run_hash(run_id) / 'attempts'
    if base.is_dir():
        for p in sorted(base.glob('*/events.jsonl')):
            try:
                snap[str(p)] = (p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).hexdigest())
            except OSError:
                pass
    return snap


class _NetworkGuard:
    def __init__(self):
        self.attempted = False
        self._orig_connect = None
        self._orig_create = None

    def __enter__(self):
        guard = self

        def blocked(*_args, **_kwargs):
            guard.attempted = True
            raise RuntimeError('network disabled during offline replay')

        self._orig_connect = socket.socket.connect
        self._orig_create = socket.create_connection
        socket.socket.connect = blocked
        socket.create_connection = blocked
        return self

    def __exit__(self, *_exc):
        socket.socket.connect = self._orig_connect
        socket.create_connection = self._orig_create


def run_offline_replay(diag_root, run_id, attempt_id=None, db_path=None, wave_revision=None):
    before_journal = _snapshot_journal_files(diag_root, run_id)
    db_sha_before = None
    if db_path and Path(db_path).is_file():
        db_sha_before = hashlib.sha256(Path(db_path).read_bytes()).hexdigest()

    base = Path(diag_root) / 'runs' / diag_journal.run_hash(run_id) / 'attempts'
    attempt_ids = []
    if attempt_id is not None:
        attempt_ids = [attempt_id]
    elif base.is_dir():
        for adir in sorted(base.iterdir()):
            mp = adir / 'meta.json'
            if mp.is_file():
                try:
                    attempt_ids.append(json.loads(mp.read_text(encoding='utf-8'))['attemptId'])
                except Exception:
                    pass

    attempt_reports = []
    with _NetworkGuard() as net:
        for aid in attempt_ids:
            st, meta = diag_journal.read_meta(diag_root, run_id, aid)
            evs = diag_journal.read_attempt_events(diag_root, run_id, aid, {'limit': 1000})['events'] if st == 'recorded' else []
            adir = _attempt_dir(diag_root, run_id, aid)
            versions = []
            seen_sub = set()
            for e in evs:
                if e.get('kind') != 'boundary':
                    continue
                d = e.get('data') or {}
                sub_id = d.get('logicalSubmissionId')
                tref = d.get('traceRef')
                if not sub_id or sub_id in seen_sub:
                    continue
                if not tref and not d.get('programSha256'):
                    continue
                seen_sub.add(sub_id)
                v_entry = {
                    'logicalSubmissionId': sub_id, 'programKind': d.get('programKind'),
                    'programSha256': d.get('programSha256'), 'boundaryEventId': e['id'],
                    'status': 'metadata-only', 'reason': None, 'replay': None, 'matchesRecordedValidator': None,
                }
                trace, err = _load_trace(adir, tref) if tref else (None, 'source-not-retained')
                if trace is None:
                    if (meta or {}).get('traceEvicted'):
                        v_entry['reason'] = 'trace-evicted'
                    elif (meta or {}).get('traceExpired'):
                        v_entry['reason'] = 'trace-expired'
                    else:
                        v_entry['reason'] = err or 'source-not-retained'
                else:
                    orig_sha = trace.get('originalSha256')
                    text = trace.get('text') or ''
                    stored_sha = hashlib.sha256(text.encode('utf-8')).hexdigest()
                    recorded_sha = d.get('programSha256')
                    if trace.get('redacted') or stored_sha != orig_sha:
                        v_entry['reason'] = 'redacted-source'
                    elif recorded_sha and orig_sha != recorded_sha:
                        v_entry['reason'] = 'checksum-mismatch'
                    else:
                        rep = _ast_compile_only(text)
                        v_entry['status'] = 'replayed'
                        v_entry['replay'] = rep
                        rec_val = next((x for x in evs if x.get('kind') == 'validator'
                                        and (x.get('data') or {}).get('logicalSubmissionId') == sub_id
                                        and (x.get('data') or {}).get('programSha256') == recorded_sha), None)
                        if rec_val is not None:
                            rd = rec_val.get('data') or {}
                            if rd.get('category') == 'ok':
                                v_entry['matchesRecordedValidator'] = bool(rep['syntaxOk'])
                            elif rd.get('category') == 'syntax':
                                line_ok = True if rd.get('line') is None else rep.get('line') == rd.get('line')
                                v_entry['matchesRecordedValidator'] = (not rep['syntaxOk']) and line_ok
                versions.append(v_entry)
            corrections = [
                {'eventId': e['id'], 'reason': (e.get('data') or {}).get('reason'),
                 'phase': (e.get('data') or {}).get('phase'),
                 'stopCondition': (e.get('data') or {}).get('stopCondition'),
                 'delivered': (e.get('data') or {}).get('delivered'),
                 'summary': e.get('summary')}
                for e in evs if e.get('kind') == 'correction'
            ]
            attempt_reports.append({
                'attemptId': aid, 'journalStatus': st,
                'finalState': (meta or {}).get('terminalState'),
                'complete': (meta or {}).get('complete'),
                'versions': versions, 'correctionHistory': corrections,
            })

        after_journal = _snapshot_journal_files(diag_root, run_id)
        db_sha_after = hashlib.sha256(Path(db_path).read_bytes()).hexdigest() if (db_path and Path(db_path).is_file()) else None
        result = {
            'schema': 'wave-offline-replay/1', 'diagnosticOnly': True, 'authority': 'none',
            'mode': 'offline-compile-only', 'runId': run_id, 'attemptId': attempt_id,
            'waveRevision': wave_revision or 'unknown', 'recordedAt': int(time.time() * 1000),
            'noNewCorrectionsRequested': True, 'retryGranted': False, 'candidateCreated': False,
            'attempts': attempt_reports,
            'invariants': {
                'graphDbSha256Unchanged': (db_sha_before == db_sha_after) if db_sha_before is not None else True,
                'journalFilesUnchanged': before_journal == after_journal,
                'networkAttempted': bool(net.attempted),
                'codeExecuted': False, 'subprocessLaunched': False, 'journalMutated': before_journal != after_journal,
                'candidateCreated': False,
            },
        }
    stored_path, rec = _store_result(diag_root, run_id, 'offline', result)
    rec['storedPath'] = stored_path
    return rec


def _find_version_events(diag_root, run_id, attempt_id, submission_id):
    evs = diag_journal.read_attempt_events(diag_root, run_id, attempt_id, {'limit': 1000})['events']
    b = next((e for e in reversed(evs) if e.get('kind') == 'boundary'
              and (e.get('data') or {}).get('logicalSubmissionId') == submission_id
              and (e.get('data') or {}).get('traceRef')), None)
    bd = (b or {}).get('data') or {}
    sha = bd.get('programSha256')
    permitted = False
    verified_exec = False
    for e in evs:
        d = e.get('data') or {}
        if e.get('kind') != 'validator':
            if sha and e.get('kind') in ('check.result', 'execution.result') and d.get('ok') is True and d.get('programSha256') == sha:
                verified_exec = True
            continue
        if d.get('logicalSubmissionId') != submission_id and (d.get('category') == 'ok' or d.get('preflightPermitted') is True):
            pass
        is_ok_preflight = (d.get('preflightPermitted') is True) or (d.get('category') == 'ok')
        if is_ok_preflight and (d.get('logicalSubmissionId') == submission_id or not d.get('logicalSubmissionId')):
            if not sha or not d.get('programSha256') or d.get('programSha256') == sha:
                permitted = True
        if sha and d.get('programSha256') == sha and d.get('category') == 'verification' and d.get('verificationOk') is True:
            verified_exec = True
    return evs, b, permitted, verified_exec


DEFAULT_REPLAY_LIMITS = {'timeoutSeconds': 30, 'maxOutputBytes': 4000}
SCRIPTS_DIR = Path(__file__).resolve().parent
LIB_DIR = SCRIPTS_DIR.parent / 'lib'


def _prepared_boot_generation(images, pin, **kw):
    if str(LIB_DIR) not in sys.path:
        sys.path.insert(0, str(LIB_DIR))
    from vm import prepared
    return prepared.boot_generation(images, pin, **kw)


def resolve_generation_pin(pinned_image=None, image_dir=None):
    import re as _re
    if pinned_image:
        if not _re.fullmatch('[0-9a-f]{64}', str(pinned_image)):
            raise ReplayRefusal('no-pinned-image', 'Expected a 64-hex generation manifest digest.')
        return str(pinned_image)
    base_images = Path(image_dir or os.environ.get('PI_WAVE_VM_IMAGES') or (Path.home() / '.cache' / 'pi-agent-wave'))
    gdir = base_images / 'generations'
    pins = []
    if gdir.is_dir():
        for child in sorted(gdir.iterdir()):
            if not _re.fullmatch('[0-9a-f]{64}', child.name) or child.is_symlink() or not child.is_dir():
                continue
            m = child / 'manifest.json'
            if m.is_file() and hashlib.sha256(m.read_bytes()).hexdigest() == child.name:
                pins.append(child.name)
    if not pins:
        raise ReplayRefusal('no-pinned-image', f'No sealed generation manifest found under {gdir}.')
    return pins[0]


def default_vm_boot_runner(*, network=False, kind='check', command=None, program=None,
                           source=None, inputs=None, pinnedImage=None, timeoutSeconds=30, **_extra):
    if network is not False:
        raise ReplayRefusal('network-required', 'Fresh-VM diagnostic replay always requires network=False.')
    pin = resolve_generation_pin(pinnedImage)
    images = Path(os.environ.get('PI_WAVE_VM_IMAGES') or (Path.home() / '.cache' / 'pi-agent-wave')).resolve()
    tmo = max(1, min(120, int(timeoutSeconds or 30)))
    deadline = time.monotonic_ns() + tmo * 1_000_000_000
    return _prepared_boot_generation(
        images, pin, kind=kind or 'check', command=command or program or '',
        source=source or {}, inputs=inputs or {}, network=False, work_deadline=deadline,
    )


def prepare_vm_replay(diag_root, run_id, attempt_id, submission_id, pinned_image=None, now_ms=None, image_dir=None):
    evs, b, permitted, verified_exec = _find_version_events(diag_root, run_id, attempt_id, submission_id)
    if b is None:
        raise ReplayRefusal('incomplete-source', 'No retained program trace exists for that submission.')
    d = b.get('data') or {}
    if not permitted:
        raise ReplayRefusal('untrusted-evidence-only', 'Program never passed preflight validation; execution replay refused.')
    if not verified_exec:
        raise ReplayRefusal('unverified-artifact', 'Program has no independent guest verification (execution.result/check.result ok) proving a complete executable artifact.')
    trace, err = _load_trace(_attempt_dir(diag_root, run_id, attempt_id), d.get('traceRef'))
    if trace is None or trace.get('redacted') or hashlib.sha256((trace.get('text') or '').encode()).hexdigest() != trace.get('originalSha256'):
        raise ReplayRefusal('incomplete-source', f'Retained source unavailable or redacted: {err or "redacted-source"}.')
    pin = resolve_generation_pin(pinned_image, image_dir)
    assignment = next((e for e in evs if e.get('kind') == 'assignment'), None)
    logical_roots = ((assignment or {}).get('data') or {}).get('logicalRoots') or {}
    owned = ((assignment or {}).get('data') or {}).get('owned') or []
    inputs_map = {}
    snap_sha = hashlib.sha256(json.dumps(
        {'submissionId': submission_id, 'programSha256': trace['originalSha256'], 'logicalRoots': logical_roots, 'inputs': inputs_map},
        sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    token = secrets.token_hex(24)
    created = _now(now_ms)
    preview_info = {
        'attemptId': attempt_id, 'submissionId': submission_id,
        'programSha256': trace['originalSha256'], 'snapshotSha256': snap_sha, 'inputs': inputs_map,
        'limits': dict(DEFAULT_REPLAY_LIMITS), 'proposedWrites': [],
        'network': False, 'pinnedImage': pin,
        'freshVm': True, 'isolatedGuest': True, 'hostMount': False, 'hostCredentials': False,
        'singleUse': True, 'ttlSeconds': PREVIEW_TTL_MS // 1000,
    }
    rec = {
        'schema': 'wave-vm-replay-preview/1', 'previewToken': token, 'runId': run_id,
        'attemptId': attempt_id, 'submissionId': submission_id,
        'programSha256': trace['originalSha256'], 'programText': trace['text'],
        'pinnedImage': pin, 'snapshotSha256': snap_sha,
        'logicalRoots': logical_roots, 'owned': owned, 'preview': preview_info,
        'createdAt': created, 'expiresAt': created + PREVIEW_TTL_MS, 'approved': False, 'used': False,
    }
    pdir = Path(diag_root) / 'previews'
    pdir.mkdir(parents=True, exist_ok=True)
    diag_journal._atomic_json(pdir / f'{token}.json', rec)
    return {'approved': False, 'previewToken': token, 'expiresAt': rec['expiresAt'], 'preview': preview_info}


def _load_preview(diag_root, token):
    if not token or not isinstance(token, str) or len(token) > 128 or any(c not in '0123456789abcdef' for c in token):
        raise ReplayRefusal('token-unknown')
    p = Path(diag_root) / 'previews' / f'{token}.json'
    if not p.is_file():
        raise ReplayRefusal('token-unknown')
    try:
        return p, json.loads(p.read_text(encoding='utf-8'))
    except Exception as exc:
        raise ReplayRefusal('token-unknown') from exc


def approve_vm_replay(diag_root, preview_token, interactive_confirm=None, human_confirmed=False, now_ms=None):
    p, rec = _load_preview(diag_root, preview_token)
    now = _now(now_ms)
    if rec.get('used'):
        raise ReplayRefusal('approval-used')
    if now > int(rec.get('expiresAt', 0)):
        raise ReplayRefusal('approval-expired')
    prompt = (
        f"Approve ONE fresh-VM execution replay? token={preview_token[:12]}… programSha256={rec['programSha256'][:12]}… "
        f"expiresInMs={rec['expiresAt'] - now} network=off hostMount=off singleUse=yes. Type 'yes' to approve: "
    )
    if interactive_confirm is not None:
        answer = interactive_confirm(prompt)
        if str(answer or '').strip().lower() != 'yes':
            raise ReplayRefusal('approval-denied')
    elif human_confirmed is not True:
        raise ReplayRefusal('approval-denied')
    rec['approved'] = True
    rec['approvedAt'] = now
    diag_journal._atomic_json(p, rec)
    return {'approved': True, 'expiresAt': rec['expiresAt'], 'previewToken': preview_token}


def execute_vm_replay(diag_root, preview_token, boot_runner, run_id=None, now_ms=None):
    p, rec = _load_preview(diag_root, preview_token)
    now = _now(now_ms)
    if rec.get('used'):
        raise ReplayRefusal('approval-used')
    if not rec.get('approved'):
        raise ReplayRefusal('approval-required')
    if now > int(rec.get('expiresAt', 0)):
        raise ReplayRefusal('approval-expired')
    # Identity freshness and integrity revalidation at execution time (including pinned image and snapshot).
    pv = rec.get('preview') or {}
    limits = pv.get('limits') or dict(DEFAULT_REPLAY_LIMITS)
    tmo_s = int(limits.get('timeoutSeconds') or DEFAULT_REPLAY_LIMITS['timeoutSeconds'])
    max_out = int(limits.get('maxOutputBytes') or DEFAULT_REPLAY_LIMITS['maxOutputBytes'])
    current_sha = hashlib.sha256((rec.get('programText') or '').encode('utf-8')).hexdigest()
    if rec.get('programSha256') != current_sha:
        raise ReplayRefusal('identity-mismatch')
    if pv.get('pinnedImage') != rec.get('pinnedImage') or pv.get('snapshotSha256') != rec.get('snapshotSha256'):
        raise ReplayRefusal('identity-mismatch')
    evs, b, permitted, verified_exec = _find_version_events(diag_root, rec['runId'], rec['attemptId'], rec['submissionId'])
    if b is None or not permitted or not verified_exec or ((b.get('data') or {}).get('programSha256') != rec['programSha256']):
        raise ReplayRefusal('identity-mismatch')
    trace, _err = _load_trace(_attempt_dir(diag_root, rec['runId'], rec['attemptId']), (b.get('data') or {}).get('traceRef'))
    if trace is None or trace.get('originalSha256') != rec['programSha256'] or trace.get('redacted'):
        raise ReplayRefusal('identity-mismatch')
    # Spend single-use approval before boot.
    rec['used'] = True
    rec['usedAt'] = now
    diag_journal._atomic_json(p, rec)
    effective_run_id = run_id or rec['runId']
    workdir = tempfile.mkdtemp(prefix='wave-diag-repro-')
    boot_out = None
    boot_exc = None
    try:
        boot_out = boot_runner(
            network=False, kind='check', command=rec['programText'], program=rec['programText'],
            source={}, inputs=dict(pv.get('inputs') or {}), freshTempDir=workdir, logicalRoots=rec.get('logicalRoots') or {},
            previewToken=preview_token, pinnedImage=rec.get('pinnedImage'), timeoutSeconds=tmo_s,
        )
    except BaseException as exc:
        boot_exc = exc
    shutil.rmtree(workdir, ignore_errors=True)
    cleaned = not os.path.exists(workdir)
    if boot_exc is not None:
        result = {
            'schema': 'wave-vm-replay-result/1', 'reproductionOnly': True, 'authority': 'none',
            'runId': effective_run_id, 'originalAttemptId': rec['attemptId'], 'submissionId': rec['submissionId'],
            'programSha256': rec['programSha256'], 'status': 'execution-error', 'ok': False,
            'errorType': type(boot_exc).__name__, 'error': str(boot_exc)[:300],
            'cleanupVerified': cleaned, 'completedAt': _now(),
            'note': 'Reproduction failed or was cancelled; single-use approval spent, never retried automatically.',
        }
        _store_result(diag_root, rec['runId'], 'repro', result)
        raise boot_exc
    raw_status = (boot_out or {}).get('status', None)
    status = int(raw_status) if isinstance(raw_status, int) and not isinstance(raw_status, bool) else 1
    clean_out, _ = diag_redact.redact_text(str((boot_out or {}).get('output', '')), ())
    result = {
        'schema': 'wave-vm-replay-result/1', 'reproductionOnly': True, 'authority': 'none',
        'runId': effective_run_id, 'originalAttemptId': rec['attemptId'], 'submissionId': rec['submissionId'],
        'programSha256': rec['programSha256'], 'status': status, 'ok': status == 0,
        'pinnedImage': rec.get('pinnedImage'), 'network': False,
        'outputExcerpt': clean_out[:max_out], 'cleanupVerified': cleaned, 'completedAt': _now(),
        'note': 'Reproduction result is diagnostic-only; original candidate, verdicts and settlement are unchanged.',
    }
    _store_result(diag_root, rec['runId'], 'repro', result)
    return result
