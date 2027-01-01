"""Deterministic attempt and incident summaries built only from retained diagnostic events.

Every factual statement cites evidenceEventIds; inference is labelled and never overrides records.
No source program text or raw host paths appear in summaries or reports.
"""
from pathlib import Path

import diag_journal
from diag_journal import read_attempt_events

HONESTY_NOTE = (
    'Event links show temporal sequence, not proof that one event caused another; '
    'the model internal reason for a decision is not observed (reason unknown) and links do not establish causation.'
)


def read_events(diag_root, run_id, attempt_id=None, query=None):
    query = dict(query or {})
    if attempt_id is not None:
        return read_attempt_events(diag_root, run_id, attempt_id, query)
    base = Path(diag_root) / 'runs' / diag_journal.run_hash(run_id) / 'attempts'
    att_ids = []
    if base.is_dir():
        for adir in sorted(base.iterdir()):
            mp = adir / 'meta.json'
            if mp.is_file():
                import json
                try:
                    m = json.loads(mp.read_text(encoding='utf-8'))
                    if query.get('operationId') and (m.get('operationId') or '') != query['operationId']:
                        continue
                    att_ids.append(m['attemptId'])
                except Exception:
                    pass
    cursor_raw = query.get('cursor') if query.get('cursor') is not None else query.get('after')
    start_idx = 0
    per_attempt_after = None
    if isinstance(cursor_raw, str) and cursor_raw.startswith('offset:') and cursor_raw[7:].isdigit():
        start_idx = int(cursor_raw[7:])
    elif cursor_raw is not None:
        per_attempt_after = cursor_raw
    all_events = []
    any_recorded = False
    all_complete = True
    per_q = dict(query)
    per_q['limit'] = 1000
    per_q['after'] = per_attempt_after
    per_q.pop('cursor', None)
    for aid in att_ids:
        res = read_attempt_events(diag_root, run_id, aid, per_q)
        if res['status'] == 'recorded':
            any_recorded = True
            if not res.get('complete'):
                all_complete = False
            all_events.extend(res['events'])
        else:
            all_complete = False
    all_events.sort(key=lambda e: (int(e.get('at', 0)), int(e.get('seq', 0)), str(e.get('attemptId', ''))))
    limit = min(max(int(query.get('limit') or 100), 1), 1000)
    sliced = all_events[start_idx:start_idx + limit] if start_idx else all_events[:limit]
    has_more = (start_idx + len(sliced)) < len(all_events)
    cursor = f'offset:{start_idx + len(sliced)}' if (has_more and sliced) else None
    if any_recorded:
        return {'status': 'recorded', 'events': sliced, 'nextCursor': cursor, 'complete': all_complete and not has_more}
    st, _ = diag_journal.attempt_status(diag_root, run_id)
    return {'status': st, 'events': [], 'nextCursor': None, 'complete': False}


PROVENANCE_LEGEND = {
    'observed': 'Directly observed action or lifecycle record.',
    'worker-reported': 'Statement reported by the worker or model output summary.',
    'broker-confirmed': 'Effect confirmed by broker, validator or check outcome.',
    'operator': 'Operator-reported note or command.',
    'inferred': 'Inferred explanation or hypothesis, not a direct observation.',
}


def _label_for_provenance(prov):
    return {'observed': 'observed', 'worker-reported': 'worker-statement', 'broker-confirmed': 'observed',
            'operator': 'operator-report', 'inferred': 'inferred'}.get(prov, 'observed')


def _overview_provenance(e):
    p = e.get('provenance')
    k = e.get('kind')
    if p == 'inferred' or k in ('hypothesis', 'diagnosis.inferred'):
        return 'inferred'
    if e.get('actor') == 'operator' or k in ('operator.report', 'operator.note'):
        return 'operator'
    if p == 'worker-reported' or e.get('actor') in ('worker', 'model') or k in ('worker.note', 'worker.statement'):
        return 'worker-reported'
    if p == 'broker-confirmed' or k in ('tool.response', 'validator', 'check.result', 'execution.result'):
        return 'broker-confirmed'
    return 'observed'


