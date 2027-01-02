"""Live diagnostic observation emitter for VM broker and supervisor lifecycle.

Observation only: every method swallows failures and never raises into worker,
proposal, validation or settlement logic. Never emits source text into summary
events; source lives only in redacted private traces linked by traceRef.
"""
import fcntl
import hashlib
import json
import os
import sys
import re
import sqlite3
from pathlib import Path

import diag_journal
import diag_redact

_POLICY_KEYS = ('summary', 'privateTraces', 'summaryRetentionDays', 'traceRetentionDays',
                'maxTotalBytes', 'maxAttemptSummaryBytes', 'maxAttemptTraceBytes')
_LINE_RE = re.compile(r'line (\d+), column (\d+)')


def graph_db_path():
    override = os.environ.get('DELEGATE_GRAPH_DB', '').strip()
    return Path(override) if override else Path.home() / '.local' / 'share' / 'delegate-graph' / 'delegate-graph.db'


def root_kind(path):
    text = str(path or '')
    if text.startswith('/workspace/') or text.startswith('work/'):
        return 'workspace'
    if text.startswith('/inputs/'):
        return 'inputs'
    if text.startswith('/'):
        return 'absolute-other'
    return 'relative'


def prepare_spec_diag(resource, config):
    """Build spec['diag'] from the run's frozen diagnostics policy, or None."""
    run_id = resource.get('run_id')
    operation_id = resource.get('operation_id')
    attempt_id = resource.get('acpx_attempt_key') or resource.get('attempt_key')
    if not run_id or not attempt_id:
        return None
    db = graph_db_path()
    if not db.is_file():
        return None
    try:
        con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
        try:
            row = con.execute('SELECT definition_json, sha256 FROM graphs WHERE run_id = ?', (str(run_id),)).fetchone()
        finally:
            con.close()
    except Exception:
        return None
    if not row:
        return None
    try:
        if len(row) >= 2 and row[1] and hashlib.sha256(str(row[0]).encode('utf-8')).hexdigest() != row[1]:
            return None
        definition = json.loads(row[0])
    except Exception:
        return None
    frozen = definition.get('diagnostics')
    if not isinstance(frozen, dict) or frozen.get('summary') is False:
        return None
    policy = {k: frozen[k] for k in _POLICY_KEYS if k in frozen}
    pol = diag_journal.validate_policy(policy)
    if str(config.get('node') or '') == 'review' or bool(resource.get('read_only') and config.get('node') == 'review'):
        pol['privateTraces'] = False
    diag_root = str(db.parent / 'diagnostics')
    diag_journal.write_policy(diag_root, str(run_id), pol)
    return {
        'diagnosticsDir': diag_root,
        'runId': str(run_id),
        'operationId': str(operation_id or ''),
        'attemptId': str(attempt_id),
        'graphNode': str(config.get('node') or ''),
        'parentAttemptId': resource.get('parentAttemptId') or resource.get('parent_attempt_id') or config.get('parentAttemptId') or None,
        'previousAttemptId': resource.get('previousAttemptId') or resource.get('previous_attempt_key') or resource.get('previous_attempt_id') or config.get('previousAttemptId') or None,
        'adapter': resource.get('adapter') or config.get('adapter'),
        'model': resource.get('model') or config.get('model'),
        'policy': pol,
    }


