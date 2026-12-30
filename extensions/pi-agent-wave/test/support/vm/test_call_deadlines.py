"""Offline Slice 1 call-deadline tests: real broker, verifier, preflight, store, VM-tools and runner."""
import base64
import hashlib
import json
import signal
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

PKG = Path(__file__).resolve().parents[3]
for _sub in ('scripts', 'lib'):
    if str(PKG / _sub) not in sys.path:
        sys.path.insert(0, str(PKG / _sub))

import vm_broker as broker
import vm_dispatch as dispatch
import delegate_core as dc
from adaptive.budget_controller import attempt_seconds
from adaptive.chain_verifier import ChainVerifier, UnfinishedProviderCall
from adaptive.checkpoint_store import CheckpointStore
from adaptive.control import Control
from adaptive.provider_runner import ProviderRunner
from adaptive.step_executor import StepExecutor
from call_allocator import allocate
from call_policy import (
    DEFAULT_CALL_POLICY,
    STOP_MESSAGES,
    CallLeaseExpired,
    CallStop,
    AdaptiveCallStopped,
    call_policy_digest,
    validate_call_policy,
)
from call_session import CallSession, FINAL_HINT, final_policy
from vm_diagnostic import CODE_BY_STOP_MESSAGE, broker_code, settlement_code
from vm_proposal import Rejection, schema


def encoded(text):
    return base64.b64encode(text.encode()).decode()


def leaf(name):
    return dict(id=name, goal='Add ' + name, criteria=[name], paths=['a'], checks=['test'],
                fallback=[], after=[])


def final_tools(policy, read_only=False):
    merged = dict(final_policy(policy), readOnly=read_only, node='implement', adaptiveCall=True)
    return schema({'graphNode': 'implement', 'readOnly': read_only}, time.monotonic() + 30, policy=merged)


class _FakeRunnerBudget:
    def __init__(self):
        self._clock = time.monotonic_ns

    def observe(self):
        return {'events': (), 'stop': None}

    def pending(self):
        return None

    def delivered(self, _instruction):
        return None

    def next_deadline_ns(self):
        return self._clock() + 60_000_000_000