def _collapse_turns(events):
    collapsed = []
    collapsed_turns = []
    i = 0
    n = len(events)
    while i < n:
        e0 = events[i]
        eligible = e0.get('severity') != 'error' and e0.get('kind') not in ('lifecycle.error', 'lifecycle.terminal')
        j = i + 1
        if eligible:
            while j < n and events[j].get('kind') == e0.get('kind') and events[j].get('summary') == e0.get('summary') and events[j].get('severity') != 'error':
                j += 1
        if eligible and j - i >= 3:
            group = events[i:j]
            ids = [g['id'] for g in group]
            item = {'collapsed': True, 'kind': e0.get('kind'), 'summary': e0.get('summary'), 'count': len(ids),
                    'firstEventId': ids[0], 'lastEventId': ids[-1], 'fromEventId': ids[0], 'toEventId': ids[-1], 'eventIds': ids,
                    'seqRange': [group[0].get('seq'), group[-1].get('seq')], 'provenance': 'observed'}
            collapsed.append(item)
            collapsed_turns.append(item)
            i = j
        else:
            collapsed_turns.append({'eventId': e0['id'], 'seq': e0['seq'], 'kind': e0['kind'], 'stage': e0['stage'],
                                   'summary': e0['summary'], 'outcome': _turn_outcome(e0), 'count': 1})
            i += 1
    return collapsed, collapsed_turns


def _find_events(events, predicate):
    return [e for e in events if predicate(e)]


def _turn_outcome(ev):
    kind = ev.get('kind')
    d = ev.get('data') or {}
    if kind == 'tool.response':
        return 'ok' if d.get('outcome') == 'ok' else 'tool-denied'
    if kind == 'validator':
        return 'syntax-rejected' if d.get('category') == 'syntax' else 'validated'
    if kind == 'check.result':
        return 'check-failed' if not d.get('ok') else 'check-passed'
    if kind == 'execution.result':
        return 'executed' if d.get('ok') else 'execution-failed'
    if kind == 'lifecycle.terminal':
        return d.get('state', 'terminal')
    return 'observed'


