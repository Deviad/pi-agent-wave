"""Single bridge entry point shared by delegate_graph op=diagnostics and scripts/wave-diagnostics.ts.

Reads JSON from stdin, writes a single JSON object on stdout. All SQLite access for read authorization is
read-only (`mode=ro`) and never mutates graph tables or run state.
"""
import hashlib
import json
import os
import sqlite3
import sys
from pathlib import Path

import diag_access
import diag_journal
import diag_replay
import diag_summary

DEFAULT_GRAPH_HOME = Path.home() / '.local' / 'share' / 'delegate-graph'


def resolve_paths(req):
    db_path = req.get('dbPath') or os.environ.get('DELEGATE_GRAPH_DB') or str(DEFAULT_GRAPH_HOME / 'delegate-graph.db')
    if req.get('graphHome'):
        gh = req['graphHome']
    elif req.get('dbPath'):
        gh = str(Path(db_path).parent)
    else:
        gh = str(Path(os.environ.get('DELEGATE_GRAPH_DB')).parent if os.environ.get('DELEGATE_GRAPH_DB') else DEFAULT_GRAPH_HOME)
    diag_root = str(Path(gh) / 'diagnostics')
    return db_path, gh, diag_root


def read_run_row(db_path, run_id):
    if not run_id or not db_path or not Path(db_path).is_file():
        return None
    uri = 'file:' + str(Path(db_path).resolve()).replace('?', '%3f') + '?mode=ro'
    try:
        con = sqlite3.connect(uri, uri=True)
        con.row_factory = sqlite3.Row
        try:
            row = con.execute('SELECT id, status, workspace_root, dispatch_workspace_root FROM runs WHERE id=?', (run_id,)).fetchone()
            return dict(row) if row else None
        finally:
            con.close()
    except Exception:
        return None


def resolve_policy(db_path, run_id):
    if db_path and run_id and Path(db_path).is_file():
        uri = 'file:' + str(Path(db_path).resolve()).replace('?', '%3f') + '?mode=ro'
        try:
            con = sqlite3.connect(uri, uri=True)
            try:
                row = con.execute('SELECT definition_json, sha256 FROM graphs WHERE run_id=?', (run_id,)).fetchone()
            finally:
                con.close()
            if row:
                def_json, sha = row
                if hashlib.sha256(def_json.encode('utf-8')).hexdigest() == sha:
                    definition = json.loads(def_json)
                    if isinstance(definition.get('diagnostics'), dict):
                        return diag_journal.validate_policy(definition['diagnostics'])
                    if definition.get('diagnostics') is None and 'diagnostics' not in definition:
                        return None
                    return None
        except Exception:
            pass
    return None


def check_access(req, action):
    diag_root = resolve_paths(req)[2]
    run_id = req.get('runId') or ''
    if req.get('operatorCli'):
        return True, 'ok'
    db_path = resolve_paths(req)[0]
    row = read_run_row(db_path, run_id)
    caller_cwd = req.get('callerCwd') or ''
    caller_real = os.path.realpath(caller_cwd) if caller_cwd else ''
    run_root = (row or {}).get('dispatch_workspace_root') or (row or {}).get('workspace_root')
    own = False
    if run_root and caller_real:
        rr = os.path.realpath(run_root)
        own = caller_real == rr or caller_real.startswith(rr + os.sep)
    grant_id = req.get('grantId')
    if own and not grant_id:
        return True, 'ok'
    ok, reason = diag_access.authorize_grant(diag_root, run_id, grant_id, action,
                                             workspace_root=caller_cwd or None)
    return ok, reason