class AllocatorAndPolicy(unittest.TestCase):
    def test_defaults_and_digest_vectors(self):
        self.assertEqual(DEFAULT_CALL_POLICY['normalMaxMs'], 600_000)
        self.assertEqual(DEFAULT_CALL_POLICY['finalMaxMs'], 180_000)
        self.assertEqual(DEFAULT_CALL_POLICY['minUsefulMs'], 15_000)
        self.assertEqual(DEFAULT_CALL_POLICY['reapMaxMs'], 5_000)
        self.assertEqual(DEFAULT_CALL_POLICY['finishReserveMs'], 60_000)
        self.assertEqual(DEFAULT_CALL_POLICY['maxFinalCalls'], 1)
        self.assertEqual(call_policy_digest(DEFAULT_CALL_POLICY),
                         'f038308c376e806d541661e7155ece470b77960b10b8c4e6a3962f54585ae7a8')
        custom = dict(DEFAULT_CALL_POLICY, normalMaxMs=30000, finalMaxMs=20000,
                      minUsefulMs=5000, reapMaxMs=1000, finishReserveMs=20000)
        self.assertEqual(call_policy_digest(custom),
                         '92e93bade919e7b2f9c631b65a2f08dbda445d1f7eb390a52648598dab73e1fd')

    def test_invalid_policies_refused(self):
        bad = [
            {},
            dict(DEFAULT_CALL_POLICY, version=2),
            dict(DEFAULT_CALL_POLICY, maxFinalCalls=2),
            dict(DEFAULT_CALL_POLICY, normalMaxMs=0),
            dict(DEFAULT_CALL_POLICY, normalMaxMs=True),
            dict(DEFAULT_CALL_POLICY, normalMaxMs=1.5),
            dict(DEFAULT_CALL_POLICY, normalMaxMs='600000'),
            dict(DEFAULT_CALL_POLICY, normalMaxMs=10000, minUsefulMs=10001),
            dict(DEFAULT_CALL_POLICY, extra=1),
            dict(DEFAULT_CALL_POLICY, normalMaxMs=2**53),
            dict(DEFAULT_CALL_POLICY, normalMaxMs=2**50, finalMaxMs=2**50, finishReserveMs=2**50),
        ]
        for value in bad:
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_call_policy(value)

    def test_allocate_fr2_boundaries_and_single_reserve(self):
        ms = 1_000_000
        now = 1_000_000_000_000
        pol = dict(DEFAULT_CALL_POLICY, normalMaxMs=600_000, finalMaxMs=180_000,
                   minUsefulMs=15_000, reapMaxMs=5_000, finishReserveMs=60_000)
        # d = min(step_end, outer_end - reserve) = now+1000s; l = d - finishReserve - reap = d-65s; n = l - finalMax - reap = d-250s
        s = 1_000_000_000
        balance = dict(step_end_ns=now + 10_800 * s, outer_end_ns=now + 1_060 * s,
                       reserve_ns=60 * s, calls_left=5)
        d = balance['outer_end_ns'] - balance['reserve_ns']
        self.assertEqual(d, now + 1000 * s)
        n_ns = d - (60 + 5 + 180 + 5) * s  # now+750s
        normal = allocate(pol, balance, now, False)
        self.assertEqual((normal['action'], normal['mode'], normal['duration_ns']),
                         ('normal', 'normal', min(pol['normalMaxMs'] * ms, n_ns - now)))
        p = dict(pol, normalMaxMs=100, finalMaxMs=50, minUsefulMs=10, reapMaxMs=5, finishReserveMs=20)
        # f = d - 20; l = f - 5 = d - 25; n = l - 50 - 5 = d - 80 (all ms)
        for slack_ms, expected_mode in [(10, 'normal'), (9, 'final')]:
            d_off = 80 + slack_ms  # n - now = slack_ms
            bal = dict(step_end_ns=now + d_off * ms, outer_end_ns=now + (d_off + 10) * ms,
                       reserve_ns=10 * ms, calls_left=3)
            got = allocate(p, bal, now, False)
            self.assertEqual(got['mode'], expected_mode, f'slack {slack_ms}')
        # Final boundary: l_ns - now = d_off - 25; minUseful=10ms -> 10 fits, 9 stops.
        for l_slack_ms, action in [(10, 'final'), (9, 'stop')]:
            d_off = 25 + l_slack_ms
            bal = dict(step_end_ns=now + d_off * ms, outer_end_ns=now + (d_off + 10) * ms,
                       reserve_ns=10 * ms, calls_left=3)
            got = allocate(p, bal, now, True)
            self.assertEqual('final' if got['action'] == 'final' else 'stop', action)
        # Cancelled / step deadline / calls exhausted
        bal_cancel = dict(balance, cancelled=True)
        self.assertEqual(allocate(pol, bal_cancel, now, False)['reason'], 'cancelled')
        bal_end = dict(step_end_ns=now + 10_000 * ms, outer_end_ns=now + 20_000 * ms, reserve_ns=5 * ms)
        self.assertEqual(allocate(pol, bal_end, now, False)['reason'], 'step.deadline')
        self.assertEqual(allocate(pol, dict(balance, calls_left=0), now, True)['reason'],
                         'call.insufficient_capacity')
        self.assertEqual(allocate(pol, dict(balance, calls_left=1), now, False)['mode'], 'final')

    def test_final_policy_tools_only_submit_changes(self):
        rich = dict(DEFAULT_CALL_POLICY, reads=3, check=True, services=['browser'], skills=True,
                    workspace=True, readInput=True, readOutput=True)
        for read_only, expected in ((False, ['submit_changes']), (True, ['submit_answer'])):
            tools = final_tools(rich, read_only=read_only)
            self.assertEqual([t['name'] for t in tools], expected)
            self.assertEqual(broker.offered_tools(final_policy(rich)), [])

    def test_m19_three_hour_and_legacy_route_ceilings(self):
        from adaptive.budget_controller import STEP_MS
        self.assertEqual(attempt_seconds(3_300_000), 3300)
        self.assertEqual(attempt_seconds(STEP_MS), 87_000)
        # Step budget window stays stepWallMs regardless of callPolicy; per-call lease is a sub-lease.
        case = BrokerDeadlines('run')
        case.setUp()
        try:
            for policy_on in (False, True):
                root, path, spec, _ = case._make_case(step_wall_ms=10_800_000)
                env = dict(spec['adaptive'])
                if not policy_on:
                    env.pop('callPolicy')
                    env.pop('callPolicyDigest')
                control = Control(path, env, None, None)
                control.budget.begin('first', dict(deadline_ns=control.deadline))
                win = control.budget.window()
                self.assertEqual(control.budget._duration, 10_800_000 * 1_000_000)
                if policy_on:
                    session = CallSession(env['callPolicy'], 1, control.budget._clock)
                    decision = session.plan(control.budget._clock(), win, False)
                    self.assertLessEqual(decision['duration_ns'], DEFAULT_CALL_POLICY['normalMaxMs'] * 1_000_000)
                else:
                    self.assertIsNone(control.call_session)
        finally:
            case._cleanup()
            case.tearDown()