def build_attempt_summary(diag_root, run_id, attempt_id, query=None):
    status, meta = diag_journal.read_meta(diag_root, run_id, attempt_id)
    base = {
        'schema': 'wave-attempt-summary/1', 'diagnosticOnly': True, 'authority': 'none',
        'untrustedObservations': True, 'status': status,
    }
    if status != 'recorded':
        return dict(base, attempt=None, incidentOverview=[], narrative=f'Attempt journal status: {status}.',
                    rootConfusion=[], providerSilence=None, turns=[], collapsed=[], collapsedTurns=[],
                    provenanceLegend=PROVENANCE_LEGEND, correctionHistory=[], unresolvedQuestions=[
                        f'Attempt history unavailable ({status}); no causal claims can be made.'], evidenceEventIds=[])
    page = read_attempt_events(diag_root, run_id, attempt_id, query or {'limit': 1000})
    events = page.get('events') or []
    valid_ids = {e['id'] for e in events}
    overview = []
    narrative_parts = []
    root_confusions = []

    assignment = next((e for e in events if e.get('kind') == 'assignment'), None)
    model = (assignment or {}).get('data', {}).get('model') if assignment else None
    if assignment:
        overview.append({'kind': 'assignment', 'text': f'Worker assigned task using model {model or "unknown"}.',
                         'evidenceEventIds': [assignment['id']]})
        narrative_parts.append(f'Assignment issued under model {model or "unknown"}.')

    # Root confusion: tool.action -> tool.response (missing / denied / validation) -> next tool.action.
    by_id = {e['id']: e for e in events}
    for act in _find_events(events, lambda e: e.get('kind') == 'tool.action'):
        resp = next((r for r in events if r.get('kind') == 'tool.response' and (r.get('links') or {}).get('requestEventId') == act['id']), None)
        outcome = (resp.get('data') or {}).get('outcome') if resp else None
        if resp and outcome not in (None, 'ok'):
            req_path = (act.get('data') or {}).get('requestedPath')
            req_root = req_path.get('rootKind') if isinstance(req_path, dict) else 'unknown'
            sel_root = (act.get('data') or {}).get('selectedRootMode') or 'snapshot'
            reason = (resp.get('data') or {}).get('reason') or outcome
            later_actions = [a for a in events if a.get('kind') == 'tool.action' and a.get('seq', 0) > act.get('seq', 0)]
            next_a = later_actions[0] if later_actions else None
            req_path_val = (req_path.get('path') if isinstance(req_path, dict)
                            else (req_path if isinstance(req_path, str) else None))
            rc = {
                'requestedPath': req_path_val,
                'feedback': f'Read returned {outcome} ({reason}).',
                'availableLogicalRoots': {
                    'repositoryCheckout': 'Run repository snapshot keys relative to repository checkout root',
                    'vmWorkspace': 'VM guest workspace root; paths relative to guest cwd',
                    'snapshotKeys': 'Logical frozen snapshot slice keys readable via slice',
                    'mountedInputs': 'Frozen mounted inputs addressed under /inputs/<name>',
                    'modes': list((act.get('data') or {}).get('availableRootModes') or []),
                },
                'requestedRootKind': req_root, 'selectedRootMode': sel_root,
                'availableRootModes': (act.get('data') or {}).get('availableRootModes') or [],
                'resolution': outcome, 'rejectionReason': reason,
                'nextActionEventId': next_a['id'] if next_a else None,
                'resolvedViaRootMode': (next_a.get('data') or {}).get('selectedRootMode') if next_a else None,
                'eventIds': [e for e in (act['id'], resp['id'], next_a['id'] if next_a else None) if e],
            }
            root_confusions.append(rc)
            resolved_txt = (f' followed by a later tool action using {rc["resolvedViaRootMode"] or "another"} root'
                            if next_a else '; no subsequent tool action observed')
            txt = (f'Root confusion: requested {req_root} path read under selected root {sel_root} returned {outcome} '
                   f'({reason}){resolved_txt}.')
            ids = [act['id'], resp['id']] + ([next_a['id']] if next_a else [])
            overview.append({'kind': 'root-confusion', 'text': txt, 'evidenceEventIds': ids})
            narrative_parts.append(txt)

    # Tool denials not already covered by root confusion.
    covered = {eid for o in overview for eid in o['evidenceEventIds']}
    for r in _find_events(events, lambda e: e.get('kind') == 'tool.response' and (e.get('data') or {}).get('outcome') not in (None, 'ok')):
        if r['id'] in covered:
            continue
        d = r.get('data') or {}
        txt = f'Tool {d.get("tool", "unknown")} failed or was denied with outcome {d.get("outcome")} ({d.get("reason") or "no reason recorded"}).'
        overview.append({'kind': 'tool-failure', 'text': txt, 'evidenceEventIds': [r['id']]})
        narrative_parts.append(txt)

    # Outstanding provider request without a recorded response (honest silence, never liveness evidence).
    provider_silence = None
    reqs = [e for e in events if e.get('kind') == 'provider.request'
            or (e.get('kind') == 'provider' and (e.get('data') or {}).get('phase') == 'request')]
    resps = [e for e in events if e.get('kind') == 'provider.response'
             or (e.get('kind') == 'provider' and (e.get('data') or {}).get('phase') in ('response', 'complete', 'done'))]
    outstanding = None
    for rq in reqs:
        cid = (rq.get('data') or {}).get('callId')
        matched = any(r.get('seq', 0) > rq.get('seq', 0) and (
            (r.get('links') or {}).get('requestEventId') == rq['id']
            or (cid is not None and (r.get('data') or {}).get('callId') == cid)
        ) for r in resps)
        if not matched:
            outstanding = rq
    if outstanding is not None:
        end_ts = meta.get('endedAt') or (events[-1].get('at') if events else None) or outstanding.get('at') or 0
        elapsed_ms = max(0, int(end_ts) - int(outstanding.get('at') or 0))
        txt = (f'Provider request has no recorded response ({elapsed_ms} ms elapsed since request); '
               'elapsed time alone is not evidence of model state or failure cause.')
        prev_ev = next((e for e in reversed(events) if e.get('seq', 0) < outstanding.get('seq', 0)), None)
        cid_s = (outstanding.get('data') or {}).get('callId')
        provider_silence = {'outstandingRequestEventId': outstanding['id'], 'elapsedMs': elapsed_ms,
                            'requestSummary': outstanding.get('summary'), 'evidenceEventIds': [outstanding['id']],
                            'streamState': 'terminated-without-response' if meta.get('complete') else 'no-response-recorded',
                            'lastConfirmedActivity': ({'eventId': prev_ev['id'], 'kind': prev_ev.get('kind'), 'summary': prev_ev.get('summary')} if prev_ev else None),
                            'missingEvidence': [f'No provider response recorded for request {cid_s}' if cid_s else 'No provider response recorded for outstanding request']}
        overview.append({'kind': 'provider-silent', 'text': txt, 'evidenceEventIds': [outstanding['id']]})
        narrative_parts.append(txt)

    # Failed checks.
    for c in _find_events(events, lambda e: e.get('kind') == 'check.result' and not (e.get('data') or {}).get('ok')):
        d = c.get('data') or {}
        txt = f'Check failed with exit status {d.get("status")}; this intermediate failure preceded any later fix.'
        overview.append({'kind': 'check-failed', 'text': txt, 'evidenceEventIds': [c['id']]})
        narrative_parts.append(txt)

    # Validator syntax rejections and corrections.
    syntax_rejects = [e for e in events if e.get('kind') == 'validator' and (e.get('data') or {}).get('category') == 'syntax']
    corrections = [e for e in events if e.get('kind') == 'correction']
    for v in syntax_rejects:
        d = v.get('data') or {}
        diag = d.get('diagnostic') or f'Python syntax error at line {d.get("line")}, column {d.get("column")}'
        rel_corr = [c for c in corrections if (c.get('links') or {}).get('rejectedEventId') == v['id']]
        repl_val = [e for e in events if e.get('kind') == 'validator' and (e.get('links') or {}).get('replacesEventId') == v['id']]
        delivered = [c for c in rel_corr if (c.get('data') or {}).get('delivered') and (c.get('data') or {}).get('phase') in ('delivered', 'outcome')]
        stop = [c for c in rel_corr if (c.get('data') or {}).get('phase') == 'stopped' or (c.get('data') or {}).get('stopCondition')]
        if stop and not any((c.get('data') or {}).get('replacementValidation') == 'valid' for c in rel_corr):
            ids = [v['id']] + [c['id'] for c in stop]
            txt = f'Syntax rejection: {diag}; syntax rejection left unresolved ({stop[-1].get("data", {}).get("stopCondition", "stopped")}).'
            overview.append({'kind': 'syntax-unresolved', 'text': txt, 'evidenceEventIds': ids})
            narrative_parts.append(txt)
        elif delivered or repl_val:
            valid_ev = next((e for e in repl_val if (e.get('data') or {}).get('category') == 'ok'), None)
            if valid_ev is not None:
                ids = [v['id']] + ([delivered[-1]['id']] if delivered else []) + [valid_ev['id']]
                txt = f'Syntax rejection and correction: {diag}; correction delivered and replacement passed validation.'
                overview.append({'kind': 'syntax-corrected', 'text': txt, 'evidenceEventIds': ids})
                narrative_parts.append(txt)
            else:
                later_fail = next((e for e in repl_val if (e.get('data') or {}).get('category') != 'ok'), None)
                if later_fail is not None:
                    ids = [v['id']] + ([delivered[-1]['id']] if delivered else []) + [later_fail['id']]
                    txt = f'Syntax rejection: {diag}; correction delivered but replacement validation also failed syntax.'
                    overview.append({'kind': 'syntax-unresolved', 'text': txt, 'evidenceEventIds': ids})
                else:
                    ids = [v['id']] + ([delivered[-1]['id']] if delivered else [])
                    txt = f'Syntax rejection: {diag}; correction delivered, replacement validation not yet observed.'
                    overview.append({'kind': 'syntax-observed', 'text': txt, 'evidenceEventIds': ids})
                narrative_parts.append(txt)
        else:
            txt = f'Syntax rejection observed: {diag}; correction outcome not yet recorded.'
            overview.append({'kind': 'syntax-observed', 'text': txt, 'evidenceEventIds': [v['id']]})
            narrative_parts.append(txt)

    # Guest submission verification failures, corrections and exhaustion (distinct from Python syntax preflight).
    ver_rejects = [e for e in events if e.get('kind') == 'validator'
                   and (e.get('data') or {}).get('category') == 'verification'
                   and not (e.get('data') or {}).get('verificationOk', True)]
    for v in ver_rejects:
        d = v.get('data') or {}
        diag = d.get('diagnostic') or 'Submission verification failed.'
        rel_corr = [c for c in corrections if (c.get('links') or {}).get('rejectedEventId') == v['id']]
        repl_val = [e for e in events if e.get('kind') == 'validator'
                    and (e.get('links') or {}).get('replacesEventId') == v['id']
                    and (e.get('data') or {}).get('verificationOk')]
        stop = [c for c in rel_corr if (c.get('data') or {}).get('phase') == 'stopped']
        if stop:
            ids = [v['id']] + [c['id'] for c in stop]
            txt = f'Submission verification failed and exhausted: {diag}'
            overview.append({'kind': 'verification-exhausted', 'text': txt, 'evidenceEventIds': ids})
            narrative_parts.append(txt)
        elif repl_val:
            ids = [v['id'], repl_val[0]['id']]
            txt = f'Submission verification failure corrected by replacement: {diag}'
            overview.append({'kind': 'verification-corrected', 'text': txt, 'evidenceEventIds': ids})
            narrative_parts.append(txt)
        elif any((c.get('data') or {}).get('delivered') for c in rel_corr):
            delivered_ids = [c['id'] for c in rel_corr if (c.get('data') or {}).get('delivered')]
            ids = [v['id']] + delivered_ids[:1]
            txt = f'Submission verification failure feedback delivered (replacement not yet verified): {diag}'
            overview.append({'kind': 'verification-observed', 'text': txt, 'evidenceEventIds': ids})
            narrative_parts.append(txt)
        else:
            txt = f'Submission verification failure observed: {diag}'
            overview.append({'kind': 'verification-observed', 'text': txt, 'evidenceEventIds': [v['id']]})
            narrative_parts.append(txt)

    # Final state and last relevant error.
    errors = [e for e in events if e.get('severity') == 'error']
    last_error = errors[-1] if errors else None
    term = meta.get('terminalState')
    final_text = f'Final state: {term or "not yet terminated"}.'
    final_ids = []
    fin_ev = next((e for e in reversed(events) if e.get('kind') == 'lifecycle.terminal'), None)
    if fin_ev:
        final_ids.append(fin_ev['id'])
    if last_error and last_error.get('kind') != 'lifecycle.terminal':
        final_text += f' Last observed error: {last_error.get("summary", "")}'
        final_ids.append(last_error['id'])
    overview.append({'kind': 'outcome', 'text': final_text, 'evidenceEventIds': final_ids or [events[-1]['id']]} if events else None)
    covered_now = {i for o in overview for i in (o.get('evidenceEventIds') or [])}
    extra_added = 0
    for e in events:
        if extra_added >= 40:
            break
        if e['id'] in covered_now or e.get('kind') in ('lifecycle.terminal', 'assignment'):
            continue
        prov = _overview_provenance(e)
        if prov != 'observed':
            overview.append({'kind': str(e.get('kind'))[:40], 'text': e.get('summary', ''), 'evidenceEventIds': [e['id']], 'provenance': prov})
            narrative_parts.append(e.get('summary', ''))
            extra_added += 1
    overview = [o for o in overview if o is not None and all(i in valid_ids for i in o['evidenceEventIds']) and o['evidenceEventIds']]
    for o in overview:
        if 'provenance' not in o or o['provenance'] not in PROVENANCE_LEGEND:
            o['provenance'] = 'observed' if o.get('kind') in ('assignment', 'outcome', 'root-confusion') else 'broker-confirmed'
        if not o.get('label'):
            o['label'] = _label_for_provenance(o['provenance'])
    narrative_parts.append(final_text)

    turns = []
    for e in events:
        outcome = _turn_outcome(e)
        if e.get('kind') in ('tool.action', 'tool.response', 'check.result', 'validator', 'boundary', 'correction', 'execution.result', 'lifecycle.terminal', 'assignment', 'loss.gap'):
            turns.append({'eventId': e['id'], 'seq': e['seq'], 'kind': e['kind'], 'stage': e['stage'],
                          'summary': e['summary'], 'outcome': outcome})

    collapsed, collapsed_turns = _collapse_turns(events)
    stopped_corrs = [c for c in corrections if (c.get('data') or {}).get('phase') == 'stopped']
    correction_stop_class = None
    if stopped_corrs:
        correction_stop_class = (stopped_corrs[-1].get('data') or {}).get('stopClassification')
        if correction_stop_class not in ('exhausted', 'disabled', 'deadline-limited', 'unknown'):
            correction_stop_class = 'unknown'
    unresolved = [HONESTY_NOTE]
    if not meta.get('complete'):
        unresolved.append('Attempt history is incomplete or not yet terminated; later events may be missing.')
    if meta.get('truncated'):
        unresolved.append(f'Per-attempt event cap reached; {meta.get("droppedEvents", 0)} events were dropped.')

    return dict(
        base,
        attempt={
            'attemptId': attempt_id, 'runId': run_id, 'operationId': meta.get('operationId'),
            'parentAttemptId': meta.get('parentAttemptId'), 'previousAttemptId': meta.get('previousAttemptId'),
            'finalState': meta.get('terminalState') or 'running',
            'correctionStopClassification': correction_stop_class,
            'complete': bool(meta.get('complete')), 'truncated': bool(meta.get('truncated')),
            'startedAt': meta.get('startedAt'), 'endedAt': meta.get('endedAt'),
            'lastRelevantEventId': meta.get('lastRelevantEventId'),
            'lastRelevantSummary': meta.get('lastRelevantSummary'),
            'droppedEvents': meta.get('droppedEvents', 0), 'waveRevision': meta.get('waveRevision'),
        },
        incidentOverview=overview, narrative='\n'.join(narrative_parts), provenanceLegend=PROVENANCE_LEGEND,
        collapsed=collapsed, collapsedTurns=collapsed_turns,
        rootConfusion=root_confusions, providerSilence=provider_silence, turns=turns,
        correctionHistory=_correction_history(corrections),
        unresolvedQuestions=unresolved, evidenceEventIds=[e['id'] for e in events],
    )