def handle_bridge(req):
    action = req.get('bridgeAction') or req.get('view') or 'summary'
    db_path, gh, diag_root = resolve_paths(req)
    run_id = req.get('runId') or ''
    attempt_id = req.get('attemptId')
    grant_scope = req.get('scope') or 'summary'

    # Write / operator-management bridge actions (human operator CLI only).
    if action in ('grant', 'revoke', 'delete', 'sweep', 'replay', 'trace', 'transcript') and req.get('operatorCli') is not True:
        return {'status': 'denied', 'denied': True, 'error': f'Diagnostics {action} is operator-only and requires operator CLI.'}
    if action == 'grant':
        g = diag_access.create_grant(
            diag_root, run_id, scope=grant_scope,
            ttl_minutes=int(req.get('ttlMinutes') or 60),
            workspace_root=req.get('workspaceRoot') or None,
        )
        return dict(g, status='granted')
    if action == 'revoke':
        gid = req.get('grant') or req.get('grantId')
        out = diag_access.revoke_grant(diag_root, gid)
        return dict(out, status='revoked' if out.get('revoked') else 'denied')
    if action == 'delete':
        return diag_journal.delete_scope(diag_root, run_id, attempt_id=attempt_id, confirm=bool(req.get('confirm')))
    if action == 'trace':
        if not attempt_id:
            return {'status': 'refused', 'code': 'missing-arguments', 'error': 'attemptId is required for trace view.'}
        st_t, _meta_t = diag_journal.read_meta(diag_root, run_id, attempt_id)
        if st_t != 'recorded':
            return {'status': st_t, 'error': f'Attempt journal status: {st_t}.'}
        ref = req.get('traceRef') or req.get('trace')
        if not ref and req.get('submissionId'):
            ev_t = diag_summary.read_events(diag_root, run_id, attempt_id, {'limit': 1000})
            hit = next((e for e in (ev_t.get('events') or []) if (e.get('data') or {}).get('logicalSubmissionId') == req.get('submissionId')
                        and (e.get('data') or {}).get('traceRef')), None)
            ref = (hit.get('data') or {}).get('traceRef') if hit else None
        if not ref or not str(ref).startswith('trace/') or '..' in str(ref):
            return {'status': 'refused', 'code': 'trace-not-found', 'error': 'Trace reference not found for attempt.'}
        attempt_dir = Path(diag_root) / 'runs' / diag_journal.run_hash(run_id) / 'attempts' / diag_journal.attempt_hash(attempt_id)
        try:
            import hashlib
            rec = json.loads((attempt_dir / ref).read_text(encoding='utf-8'))
        except Exception:
            return {'status': 'refused', 'code': 'trace-not-found', 'error': 'Trace file unavailable.'}
        text = rec.get('text')
        if rec.get('redacted') or not isinstance(text, str):
            return {'status': 'refused', 'code': 'trace-redacted', 'error': 'Trace is redacted or non-exact; refusing excerpt.'}
        import hashlib as _hl
        if _hl.sha256(text.encode('utf-8')).hexdigest() != rec.get('originalSha256'):
            return {'status': 'refused', 'code': 'checksum-mismatch', 'error': 'Trace checksum does not match originalSha256.'}
        return {'status': 'ok', 'traceRef': ref, 'category': rec.get('category'),
                'logicalId': rec.get('logicalId') or req.get('submissionId'),
                'sha256Verified': True, 'redacted': False, 'text': text}

    if action == 'transcript':
        if not attempt_id:
            return {'status': 'refused', 'code': 'missing-arguments', 'error': 'attemptId is required for transcript view.'}
        st_tr, _meta_tr = diag_journal.read_meta(diag_root, run_id, attempt_id)
        if st_tr != 'recorded':
            return {'status': st_tr, 'error': f'Attempt journal status: {st_tr}.'}
        page_tr = diag_summary.read_events(diag_root, run_id, attempt_id, {'limit': 1000})
        evs_tr = page_tr.get('events') or []
        lines_tr = [f"{e.get('seq')} [{e.get('kind')}/{e.get('stage')}] {e.get('summary')}" for e in evs_tr]
        return {'status': 'ok', 'attemptId': attempt_id, 'count': len(lines_tr), 'lines': lines_tr,
                'note': 'Permitted local activity summary lines; private model reasoning is never recorded.'}

    if action == 'sweep':
        return diag_journal.sweep(diag_root, now_ms=req.get('nowMs'))
    if action == 'stats':
        pol = resolve_policy(db_path, run_id) if run_id else None
        return dict(diag_journal.storage_stats(diag_root, pol, run_id=(run_id or None)), status='ok', scope=('run' if run_id else 'store'))

    # Human-only fresh-VM execution replay bridge actions (never agent-accessible).
    if action in ('replay-preview', 'replay-approve', 'replay-execute'):
        if req.get('operatorCli') is not True:
            return {'status': 'denied', 'denied': True, 'error': 'Fresh-VM replay preview, approval and execution require human interactive confirmation via operator CLI.'}
        try:
            if action == 'replay-preview':
                sub = req.get('submissionId')
                if not attempt_id or not sub:
                    return {'status': 'refused', 'code': 'missing-arguments', 'error': 'attemptId and submissionId are required for replay preview.'}
                pv = diag_replay.prepare_vm_replay(diag_root, run_id, attempt_id, sub, pinned_image=req.get('pinnedImage') or None)
                return dict(pv, status='ok')
            token = req.get('previewToken') or ''
            if action == 'replay-approve':
                if req.get('interactiveConfirmed') is not True:
                    raise diag_replay.ReplayRefusal('approval-denied')
                ok = diag_replay.approve_vm_replay(diag_root, token, human_confirmed=True)
                return dict(ok, status='ok')
            res = diag_replay.execute_vm_replay(diag_root, token, boot_runner=diag_replay.default_vm_boot_runner, run_id=run_id or None)
            return dict(res, status='ok')
        except diag_replay.ReplayRefusal as exc:
            return {'status': 'refused', 'code': getattr(exc, 'code', 'refused'), 'error': str(exc)}
        except Exception as exc:
            return {'status': 'refused', 'code': 'execution-error', 'error': f'{type(exc).__name__}: {str(exc)[:300]}'}

    # Read / query bridge actions with authorization.
    access_action = {
        'summary': 'summary', 'events': 'events', 'event': 'events', 'diff': 'diff',
        'report': 'report', 'replay': 'replay', 'replay-result': 'replay-result',
    }.get(action, 'summary')
    ok, reason = check_access(req, access_action)
    if not ok:
        return {'status': 'denied', 'denied': True, 'error': reason}

    row = read_run_row(db_path, run_id)
    if action == 'replay':
        try:
            res = diag_replay.run_offline_replay(diag_root, run_id, attempt_id=attempt_id, db_path=db_path if Path(db_path).is_file() else None)
            return dict(res, status='ok')
        except Exception as exc:
            return {'status': 'unavailable', 'error': f'{type(exc).__name__}: {exc}'}
    if action == 'replay-result':
        res = diag_replay.load_replay_results(diag_root, run_id)
        return dict(res, status='ok' if res['results'] else 'never-recorded')

    query = {
        'cursor': req.get('cursor'),
        'operationId': req.get('operationId'),
        'after': (None if (isinstance(req.get('cursor'), str) and req['cursor'].startswith('offset:')) else (req.get('cursor') if req.get('cursor') is not None else _int_or_none(req.get('after')))),
        'limit': req.get('limit') or 100,
        'kinds': req.get('kinds'), 'severities': req.get('severities'), 'stages': req.get('stages'),
    }

    if action == 'summary':
        if attempt_id is not None:
            rep = diag_summary.build_attempt_summary(diag_root, run_id, attempt_id)
            return {'status': rep['status'], 'report': rep}
        rep = diag_summary.build_incident_report(diag_root, run_id, wave_revision=(resolve_revision(db_path, run_id)))
        overview = [item for s in rep['attempts'] for item in s.get('incidentOverview', [])]
        report = dict(rep, incidentOverview=overview)
        if not rep['attempts'] and rep['status'] == 'never-recorded' and row is not None:
            # Check run-level tombstone so whole-run deletion reports deleted.
            st, _m = diag_journal.attempt_status(diag_root, run_id)
            return {'status': st, 'report': report}
        return {'status': rep['status'], 'report': report}

    if action == 'events':
        ev = diag_summary.read_events(diag_root, run_id, attempt_id, query)
        events = list(ev['events'])
        complete = bool(ev.get('complete'))
        return {'status': ev['status'], 'events': events, 'nextCursor': ev['nextCursor'], 'complete': complete}

    if action == 'event':
        event_id = req.get('eventId') or req.get('id') or ''
        if not event_id:
            return {'status': 'never-recorded', 'event': None, 'events': []}
        ev = diag_summary.read_events(diag_root, run_id, attempt_id, {'limit': 1000})
        events = list(ev['events'])
        op_filter = req.get('operationId')
        if op_filter:
            events = [e for e in events if _attempt_operation_id(diag_root, run_id, e.get('attemptId')) == op_filter]
        found = next((e for e in events if e.get('id') == event_id), None)
        if found is None:
            return {'status': 'never-recorded', 'event': None, 'events': []}
        return {'status': 'ok', 'event': found, 'events': [found]}

    if action == 'report':
        rep = diag_summary.build_incident_report(diag_root, run_id, attempt_id=attempt_id)
        return dict(rep, status=rep['status'])

    if action == 'diff':
        return build_diff(diag_root, run_id, req.get('after'), req.get('submissionId'), req)

    return {'status': 'unavailable', 'error': f'unknown diagnostics view: {action}'}