class BrokerDiag:
    """Per-attempt live journal emitter used by the broker loop."""

    def __init__(self, diag_cfg, policy=None):
        self.cfg = {
            'diagnosticsDir': diag_cfg['diagnosticsDir'],
            'runId': diag_cfg['runId'],
            'operationId': diag_cfg.get('operationId', ''),
            'attemptId': diag_cfg['attemptId'],
            'graphNode': diag_cfg.get('graphNode'),
            'parentAttemptId': diag_cfg.get('parentAttemptId') or None,
            'previousAttemptId': diag_cfg.get('previousAttemptId') or None,
            'origin': 'broker',
            'adapter': diag_cfg.get('adapter'),
            'model': diag_cfg.get('model'),
        }
        self._seen_fields = set()
        self._seen_validations = set()
        self.policy = policy or diag_cfg.get('policy')
        self.writer = diag_journal.JournalWriter(self.cfg, policy=self.policy)
        self.last_failed_validator = {}
        self.last_failed_verification = {}
        self._last_traces = {}
        self._boundary_ids = {}
        self.tool_requests = []
        self._last_proposal_event_id = None
        self._provider_seq = 0
        self.closed = False

    @classmethod
    def from_spec(cls, spec):
        d = spec.get('diag')
        if not isinstance(d, dict) or not d.get('summary', True) or d.get('policy', {}).get('summary') is False:
            return None
        try:
            return cls(d, policy=d.get('policy'))
        except Exception:
            return None

    def start(self, spec):
        self.cfg['model'] = spec.get('model') or self.cfg.get('model')
        self.cfg['adapter'] = spec.get('adapter') or spec.get('providerAdapter') or self.cfg.get('adapter')
        # Cross-process flock deduplicates restarts of the broker on the same attempt.
        try:
            diag_root = Path(self.cfg['diagnosticsDir'])
            lock_dir = diag_root / '.locks'
            lock_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            lid = hashlib.sha256(self.cfg['attemptId'].encode('utf-8')).hexdigest()
            fd = os.open(str(lock_dir / f'{lid}.lock'), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                ep = diag_journal._attempt_dir(str(diag_root), self.cfg['runId'], self.cfg['attemptId']) / 'events.jsonl'
                if ep.is_file():
                    for raw in ep.read_bytes().splitlines()[:200]:
                        if b'"assignment"' not in raw:
                            continue
                        try:
                            if json.loads(raw.decode('utf-8')).get('kind') == 'assignment':
                                return
                        except Exception:
                            continue
                self.writer.emit('assignment', stage='assignment', actor='broker',
                                 summary=f"Worker assigned {spec.get('graphNode') or 'task'} using model {spec.get('model')}.",
                                 data={'model': spec.get('model'), 'graphNode': spec.get('graphNode'),
                                       'owned': list(spec.get('owned') or [])[:32]})
            finally:
                os.close(fd)
        except Exception:
            pass

    def boundary(self, field, text):
        sha = hashlib.sha256(text.encode('utf-8')).hexdigest()
        lid = sha[:16]
        tref = None
        try:
            tref = self.writer.put_trace(f'program:{lid}', 'program', text)
        except Exception:
            tref = None
        role = 'replacement' if field in self._seen_validations else 'original'
        data = {'logicalSubmissionId': lid, 'programKind': str(field), 'programSha256': sha,
                'bytes': len(text.encode('utf-8')), 'physicalNewlines': text.count('\n'),
                'literalNewlines': text.count('\\n'), 'adapter': self.cfg.get('adapter'),
                'model': self.cfg.get('model'), 'submissionRole': role}
        if tref:
            data['traceRef'] = tref
            self._last_traces[lid] = tref
        ev = self.writer.emit('boundary', stage='boundary', actor='broker',
                              summary=f'Submission boundary for {field} ({sha[:12]}).',
                              data=data,
                              links={'proposalEventId': self._last_proposal_event_id} if self._last_proposal_event_id else {})
        bid = (ev or {}).get('id')
        if bid:
            self._boundary_ids[lid] = bid
        return lid, sha, tref, bid

    def validation(self, field, text, issue, will_correct=True, budget_before=None, budget_after=None, stop_class=None):
        try:
            role = 'replacement' if field in self._seen_validations else 'original'
            self._seen_validations.add(field)
            lid, sha, tref, bid = self.boundary(field, text)
            line = col = None
            if issue:
                m = _LINE_RE.search(issue)
                if m:
                    line, col = int(m.group(1)), int(m.group(2))
            links = {}
            if bid:
                links['boundaryEventId'] = bid
            prev_failed = self.last_failed_validator.get(field)
            prev_val = getattr(self, '_prev_validator', {}).get(field)
            if prev_val:
                links['replacesEventId'] = prev_val
            data = {'logicalSubmissionId': lid, 'programSha256': sha, 'programKind': str(field),
                    'category': 'syntax' if issue else 'ok', 'line': line, 'column': col,
                    'diagnostic': issue, 'field': str(field), 'targetLanguage': 'python',
                    'checkerVersion': f'python-{sys.version_info[0]}.{sys.version_info[1]}',
                    'submissionRole': role, 'model': self.cfg.get('model')}
            if tref:
                data['traceRef'] = tref
            ev = self.writer.emit('validator', stage='validation', actor='validator',
                                  severity='error' if issue else 'info',
                                  summary=issue or f'{field} validated cleanly.',
                                  data=data, links=links)
            vid = (ev or {}).get('id')
            if vid:
                if not hasattr(self, '_prev_validator'):
                    self._prev_validator = {}
                self._prev_validator[field] = vid
            if issue:
                if will_correct:
                    self.last_failed_validator[field] = vid
                    self.writer.emit('correction', stage='validation', actor='broker',
                                     summary='Syntax correction requested and delivered to model.',
                                     data={'reason': 'syntax', 'phase': 'delivered', 'delivered': True,
                                           'budgetBefore': budget_before, 'budgetAfter': budget_after,
                                           'feedbackDelivered': True, 'responseReceived': False},
                                     links={'rejectedEventId': vid} if vid else {})
                else:
                    self.writer.emit('correction', stage='validation', actor='broker', severity='warn',
                                     summary='Syntax rejection left unresolved; correction budget stopped.',
                                     data={'reason': 'syntax', 'phase': 'stopped', 'delivered': False,
                                           'budgetBefore': budget_before, 'budgetAfter': budget_after,
                                           'feedbackDelivered': False, 'responseReceived': False,
                                           'submissionRole': 'finally-rejected', 'stopClassification': stop_class if stop_class in ('exhausted', 'disabled', 'deadline-limited', 'unknown') else 'unknown',
                                           'stopCondition': 'source syntax rejected'},
                                     links={'rejectedEventId': vid} if vid else {})
            elif prev_failed:
                self.last_failed_validator.pop(field, None)
                self.writer.emit('correction', stage='validation', actor='broker',
                                 summary='Replacement source passed validation.',
                                 data={'reason': 'syntax', 'phase': 'outcome', 'delivered': True,
                                       'budgetBefore': budget_before, 'budgetAfter': budget_after,
                                       'feedbackDelivered': True, 'responseReceived': True,
                                       'submissionRole': 'replacement',
                                       'replacementValidation': 'valid'},
                                 links={'rejectedEventId': prev_failed})
        except Exception:
            pass

    def spec_recovery(self, *, stage, reason, disposition, limit=None, actual=None, remaining=None, outcome=None, partitions=0):
        """FR-6 observational record for specification capacity recovery. Never blocks control flow or logs raw text."""
        try:
            allowed = ('not-eligible', 'no-budget', 'claimed', 'corrected', 'exhausted', 'uncertain')
            disp = disposition if disposition in allowed else 'uncertain'
            reason_clean = re.sub(r'[^a-zA-Z0-9_.:-]', '', str(reason or ''))[:48] or 'unknown'
            stage_clean = re.sub(r'[^a-zA-Z0-9_.:-]', '', str(stage or ''))[:32] or 'recovery'
            outcome_clean = (re.sub(r'[^a-zA-Z0-9_.:-]', '', str(outcome or ''))[:32] or None) if outcome is not None else None

            def _num(v):
                return v if type(v) is int and 0 <= v <= 9007199254740991 else None

            rem = remaining if isinstance(remaining, dict) else {}
            rem_clean = {
                'remainingMs': _num(rem.get('remainingMs')),
                'remainingCalls': _num(rem.get('remainingCalls')),
                'requestBytesRemaining': (_num(rem.get('requestBytesRemaining')) if type(rem.get('requestBytesRemaining')) is int else 'unknown'),
                'tokens': 'unknown',
            }
            part = _num(partitions) or 0
            data = {
                'category': 'spec_recovery', 'specRecoveryVersion': 1, 'phase': stage_clean, 'reason': reason_clean,
                'disposition': disp, 'limit': _num(limit), 'actual': _num(actual), 'remaining': rem_clean,
                'outcome': outcome_clean, 'partitions': min(part, 128), 'model': self.cfg.get('model'),
            }
            summary = f'Spec recovery [{stage_clean}]: {disp} ({reason_clean})' + (f'; {part} partition children' if part else '')
            op_id = self.cfg.get('operationId')
            links = {'operationId': op_id} if isinstance(op_id, str) and op_id else {}
            self.writer.emit('spec_recovery', stage='spec-recovery', actor='broker',
                             severity='info' if disp in ('claimed', 'corrected') else 'warn', summary=summary, data=data, links=links)
        except Exception:
            pass

    def verification(self, field, text, ok, feedback, will_correct=True, budget_before=None, budget_after=None, stop_class=None):
        # Records guest submission-verification outcome without altering verdicts or control flow.
        try:
            sha = hashlib.sha256(str(text).encode('utf-8')).hexdigest()
            lid = sha[:16]
            tref = self._last_traces.get(lid)
            bid = self._boundary_ids.get(lid)
            prev_failed = self.last_failed_verification.get(field)
            clean_fb = diag_redact.redact_text(diag_redact.strip_controls(str(feedback or '')))[:200]
            diag_text = 'Submission verification passed.' if ok else f'Submission verification failed: {clean_fb or "checks reported failure"}'
            links = {}
            if bid:
                links['boundaryEventId'] = bid
            if prev_failed:
                links['replacesEventId'] = prev_failed
            vrole = 'replacement' if field in self._seen_fields else 'original'
            self._seen_fields.add(field)
            data = {'logicalSubmissionId': lid, 'programSha256': sha, 'programKind': str(field),
                    'category': 'verification', 'verificationOk': bool(ok), 'diagnostic': diag_text,
                    'field': str(field), 'targetLanguage': 'python',
                    'checkerVersion': f'python-{sys.version_info[0]}.{sys.version_info[1]}',
                    'submissionRole': vrole, 'model': self.cfg.get('model')}
            if tref:
                data['traceRef'] = tref
            ev = self.writer.emit('validator', stage='validation', actor='validator',
                                  severity='info' if ok else 'error',
                                  summary=diag_text, data=data, links=links)
            vid = (ev or {}).get('id')
            if not ok:
                if will_correct:
                    self.last_failed_verification[field] = vid
                    self.writer.emit('correction', stage='validation', actor='broker',
                                     summary='Verification failure feedback delivered to model.',
                                     data={'reason': 'verification', 'phase': 'delivered', 'delivered': True,
                                           'budgetBefore': budget_before, 'budgetAfter': budget_after,
                                           'feedbackDelivered': True, 'responseReceived': False},
                                     links={'rejectedEventId': vid} if vid else {})
                else:
                    self.last_failed_verification.pop(field, None)
                    self.writer.emit('correction', stage='validation', actor='broker', severity='warn',
                                     summary='Verification failure left unresolved; submission budget exhausted.',
                                     data={'reason': 'verification', 'phase': 'stopped', 'delivered': False,
                                           'budgetBefore': budget_before, 'budgetAfter': budget_after,
                                           'feedbackDelivered': False, 'responseReceived': False,
                                           'submissionRole': 'finally-rejected', 'stopClassification': stop_class if stop_class in ('exhausted', 'disabled', 'deadline-limited', 'unknown') else 'unknown',
                                           'stopCondition': 'submission.verification-exhausted'},
                                     links={'rejectedEventId': vid} if vid else {})
            elif prev_failed:
                self.last_failed_verification.pop(field, None)
                self.writer.emit('correction', stage='validation', actor='broker',
                                 summary='Replacement program passed submission verification.',
                                 data={'reason': 'verification', 'phase': 'outcome', 'delivered': True,
                                       'budgetBefore': budget_before, 'budgetAfter': budget_after,
                                       'feedbackDelivered': True, 'responseReceived': True,
                                       'submissionRole': 'replacement',
                                       'replacementValidation': 'valid'},
                                 links={'rejectedEventId': prev_failed})
        except Exception:
            pass

    @staticmethod
    def _has_visible_text(message):
        if not isinstance(message, dict):
            return False
        content = message.get('content')
        if not isinstance(content, list):
            return False
        return any(isinstance(b, dict) and b.get('type') == 'text'
                   and isinstance(b.get('text'), str) and bool(b['text'].strip()) for b in content)

    def provider_request(self, *, model=None, adapter=None, native=False, payload_bytes=0, call_id=None):
        try:
            self._provider_seq += 1
            cid = call_id or f"pc-{hashlib.sha256(self.cfg['attemptId'].encode()).hexdigest()[:8]}-{self._provider_seq}"
            ev = self.writer.emit('provider.request', stage='provider', actor='broker',
                                  summary=f'Model provider request sent to {model or self.cfg.get("model")} (call {cid}).',
                                  data={'callId': cid, 'model': model or self.cfg.get('model'),
                                        'adapter': adapter or self.cfg.get('adapter'),
                                        'native': bool(native), 'payloadBytes': int(payload_bytes or 0)})
            return cid, (ev or {}).get('id')
        except Exception:
            return call_id, None

    def provider_response(self, request_event_id, *, call_id=None, outcome='proposal', decode_ok=None,
                          decode_reason=None, has_visible_text=None, stop_reason=None, response_bytes=0, duration_ms=None):
        try:
            return self.writer.emit(
                'provider.response', stage='provider', actor='broker',
                severity='info' if outcome in ('proposal', 'ok') else 'warn',
                summary=f'Provider response {outcome} (call {call_id or "unknown"}).',
                data={'callId': call_id, 'outcome': str(outcome)[:32], 'decodeOk': decode_ok,
                      'decodeReason': decode_reason if decode_reason is None else str(decode_reason)[:80],
                      'hasVisibleText': has_visible_text, 'stopReason': stop_reason,
                      'responseBytes': int(response_bytes or 0),
                      'durationMs': int(duration_ms) if duration_ms is not None else None},
                links={'requestEventId': request_event_id} if request_event_id else {})
        except Exception:
            return None

    @staticmethod
    def _proposal_name(message):
        try:
            blocks = [b for b in (message.get('content') or []) if isinstance(b, dict) and b.get('type') != 'thinking']
            for b in blocks:
                if b.get('type') == 'toolCall' and isinstance(b.get('name'), str):
                    return b['name']
            if len(blocks) == 1 and blocks[0].get('type') == 'text' and isinstance(blocks[0].get('text'), str):
                obj = json.loads(blocks[0]['text'].strip())
                if isinstance(obj, dict) and isinstance(obj.get('name'), str):
                    return obj['name']
        except Exception:
            pass
        return None

    def response_decoded(self, message, ok, decoded=None, error=None, policy=None, native=False):
        try:
            msg_ser = json.dumps(message, ensure_ascii=False, sort_keys=True, allow_nan=False, default=str)
            msg_sha = hashlib.sha256(msg_ser.encode('utf-8')).hexdigest()
            lid = msg_sha[:16]
            bundle = json.dumps({'message': message, 'policy': policy if isinstance(policy, dict) else {},
                                 'native': bool(native)}, ensure_ascii=False, sort_keys=True, allow_nan=False, default=str)
            tref = None
            try:
                tref = self.writer.put_trace(f'response:{lid}', 'response', bundle)
            except Exception:
                tref = None
            decoded_sha = None
            if ok and isinstance(decoded, (dict, list)):
                decoded_sha = hashlib.sha256(json.dumps(decoded, ensure_ascii=False, sort_keys=True, allow_nan=False).encode('utf-8')).hexdigest()
            name = self._proposal_name(message)
            reason = None if ok else (getattr(error, 'reason', None) or 'validator-failure')
            data = {'logicalResponseId': lid, 'responseSha256': msg_sha, 'responseBytes': len(msg_ser.encode('utf-8')),
                    'decodeOk': bool(ok), 'decodeReason': reason, 'proposalName': name,
                    'decodedSha256': decoded_sha, 'stopReason': message.get('stopReason') if isinstance(message, dict) else None,
                    'hasVisibleText': self._has_visible_text(message), 'native': bool(native)}
            if tref:
                data['responseTraceRef'] = tref
            summary = (f'Model response decoded into proposal {name}.' if ok and name
                       else ('Model response decoded.' if ok else f'Model response decode rejected ({reason}).'))
            ev = self.writer.emit('proposal', stage='proposal', actor='broker',
                                  severity='info' if ok else 'warn', summary=summary, data=data)
            self._last_proposal_event_id = (ev or {}).get('id')
            return ev
        except Exception:
            return None

    def read_batch(self, content, outcome, reason=None):
        try:
            items = content if isinstance(content, list) else []
            for item in items[:16]:
                path = item.get('read') if isinstance(item, dict) else None
                raw_p = str(path or '')
                safe_p = diag_redact.strip_controls(raw_p)[:160] if (raw_p and (not raw_p.startswith('/') or raw_p.startswith('/inputs/'))) else ''
                rp = {'rootKind': root_kind(path)}
                if safe_p:
                    rp['path'] = safe_p
                label = f' {safe_p}' if safe_p else ''
                act = self.writer.emit('tool.action', stage='read', actor='broker',
                                       summary=f'Snapshot slice{label} requested under {root_kind(path)} root.',
                                       data={'tool': 'slice',
                                             'requestedPath': rp,
                                             'selectedRootMode': 'workspace',
                                             'availableRootModes': ['workspace']})
                aid = (act or {}).get('id')
                resp_data = {'tool': 'slice', 'outcome': outcome}
                if reason:
                    resp_data['reason'] = str(reason)[:80]
                self.writer.emit('tool.response', stage='read', actor='broker',
                                 severity='warn' if outcome != 'ok' else 'info',
                                 summary=f'Slice read {outcome}' + (f' ({reason}).' if reason else '.'),
                                 data=resp_data, links={'requestEventId': aid} if aid else {})
                if aid:
                    self.tool_requests.append(aid)
        except Exception:
            pass

    def check_result(self, program, status, observation=None):
        try:
            ok = type(status) is int and status == 0
            out_text = ''
            if isinstance(observation, dict):
                out_text = str(observation.get('output') or '')
            self.writer.emit('check.result', stage='check', actor='broker',
                             severity='warn' if not ok else 'info',
                             summary=f'Guest check exited with status {status}.',
                             data={'ok': ok, 'status': status if type(status) is int else -1,
                                   'programSha256': hashlib.sha256(str(program).encode()).hexdigest(),
                                   'outputSha256': hashlib.sha256(out_text.encode()).hexdigest(), 'submissionRole': 'previously-executed'})
        except Exception:
            pass

    def terminal_error(self, code, summary):
        try:
            self.writer.emit('lifecycle.error', stage='lifecycle', actor='broker', severity='error',
                             summary=f'{summary} ({code}).', data={'errorCode': str(code)[:80]})
        except Exception:
            pass


def supervisor_event(resource, kind, summary, data=None, severity='info', terminal_state=None, origin='supervisor'):
    """Emit a supervisor lifecycle observation for a VM attempt. Never raises."""
    try:
        diag_root = str(graph_db_path().parent / 'diagnostics')
        run_id = str(resource.get('run_id') or '')
        attempt_id = str(resource.get('acpx_attempt_key') or resource.get('attempt_key') or '')
        if not run_id or not attempt_id or not resource.get('vm_request'):
            return None
        pol = diag_journal.read_policy(diag_root, run_id)
        if not pol.get('summary'):
            return None
        cfg = {'diagnosticsDir': diag_root, 'runId': run_id,
               'operationId': str(resource.get('operation_id') or ''),
               'attemptId': attempt_id, 'origin': origin}
        w = diag_journal.JournalWriter(cfg, policy=pol)
        return w.emit(kind, stage='lifecycle', actor='supervisor', summary=summary,
                      data=data or {}, severity=severity, terminal_state=terminal_state)
    except Exception:
        return None