def _correction_history(corrections):
    out = []
    for c in corrections:
        d = c.get('data') or {}
        out.append({
            'eventId': c['id'], 'reason': d.get('reason'), 'budgetBefore': d.get('budgetBefore'),
            'budgetAfter': d.get('budgetAfter'), 'delivered': d.get('delivered'),
            'responseReceived': d.get('responseReceived'), 'replacementValidation': d.get('replacementValidation'),
            'phase': d.get('phase'), 'stopCondition': d.get('stopCondition'), 'summary': c.get('summary'),
            'links': c.get('links') or {},
        })
    return out


def build_incident_report(diag_root, run_id, attempt_id=None, wave_revision=None, attempt_ids=None):
    if attempt_id is not None:
        targets = [attempt_id]
    elif attempt_ids is not None:
        targets = list(attempt_ids)
    else:
        base = Path(diag_root) / 'runs' / diag_journal.run_hash(run_id) / 'attempts'
        targets = []
        if base.is_dir():
            import json
            for adir in sorted(base.iterdir()):
                mp = adir / 'meta.json'
                if mp.is_file():
                    try:
                        targets.append(json.loads(mp.read_text(encoding='utf-8'))['attemptId'])
                    except Exception:
                        pass
    summaries = [build_attempt_summary(diag_root, run_id, a) for a in targets]
    recorded = [s for s in summaries if s['status'] == 'recorded']
    all_ids = [i for s in recorded for i in s['evidenceEventIds']]
    rev = wave_revision or next((s['attempt'].get('waveRevision') for s in recorded if s.get('attempt')), None) or 'unknown'
    turns = [dict(t, attemptId=s['attempt']['attemptId']) for s in recorded for t in s['turns']]
    corrections = [dict(c, attemptId=s['attempt']['attemptId']) for s in recorded for c in s['correctionHistory']]
    missing = []
    for s in summaries:
        if s['status'] != 'recorded':
            missing.append(f'Attempt history status: {s["status"]}.')
    for s in recorded:
        missing.extend(s['unresolvedQuestions'])
    failure_summary = None
    failed = [s for s in recorded if s['attempt']['finalState'] not in ('completed', 'running')]
    if failed:
        f0 = failed[-1]
        failure_summary = {
            'state': f0['attempt']['finalState'], 'attemptId': f0['attempt']['attemptId'],
            'lastRelevantEventId': f0['attempt']['lastRelevantEventId'],
            'lastRelevantSummary': f0['attempt']['lastRelevantSummary'],
        }
    statuses = [s['status'] for s in summaries]
    status = 'recorded' if recorded else (statuses[0] if statuses else 'never-recorded')
    first_divergence = None
    by_lid = {}
    all_recs = []
    for aid in targets:
        pr = read_attempt_events(diag_root, run_id, aid, {'limit': 1000})
        if pr['status'] == 'recorded':
            all_recs.extend(pr['events'])
    all_recs.sort(key=lambda e: (int(e.get('at', 0)), int(e.get('seq', 0)), str(e.get('attemptId', ''))))
    for e in all_recs:
        d = e.get('data') or {}
        lid = d.get('logicalSubmissionId')
        psha = d.get('programSha256')
        if lid and psha and e.get('stage') != 'validator':
            if lid not in by_lid:
                by_lid[lid] = (psha, e['id'])
            elif psha != by_lid[lid][0] and first_divergence is None:
                first_divergence = {'kind': 'boundary-hash-difference', 'logicalSubmissionId': lid,
                                    'firstEventId': by_lid[lid][1], 'changedEventId': e['id'],
                                    'expectedSha256': by_lid[lid][0], 'observedSha256': psha}
    try:
        import diag_replay as _dr
        replay_results = _dr.load_replay_results(diag_root, run_id).get('results', [])
    except Exception:
        replay_results = []
    return {
        'schema': 'wave-incident-report/1', 'version': 1, 'diagnosticOnly': True, 'authority': 'none',
        'untrustedObservations': True, 'status': status, 'wave': {'buildRevision': rev},
        'runId': run_id, 'attemptIds': targets, 'attempts': summaries,
        'turns': turns, 'correctionHistory': corrections,
        'firstVerifiedDivergence': first_divergence, 'replayResults': replay_results, 'rootConfusion': [rc for s in recorded for rc in s['rootConfusion']],
        'terminalFailure': failure_summary, 'unavailableOrMissingData': missing,
        'evidenceReferences': {
            'totalEvents': len(all_ids), 'eventIds': all_ids[:500], 'attemptIds': targets,
            'queryHint': 'Read full retained events through delegate_graph op=diagnostics view=events or wave-diagnostics.ts logs.',
        },
        'honestyNote': HONESTY_NOTE,
    }