def _attempt_operation_id(diag_root, run_id, attempt_id):
    if not attempt_id:
        return None
    try:
        r = diag_journal.read_meta(diag_root, run_id, attempt_id)
        meta = r[1] if isinstance(r, tuple) and len(r) > 1 else r
        return meta.get('operationId') if isinstance(meta, dict) else None
    except Exception:
        return None


def resolve_revision(db_path, run_id):
    return None


def _int_or_none(v):
    if v is None:
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def build_diff(diag_root, run_id, after_id, submission_id, req):
    import difflib
    import hashlib
    ev = diag_summary.read_events(diag_root, run_id, req.get('attemptId'), {'limit': 1000})
    events = ev['events']
    base = {'laterEvents': [], 'count': 0}
    if ev['status'] != 'recorded' or not events:
        return {'status': ev['status'], 'diffKind': 'metadata-only', **base}
    target = None
    if after_id:
        target = next((e for e in events if e['id'] == after_id), None) or next(
            (e for e in events if (e.get('data') or {}).get('logicalSubmissionId') == after_id
             and (e.get('data') or {}).get('traceRef')), None)
    if target is None and submission_id:
        target = next((e for e in events if (e.get('data') or {}).get('logicalSubmissionId') == submission_id
                       and (e.get('data') or {}).get('traceRef')), None)
    anchor_seq = target.get('seq', 0) if target else 0
    later = [e for e in events if e.get('seq', 0) > anchor_seq][:40]
    changes = [{'eventId': e['id'], 'kind': e['kind'], 'summary': e['summary']} for e in later]
    base.update({'anchorEventId': target['id'] if target else None,
                 'laterEvents': changes, 'count': len(changes)})
    orig_ev = target if (target and (target.get('data') or {}).get('traceRef')) else next(
        (e for e in reversed(events[:len(events) and max(0, next((k for k, x in enumerate(events) if target and x['id'] == target['id']), 0)) + 1])
         if (e.get('data') or {}).get('traceRef')), None)
    corr_ev = None
    if submission_id:
        corr_ev = next((e for e in events if (e.get('data') or {}).get('logicalSubmissionId') == submission_id
                        and (e.get('data') or {}).get('traceRef') and e is not orig_ev), None)
    if corr_ev is None and target is not None:
        corr_ev = next((e for e in events if e.get('seq', 0) > anchor_seq
                        and (e.get('data') or {}).get('traceRef')), None)

    def meta_info(bev):
        if not bev:
            return None
        d = bev.get('data') or {}
        return {'logicalId': d.get('logicalSubmissionId'), 'sha256': d.get('programSha256'), 'bytes': d.get('bytes')}

    om, cm = meta_info(orig_ev), meta_info(corr_ev)
    base['original'] = om
    base['corrected'] = cm
    attempt_id = req.get('attemptId') or events[0].get('attemptId')
    is_human = req.get('operatorCli') is True
    if not (is_human and orig_ev and corr_ev):
        base['diffKind'] = 'metadata-only'
        return {'status': 'recorded', **base}

    attempt_dir = Path(diag_root) / 'runs' / diag_journal.run_hash(run_id) / 'attempts' / diag_journal.attempt_hash(attempt_id)

    def exact_text(bev):
        ref = (bev.get('data') or {}).get('traceRef')
        if not ref or not str(ref).startswith('trace/') or '..' in str(ref):
            return None
        tp = attempt_dir / ref
        try:
            rec = json.loads(tp.read_text(encoding='utf-8'))
        except Exception:
            return None
        text = rec.get('text')
        if rec.get('redacted') or not isinstance(text, str):
            return None
        digest = hashlib.sha256(text.encode('utf-8')).hexdigest()
        expected = (bev.get('data') or {}).get('programSha256') or rec.get('originalSha256')
        if digest != rec.get('originalSha256') or digest != expected:
            return None
        return text

    t1 = exact_text(orig_ev)
    t2 = exact_text(corr_ev)
    if t1 is None or t2 is None:
        base['diffKind'] = 'metadata-only'
        return {'status': 'recorded', **base}
    diff_text = ''.join(difflib.unified_diff(
        t1.splitlines(True), t2.splitlines(True),
        fromfile=f"trace/{om.get('logicalId')}", tofile=f"trace/{cm.get('logicalId')}",
    ))
    truncated = False
    if len(diff_text) > 16384:
        diff_text = diff_text[:16384]
        truncated = True
    base.update({'diffKind': 'exact-source', 'textDiff': diff_text, 'truncated': truncated})
    return {'status': 'recorded', **base}

def main():
    raw = sys.stdin.read()
    try:
        req = json.loads(raw or '{}')
        out = handle_bridge(req)
    except Exception as exc:
        out = {'status': 'unavailable', 'error': f'{type(exc).__name__}: {str(exc)[:300]}'}
    sys.stdout.write(json.dumps(out))


if __name__ == '__main__':
    main()