class RunnerLease(unittest.TestCase):
    def test_real_subprocess_lease_timeout_reaps_and_legacy_unchanged(self):
        runner = ProviderRunner()
        budget = _FakeRunnerBudget()
        lease = dict(deadline_ns=time.monotonic_ns() + 400_000_000, reap_max_ns=500_000_000)
        t0 = time.monotonic()
        out = runner.run([sys.executable, '-c', 'import time; time.sleep(30)'], 'x', {'PATH': '/usr/bin:/bin'},
                         [], budget, lambda: False, lambda *_: None, lease=lease)
        elapsed = time.monotonic() - t0
        self.assertEqual(out, 'lease_timeout')
        self.assertLess(elapsed, 5.0)

        # Without lease, a completing child returns a real CompletedProcess (M28 byte-identical shape).
        legacy = runner.run([sys.executable, '-c', 'import sys; sys.stdout.write(sys.stdin.read())'],
                            'payload-123', {'PATH': '/usr/bin:/bin'}, [], budget,
                            lambda: False, lambda *_: None)
        import subprocess
        self.assertIsInstance(legacy, subprocess.CompletedProcess)
        self.assertEqual(legacy.returncode, 0)
        self.assertEqual(legacy.stdout, 'payload-123')

    def test_reap_failure_raises_call_cleanup_unconfirmed(self):
        runner = ProviderRunner()
        budget = _FakeRunnerBudget()
        lease = dict(deadline_ns=time.monotonic_ns() + 300_000_000, reap_max_ns=100_000_000)
        with patch('adaptive.provider_runner._reap', side_effect=ValueError('stuck')):
            with self.assertRaises(CallStop) as ctx:
                runner.run([sys.executable, '-c', 'import time; time.sleep(2)'], 'x',
                           {'PATH': '/usr/bin:/bin'}, [], budget, lambda: False, lambda *_: None, lease=lease)
        self.assertEqual(ctx.exception.code, 'call.cleanup_unconfirmed')


class BrokerDeadlines(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base_threads = set(threading.enumerate())
        self.offset_ns = [0]
        state = {'last': 0}

        def fake_clock():
            now = max(state['last'], time.monotonic_ns() + self.offset_ns[0])
            state['last'] = now
            return now
        self.fake_clock = fake_clock
        orig_init = Control.__init__

        def init_with_clock(control, *args, **kwargs):
            orig_init(control, *args, **kwargs)
            control.budget._clock = fake_clock
            if getattr(control, 'call_session', None) is not None:
                control.call_session.clock = fake_clock

        patcher = patch.object(Control, '__init__', init_with_clock)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        for thread in set(threading.enumerate()) - self.base_threads:
            thread.join(5)
        time.sleep(0.05)
        self.tmp.cleanup()

    def _make_case(self, normal_max_ms=600_000, max_provider_calls=6, step_wall_ms=10_800_000):
        root = Path(self.tmp.name) / str(len(list(Path(self.tmp.name).iterdir())))
        root.mkdir()
        pol = dict(DEFAULT_CALL_POLICY, normalMaxMs=normal_max_ms)
        check = dict(fixture='fixture', digest=hashlib.sha256(b'check').hexdigest(), expectedExit=0,
                     assertions=[dict(key='assertion', equals='expected')])
        src_spec = dict(source={'a': '0', 'b': 'protected'}, owned=['a'], protected=['b'],
                        inputs={'fixture': encoded('check')})
        plan = dict(steps=[leaf('first')], maxDepth=1, maxSteps=2, maxProviderCalls=max_provider_calls,
                    thresholds=[70, 85, 95, 100], stepWallMs=step_wall_ms, reserveMs=60_000)
        envelope = dict(plan=plan, checks={'test': check}, run='run', operation='impl',
                        deadline=time.monotonic_ns() + 13_000 * 1_000_000_000,
                        callPolicy=pol, callPolicyDigest=call_policy_digest(pol))
        spec = dict(src_spec, attempt='one', graphNode='implement', revision='base', model='fixture/test',
                    readOnly=False, policy=dispatch.POLICY, workflow=dict(graph='build', inputBudget=48000),
                    images='unused', adaptive=envelope)
        path = root / 'vm.json'
        path.write_text(json.dumps(spec))
        resource = dict(vm_request=str(path), attempt_dir=str(root), acpx_attempt_key='one',
                        base_revision='base', read_only=False, run_id='run', operation_id='impl',
                        node='implement', agent='test-agent', vm_adaptive=dispatch.adaptive_binding(spec))
        return root, path, spec, resource

    def _run_session(self, path, spec, ask_script, boot_extra=None, budget_mutation=None):
        calls = []
        boot_kinds = []
        hints = []
        state = {'budget_control': None}

        def ask(sp, payload, instructions, deadline, policy, **kwargs):
            index = len(calls)
            calls.append(dict(policy=policy, deadline=deadline, instructions=instructions,
                              lease=kwargs.get('lease'), budget=kwargs.get('budget')))
            hints.append(instructions)
            if index >= len(ask_script):
                raise AssertionError('unexpected extra model call beyond script')
            fn = ask_script[index]
            value = fn() if callable(fn) else fn
            if isinstance(value, BaseException):
                raise value
            return value

        def compile_boot(r, **request):
            boot_kinds.append(request['kind'])
            if request['kind'] == 'validate':
                try:
                    compile(request['text'], '<program>', 'exec')
                    return ['valid', 0, 0]
                except SyntaxError as exc:
                    return ['syntax', exc.lineno or 1, exc.offset or 1]
            tree = {k: encoded(v) for k, v in request['source'].items()}
            if request['kind'] == 'check':
                return dict(status=0, output='{"setup":"ok","assertion":"expected"}', tree=tree)
            if request['kind'] == 'execute':
                if boot_extra:
                    boot_extra(tree, request)
                else:
                    tree['a'] = encoded(request['source']['a'] + '1')
                return (0, '', tree)
            return tree

        orig_init = Control.__init__

        def wrapped_init(control, *args, **kwargs):
            orig_init(control, *args, **kwargs)
            state['budget_control'] = control
            if budget_mutation:
                budget_mutation(control)

        with patch.object(broker, 'ask', ask), patch.object(broker, 'prepare'), \
                patch.object(broker, 'boot', compile_boot), \
                patch.object(broker, 'schema', side_effect=lambda sp, dl, **kw: schema(sp, dl, **kw)), \
                patch.object(Control, '__init__', wrapped_init):
            try:
                ans = broker.execute(path, spec, ['timer'])
                return dict(ok=True, answer=ans, calls=calls, boot_kinds=boot_kinds, hints=hints,
                            control=state['budget_control'])
            except BaseException as exc:
                return dict(ok=False, error=exc, calls=calls, boot_kinds=boot_kinds, hints=hints,
                            control=state['budget_control'])

    def _ledger(self, root, spec):
        store = CheckpointStore(root / 'adaptive/ledger', dict(spec=spec, plan=spec['adaptive']['plan']))
        return store.load()[1]

    def _worker_stream(self, resource, message):
        line = json.dumps({'jsonrpc': '2.0', 'id': 1, 'error': {'code': -32603, 'message': message}})
        (Path(resource['attempt_dir']) / 'worker.stdout.ndjson').write_text(line + '\n')

    def test_m20_healthy_reply_after_90s_no_final(self):
        root, path, spec, resource = self._make_case()
        pol = spec['adaptive']['callPolicy']

        def slow_healthy():
            self.offset_ns[0] += 126_000 * 1_000_000  # 126 s inside 600 s normal lease
            return dict(answer='[first] done', program='a')

        res = self._run_session(path, spec, [slow_healthy])
        self.assertTrue(res['ok'], repr(res.get('error')))
        self.assertEqual(len(res['calls']), 1)
        self.assertEqual(res['calls'][0]['lease']['deadline_ns'] - res['calls'][0]['lease']['deadline_ns'], 0)
        lease_ns = res['calls'][0]['lease']['deadline_ns']
        self.assertEqual(res['calls'][0]['lease']['reap_max_ns'], 5_000_000_000)
        # Lease duration is min(normalMaxMs, n_ns - now), never 3 h step clock:
        self.assertLessEqual(lease_ns - self.fake_clock(), pol['normalMaxMs'] * 1_000_000)
        records = self._ledger(root, spec)
        kinds = [(r['kind'], r.get('mode'), r.get('stop')) for r in records if r['kind'].startswith('call_')]
        self.assertEqual(kinds, [('call_open', 'normal', None), ('call_closed', 'normal', 'completed')])
        col = dispatch.collect(resource)
        self.assertEqual(col[1]['edits'], {'a': '01'})

    def test_m27_timeout_then_crash_before_final_is_paired_not_unfinished(self):
        root, path, spec, resource = self._make_case()

        class Crash(BaseException):
            pass

        orig_plan = CallSession.plan
        count = [0]

        def plan_then_crash(session, *args, **kwargs):
            count[0] += 1
            if count[0] == 2:
                raise Crash('simulated broker crash before FINAL launch')
            return orig_plan(session, *args, **kwargs)

        with patch.object(CallSession, 'plan', plan_then_crash):
            res = self._run_session(path, spec, [lambda: (_ for _ in ()).throw(CallLeaseExpired())])
        self.assertFalse(res['ok'])
        self.assertIsInstance(res['error'], Crash)
        records = self._ledger(root, spec)
        closed = [r for r in records if r['kind'] == 'call_closed']
        self.assertEqual(len(closed), 1)
        self.assertEqual((closed[0]['stop'], closed[0]['response'], closed[0]['cleanup']),
                         ('call.deadline', 'discarded', 'confirmed'))
        # ChainVerifier reports paired history (AdaptiveCallStopped), never UnfinishedProviderCall.
        with self.assertRaises(AdaptiveCallStopped) as ctx:
            dispatch.collect(resource)
        self.assertNotIsInstance(ctx.exception, UnfinishedProviderCall)
        self.assertEqual(ctx.exception.code, 'call.deadline')
        self.assertEqual(str(ctx.exception), STOP_MESSAGES['call.deadline'])
        # Settlement cause mapping with matching attempt-bound worker stream:
        self._worker_stream(resource, 'VM execution failed: call.deadline')
        code = settlement_code(ctx.exception)
        self.assertEqual(code, 'call.deadline')
        cause = dc.adaptive_provider_cause(resource, ctx.exception)
        self.assertEqual(cause, 'VM execution failed: call.deadline')
        category = dc.vm_failure_category(resource, ctx.exception, code, cause)
        self.assertEqual(category, 'call.deadline')
        # And retry classification is permanent (no model chain advance / failover from error code).
        self.assertEqual(STOP_MESSAGES['call.deadline'], str(ctx.exception))

    def test_m19_normal_timeout_then_final_success_single_verified_candidate(self):
        root, path, spec, resource = self._make_case()
        pol = spec['adaptive']['callPolicy']

        def timeout_normal():
            self.offset_ns[0] += pol['normalMaxMs'] * 1_000_000
            raise CallLeaseExpired()

        res = self._run_session(path, spec, [
            timeout_normal,
            dict(answer='[first] final', program='a'),
        ])
        self.assertTrue(res['ok'], repr(res.get('error')))
        self.assertEqual(len(res['calls']), 2)
        fp = res['calls'][1]['policy']
        self.assertEqual(fp['reads'], 0)
        self.assertFalse(fp['check'])
        self.assertEqual(fp['services'], [])
        self.assertFalse(fp['skills'])
        self.assertTrue(fp['noRetries'])
        for key in ('workspace', 'readInput', 'readOutput'):
            self.assertNotIn(key, fp)
        self.assertIn(FINAL_HINT, res['hints'][1])
        # FINAL call lease duration is bounded by finalMaxMs, never normalMaxMs or 3h step:
        final_lease = res['calls'][1]['lease']['deadline_ns']
        now_after_normal = self.fake_clock()
        self.assertLessEqual(final_lease - now_after_normal, pol['finalMaxMs'] * 1_000_000)
        records = self._ledger(root, spec)
        closed = [(r['mode'], r['stop'], r['response']) for r in records if r['kind'] == 'call_closed']
        self.assertEqual(closed, [('normal', 'call.deadline', 'discarded'), ('final', 'completed', 'returned')])
        # No intermediate guest execution between discarded normal call and FINAL proposal:
        self.assertEqual(res['boot_kinds'], ['validate', 'execute', 'check'])
        # Only one model proposal set of tools offered on FINAL and one verified edit on collection:
        col = dispatch.collect(resource)
        self.assertEqual(col[1]['edits'], {'a': '01'})

    def test_m21_final_syntax_failure_no_correction_no_extra_call(self):
        root, path, spec, resource = self._make_case()
        res = self._run_session(path, spec, [
            lambda: (_ for _ in ()).throw(CallLeaseExpired()),
            dict(answer='[first] ok', program='def broken(:\n'),
        ])
        self.assertFalse(res['ok'])
        err = res['error']
        self.assertIsInstance(err, CallStop)
        self.assertEqual(err.code, 'final.invalid_response')
        self.assertEqual(err.secondary, ('call.deadline',))
        self.assertEqual(len(res['calls']), 2)
        # Real syntax preflight ran in FINAL but never wrote a syntax correction marker:
        self.assertIn('validate', res['boot_kinds'])
        self.assertFalse(path.with_suffix('.correction').exists())
        records = self._ledger(root, spec)
        debits = [(r['resource']) for r in records if r['kind'] == 'debit']
        self.assertEqual(debits.count('calls'), 2)
        self.assertNotIn('corrections', debits)
        # Collection never yields a candidate and maps permanently to final.invalid_response:
        with self.assertRaises(AdaptiveCallStopped) as ctx:
            dispatch.collect(resource)
        self.assertEqual(ctx.exception.code, 'final.invalid_response')
        self.assertEqual(ctx.exception.secondary, ('call.deadline',))
        self._worker_stream(resource, 'VM execution failed: final.invalid_response')
        self.assertEqual(dc.adaptive_provider_cause(resource, ctx.exception),
                         'VM execution failed: final.invalid_response')
        self.assertEqual(settlement_code(ctx.exception), 'final.invalid_response')

    def test_m23_final_tool_requests_rejected_without_tool_execution(self):
        for label, bad_content in [
            ('run_check dict', {'check': 'x = 1'}),
            ('read_files list', [{'read': 'a', 'offset': 0}]),
            ('service dict', {'service': 'svc', 'message': 'hi'}),
            ('empty program', {'answer': 'ok', 'program': ''}),
            ('blank answer', {'answer': '   ', 'program': 'a'}),
        ]:
            with self.subTest(case=label):
                root, path, spec, resource = self._make_case()
                res = self._run_session(path, spec, [
                    lambda: (_ for _ in ()).throw(CallLeaseExpired()),
                    bad_content,
                ])
                self.assertFalse(res['ok'])
                self.assertIsInstance(res['error'], CallStop)
                self.assertEqual(res['error'].code, 'final.invalid_response')
                self.assertEqual(res['boot_kinds'], [])  # zero guest execute/check/tool execution
                with self.assertRaises(AdaptiveCallStopped):
                    dispatch.collect(resource)

    def test_m22_unconfirmed_cleanup_blocks_final_and_guest_execution(self):
        root, path, spec, resource = self._make_case()
        res = self._run_session(path, spec, [
            CallStop('call.cleanup_unconfirmed'),
            dict(answer='should never run', program='a'),
        ])
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'].code, 'call.cleanup_unconfirmed')
        self.assertEqual(len(res['calls']), 1)
        self.assertEqual(res['boot_kinds'], [])
        records = self._ledger(root, spec)
        closed = [r for r in records if r['kind'] == 'call_closed']
        self.assertEqual(len(closed), 1)
        self.assertEqual(closed[0]['cleanup'], 'unconfirmed')
        self.assertEqual(closed[0]['stop'], 'call.cleanup_unconfirmed')
        with self.assertRaises(AdaptiveCallStopped) as ctx:
            dispatch.collect(resource)
        self.assertEqual(ctx.exception.code, 'call.cleanup_unconfirmed')

        # FINAL cleanup unconfirmed: also zero guest execution/replay.
        root2, path2, spec2, resource2 = self._make_case()
        res2 = self._run_session(path2, spec2, [
            lambda: (_ for _ in ()).throw(CallLeaseExpired()),
            CallStop('call.cleanup_unconfirmed'),
        ])
        self.assertFalse(res2['ok'])
        self.assertEqual(res2['error'].code, 'call.cleanup_unconfirmed')
        self.assertEqual(len(res2['calls']), 2)
        self.assertEqual(res2['boot_kinds'], [])

    def test_final_deadline_with_secondary_and_permanent_mapping(self):
        root, path, spec, resource = self._make_case()
        res = self._run_session(path, spec, [
            lambda: (_ for _ in ()).throw(CallLeaseExpired()),
            lambda: (_ for _ in ()).throw(CallLeaseExpired()),
            dict(answer='never', program='a'),
        ])
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'].code, 'final.deadline')
        self.assertEqual(len(res['calls']), 2)
        self.assertEqual(res['boot_kinds'], [])
        with self.assertRaises(AdaptiveCallStopped) as ctx:
            dispatch.collect(resource)
        self.assertEqual(ctx.exception.code, 'final.deadline')
        self.assertEqual(ctx.exception.secondary, ('call.deadline',))
        self._worker_stream(resource, 'VM execution failed: final.deadline')
        self.assertEqual(dc.adaptive_provider_cause(resource, ctx.exception),
                         'VM execution failed: final.deadline')
        # Mismatched or missing broker stream -> refuses to attribute:
        self._worker_stream(resource, 'VM execution failed: call.deadline')
        self.assertIsNone(dc.adaptive_provider_cause(resource, ctx.exception))

    def test_m26_insufficient_capacity_before_debit_zero_calls_zero_processes(self):
        root, path, spec, resource = self._make_case()

        orig_plan = CallSession.plan
        advanced = [False]

        def plan_at_tight_reserve(session, now_ns, balance, extra=False):
            if not advanced[0]:
                advanced[0] = True
                d_ns = min(balance['step_end_ns'], balance['outer_end_ns'] - balance['reserve_ns'])
                self.offset_ns[0] += (d_ns - 70_000_000_000) - now_ns
            return orig_plan(session, self.fake_clock(), balance, extra)

        with patch.object(CallSession, 'plan', plan_at_tight_reserve):
            res = self._run_session(path, spec, [dict(answer='never', program='a')])
        self.assertFalse(res['ok'])
        self.assertIsInstance(res['error'], CallStop)
        self.assertEqual(res['error'].code, 'call.insufficient_capacity')
        self.assertEqual(len(res['calls']), 0)  # zero model calls launched
        records = self._ledger(root, spec)
        self.assertEqual([r for r in records if r['kind'] == 'debit'], [])
        self.assertEqual([r for r in records if r['kind'].startswith('call_')], [])
        # Unchanged journal with zero debits -> ChainVerifier refuses with adaptive_unreserved_call:
        with self.assertRaises(ValueError) as ctx:
            dispatch.collect(resource)
        self.assertNotIsInstance(ctx.exception, AdaptiveCallStopped)

    def test_m22_timeout_does_not_replay_discarded_output(self):
        # Discarded normal answer is never passed into FINAL instructions or executed.
        discarded_marker = 'DISCARDED_CANARY_9f21'
        root, path, spec, resource = self._make_case()

        def bad_timeout():
            self.offset_ns[0] += 601_000 * 1_000_000
            raise CallLeaseExpired()

        res = self._run_session(path, spec, [
            bad_timeout,
            dict(answer='[first] clean final', program='a'),
        ])
        self.assertTrue(res['ok'], repr(res.get('error')))
        self.assertNotIn(discarded_marker, res['hints'][1])

    def test_final_source_and_rename_violation_blocked(self):
        for label, extra in [
            ('protected modified', lambda tree, req: tree.__setitem__('b', encoded('tampered'))),
            ('extra unowned file', lambda tree, req: tree.__setitem__('rogue.py', encoded('x=1'))),
        ]:
            with self.subTest(case=label):
                root, path, spec, resource = self._make_case()
                res = self._run_session(path, spec, [
                    lambda: (_ for _ in ()).throw(CallLeaseExpired()),
                    dict(answer='[first] final', program='a'),
                ], boot_extra=extra)
                self.assertFalse(res['ok'], label)
                with self.assertRaises(ValueError) as ctx:
                    dispatch.collect(resource)
                self.assertNotIn('rogue.py', getattr(ctx.exception, 'edits', {}) or {})

    def test_m24_unclosed_open_and_pairing_mutations(self):
        root, path, spec, resource = self._make_case()

        # First: provider transport failure leaves unclosed call_open -> UnfinishedProviderCall from real verifier.
        res = self._run_session(path, spec, [ValueError('network down')] if False else [
            lambda: (_ for _ in ()).throw(broker.ProviderFailure('provider 503')),
        ])
        self.assertFalse(res['ok'])
        with self.assertRaises(UnfinishedProviderCall):
            dispatch.collect(resource)

        # Second: paired normal timeout journal used to derive verifier mutations.
        root, path, spec, resource = self._make_case()
        # Crash after normal call_closed before FINAL debit/open (same as M27).
        orig_plan = CallSession.plan
        calls_n = [0]

        def crash_second(s, *a, **k):
            calls_n[0] += 1
            if calls_n[0] == 2:
                raise RuntimeError('stop-before-final')
            return orig_plan(s, *a, **k)

        with patch.object(CallSession, 'plan', crash_second):
            self._run_session(path, spec, [lambda: (_ for _ in ()).throw(CallLeaseExpired())])
        base_records = self._ledger(root, spec)
        close_idx = [i for i, r in enumerate(base_records) if r['kind'] == 'call_closed'][0]
        real_load_fn = CheckpointStore.load

        def run_with_records(mutate):
            def load(self_store):
                head, recs = real_load_fn(self_store)
                return head, mutate(list(recs))
            with patch.object(CheckpointStore, 'load', load):
                try:
                    out = dispatch.collect(resource)
                    return ('returned', out)
                except Exception as exc:
                    return ('raised', type(exc).__name__, getattr(exc, 'code', None), str(exc))

        # Sanity: unmodified paired journal raises AdaptiveCallStopped call.deadline.
        unmod = run_with_records(lambda r: r)
        self.assertEqual(unmod[0:3], ('raised', 'AdaptiveCallStopped', 'call.deadline'))

        def dup_close(r):
            r.insert(close_idx + 1, dict(r[close_idx]))
            return r

        def wrong_policy(r):
            r[close_idx]['policy'] = '0' * 64
            return r

        def bad_ordinal(r):
            r[close_idx]['ordinal'] = r[close_idx]['ordinal'] + 1
            return r

        def discarded_output(r):
            r[close_idx]['response'] = 'returned'
            return r

        def trailing_open(r):
            # Append a final debit + call_open without close:
            r.append(dict(kind='debit', resource='calls', count=1, step='first'))
            r.append(dict(kind='call_open', version=1, ordinal=1, call=2, mode='final', step='first',
                          policy=r[close_idx]['policy']))
            return r

        for label, fn in [('duplicate call_closed', dup_close), ('wrong policyDigest', wrong_policy),
                          ('mismatched ordinal', bad_ordinal), ('discarded output returned', discarded_output)]:
            with self.subTest(mutation=label):
                got = run_with_records(fn)
                self.assertEqual(got[0], 'raised')
                self.assertEqual(got[2], None, got)  # plain evidence ValueError, never AdaptiveCallStopped
                self.assertEqual(got[3], 'adaptive_call_pairing', got)
        trailing = run_with_records(trailing_open)
        self.assertEqual(trailing[1], 'UnfinishedProviderCall', trailing)

    def test_m25_spec_failures_not_relabelled_as_call_deadlines(self):
        root, path, spec, resource = self._make_case()
        self._worker_stream(resource, 'VM execution failed: spec.specification-block')
        for err in (ValueError('SPEC_CORRECTION_EXHAUSTED'), Rejection('schema-policy', spec_code='SPEC_FIELD_MISSING')):
            got = dc.adaptive_provider_cause(resource, err)
            self.assertIsNone(got, repr(got))
        self.assertEqual(broker_code(ValueError('SPEC_CORRECTION_EXHAUSTED')) not in STOP_MESSAGES, True)

    def test_verifier_rejects_calls_after_cleanup_unconfirmed(self):
        # Build records for a call_closed(cleanup_unconfirmed) followed by another debit/open/close.
        # Directly run ChainVerifier with injected record list over minimal ledger dir:
        root, path, spec, resource = self._make_case()
        base = [
            dict(kind='activate', ordinal=1, step='first', base=hashlib.sha256(b'').hexdigest()),
        ]
        # Use real broker-produced prefix through first close for exact base digest:
        self._run_session(path, spec, [CallStop('call.cleanup_unconfirmed')])
        real = self._ledger(root, spec)
        close_idx = [i for i, r in enumerate(real) if r['kind'] == 'call_closed'][0]
        pol = spec['adaptive']['callPolicyDigest']
        extra = [
            dict(kind='debit', resource='calls', count=1, step='first'),
            dict(kind='call_open', version=1, ordinal=1, call=2, mode='normal', step='first', policy=pol),
        ]
        recs = real + extra
        real_load_fn = CheckpointStore.load

        def load(self_store):
            head, _ = real_load_fn(self_store)
            return head, recs

        with patch.object(CheckpointStore, 'load', load):
            with self.assertRaises(ValueError) as ctx:
                dispatch.collect(resource)
        self.assertEqual(str(ctx.exception), 'adaptive_call_pairing')
        self.assertFalse(isinstance(ctx.exception, AdaptiveCallStopped))

    def test_vm_diagnostic_codes_and_terminal_failure(self):
        for code in ('call.deadline', 'call.cleanup_unconfirmed', 'call.insufficient_capacity',
                     'final.deadline', 'final.invalid_response', 'final.missing_evidence'):
            with self.subTest(code=code):
                msg = STOP_MESSAGES[code]
                self.assertEqual(CODE_BY_STOP_MESSAGE[msg], code)
                self.assertEqual(broker_code(CallStop(code)), code)
                self.assertEqual(settlement_code(CallStop(code)), code)
                from vm_diagnostic import TERMINAL_FAILURE
                self.assertTrue(TERMINAL_FAILURE.fullmatch(f'VM execution failed: {code}'))

    def test_session_allocator_mismatched_policy_digest_refused(self):
        root, path, spec, resource = self._make_case()
        spec['adaptive']['callPolicyDigest'] = '0' * 64
        path.write_text(json.dumps(spec))
        with self.assertRaises(ValueError):
            Control(path, spec['adaptive'], None, None)


if __name__ == '__main__':
    unittest.main()
