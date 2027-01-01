"""Offline unit and pinned-guest tests for ordinary implement submission verification (D2/D3)."""
import base64
import hashlib
import json
import os
import sys
import tempfile
import unittest
from contextlib import ExitStack, nullcontext
from pathlib import Path
from unittest.mock import patch
from contextlib import ExitStack

SCRIPTS = Path(__file__).resolve().parents[3] / 'scripts'
sys.path.insert(0, str(SCRIPTS))


def b64(text):
    return base64.b64encode(text.encode()).decode()


def sha256(text):
    return hashlib.sha256(text.encode()).hexdigest()


def make_submission(program='from pathlib import Path\nPath("pkg/calc.py").write_text("x = 1\\n")\n', output='ok\n', checks=None):
    if checks is None:
        cmd = 'python3 -B -m py_compile pkg/calc.py'
        checks = [{'kind': 'py_compile', 'command': cmd, 'commandSha256': sha256(cmd), 'status': 0, 'output': '', 'outputSha256': sha256('')}]
    return {'program': program, 'programSha256': sha256(program), 'status': 0, 'output': output, 'outputSha256': sha256(output), 'checks': checks}


class SubmissionVerificationUnit(unittest.TestCase):
    def test_deliverable_commands_derivation(self):
        import vm_broker as broker
        self.assertTrue(hasattr(broker, 'deliverable_commands'), 'vm_broker.deliverable_commands helper must exist')
        spec = {'owned': ['pkg', 'scripts/test_runner.py']}
        tree = {
            'pkg': None,
            'pkg/__init__.py': b64(''),
            'pkg/calc.py': b64('def add(a, b):\n    return a + b\n'),
            'pkg/test_calc.py': b64('import unittest\n'),
            'scripts/test_runner.py': b64('import unittest\n'),
            'outside/secret.py': b64('import unittest\n'),
            'pkg/notes.txt': b64('not python\n'),
        }
        commands = broker.deliverable_commands(spec, tree)
        kinds = [kind for kind, _ in commands]
        self.assertLessEqual(len(commands), 3)
        self.assertIn('py_compile', kinds)
        py_cmd = next(cmd for kind, cmd in commands if kind == 'py_compile')
        self.assertIn('pkg/calc.py', py_cmd)
        self.assertIn('pkg/test_calc.py', py_cmd)
        self.assertNotIn('outside/secret.py', py_cmd)
        self.assertNotIn('notes.txt', py_cmd)
        for kind, cmd in commands:
            self.assertIn(kind, ('py_compile', 'unittest'))
            self.assertGreater(len(cmd.encode()), 0)
            self.assertLessEqual(len(cmd.encode()), 2048)
        joined = '\n'.join(cmd for kind, cmd in commands if kind == 'unittest')
        self.assertIn('pkg.test_calc', joined)  # package module via unittest -m
        self.assertIn('scripts/test_runner.py', joined)  # non-package dir fallback script

    def test_submission_proof_validation(self):
        from vm_dispatch import submission_proof
        good = make_submission()
        self.assertEqual(submission_proof(good), good)
        bads = []
        b1 = json.loads(json.dumps(good)); b1['extra'] = 1; bads.append(b1)
        b2 = json.loads(json.dumps(good)); b2['programSha256'] = '0' * 64; bads.append(b2)
        b3 = json.loads(json.dumps(good)); b3['status'] = 1; bads.append(b3)
        b4 = json.loads(json.dumps(good)); b4['output'] = 'a\0b'; b4['outputSha256'] = sha256(b4['output']); bads.append(b4)
        b5 = json.loads(json.dumps(good)); b5['output'] = 'x' * 4097; b5['outputSha256'] = sha256(b5['output']); bads.append(b5)
        b6 = json.loads(json.dumps(good)); b6['checks'][0]['status'] = 2; bads.append(b6)
        b7 = json.loads(json.dumps(good)); b7['checks'][0]['commandSha256'] = '0' * 64; bads.append(b7)
        b8 = json.loads(json.dumps(good)); b8['checks'] = [json.loads(json.dumps(good['checks'][0])) for _ in range(5)]; bads.append(b8)
        for i, bad in enumerate(bads):
            with self.subTest(i=i), self.assertRaises(ValueError):
                submission_proof(bad)

    def test_runtime_settle_config_carries_submission(self):
        import delegate_core as core
        sub = make_submission()
        base = dict(acpx_attempt_key='a1', worker_result='/tmp/wr.json', base_dir='/tmp/base',
                    base_revision='c' * 40, owned_paths=['pkg'], read_only=False,
                    vm_request='/tmp/vm.json', vm_exclusions=[], vm_checks=[], vm_snapshot_sha256='d' * 64, run_dir='/tmp')
        with_sub = core.runtime_settle_config({**base, 'vm_submission': sub}, 'coding', None, Path('/tmp/ev.json'))
        self.assertEqual(json.loads(with_sub['vmProof'])['submission'], sub)
        without = core.runtime_settle_config(dict(base), 'coding', None, Path('/tmp/ev.json'))
        self.assertNotIn('submission', json.loads(without['vmProof']))


GOOD_TREE = {'pkg': None, 'pkg/calc.py': b64('def add(a, b):\n    return a + b\n'), 'pkg/test_calc.py': b64('import unittest\n')}


class SubmissionInLoopTests(unittest.TestCase):
    def test_write_only_program_red_unittest_repaired_and_no_second_execute(self):
        replies = [{'answer': 'first', 'program': 'write-only-bad'}, {'answer': 'fixed-answer', 'program': 'fix-good'}]
        exec_results = {'write-only-bad': (0, 'wrote only\n', GOOD_TREE), 'fix-good': (0, 'wrote and ran\n', GOOD_TREE)}
        check_results = [('unittest', (1, 'AssertionError: 3 != -1\n', GOOD_TREE)), ('unittest', (0, 'Ran 1 test\nOK\n', GOOD_TREE))]
        # Round 1: first check call ('py_compile') OK, second ('unittest') fails; simpler: fail all checks on first round then pass.
        check_results = [('unittest', (1, 'AssertionError: red\n', GOOD_TREE))]
        calls = {'n': 0}
        # Custom side effect via round counter on check_calls length:
        import vm_broker as broker
        real_check_round = []
        # Use exec_results marker in tree to distinguish round trees
        round1_tree = {'pkg': None, 'pkg/calc.py': b64('bad round1\n'), 'pkg/test_calc.py': b64('import unittest\n')}
        round2_tree = GOOD_TREE
        exec_results = {'write-only-bad': (0, 'wrote only\n', round1_tree), 'fix-good': (0, 'wrote and ran\n', round2_tree)}
        # test-specific boot wrapper keyed on tree content
        # Build custom session via inline fake boot with per-round check behavior:
        execute_calls = []
        prompts = []

        def fake_boot(root, **request):
            if request['kind'] == 'validate':
                return ['valid', 0, 0]
            if request['kind'] == 'execute':
                cmd = request['command']
                execute_calls.append(cmd)
                tree = round1_tree if 'write-only-bad' in cmd else round2_tree
                return 0, 'program ran\n', tree
            if request['kind'] == 'check':
                # inspect last execute tree via count of execute calls? Use current command plus stored last tree
                return last_check_out['val']
            raise AssertionError(request['kind'])

        last_check_out = {'val': dict(status=1, output='AssertionError: red\n', tree=round1_tree, streams={})}
        orig_fake_boot = fake_boot
        def boot_wrapper(root, **request):
            nonlocal last_check_out
            if request['kind'] == 'execute':
                tree = round1_tree if 'write-only-bad' in request['command'] else round2_tree
                last_check_out['val'] = dict(status=0 if tree is round2_tree else 1,
                                             output='Ran 1 test\nOK\n' if tree is round2_tree else 'AssertionError: red\n',
                                             tree=tree, streams={})
            return orig_fake_boot(root, **request)

        replies_copy = list(replies)
        def fake_ask(spec, request, instructions, deadline, policy, **kwargs):
            prompts.append(request)
            return replies_copy.pop(0)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'boot').touch()
            path = root / 'vm.json'
            spec = dict(images=tmp, attempt='sub-wo', readOnly=False, owned=['pkg'], source={}, graphNode='implement', submissionVerification=True)
            with patch.object(broker, 'ask', side_effect=fake_ask), patch.object(broker, 'boot', side_effect=boot_wrapper):
                answer = broker.session(path, spec, ['task'], root)
            execution = json.loads(path.with_suffix('.execution').read_bytes())
            debug = json.loads(path.with_suffix('.debug').read_bytes())
            assert answer == 'fixed-answer', answer
            assert execute_calls == ['write-only-bad', 'fix-good'], execute_calls
            assert execution['command'] == 'fix-good', execution['command']
            assert 'submission' in execution, list(execution.keys())
            assert execution['submission']['program'] == 'fix-good'
            assert execution['submission']['status'] == 0
            assert all(c['status'] == 0 for c in execution['submission']['checks'])
            # model run_check checks list untouched by broker deliverable checks
            assert len(execution.get('checks', [])) == 0, execution.get('checks')
            # round 2 model prompt carried failure output guidance
            assert 'AssertionError: red' in prompts[1], 'failure output must reach model turn 2'
            # recovered stopped tree in .db contains round2 fixed file (proves launch returned verified_tree)
            import sqlite3
            db = path.with_suffix('.db')
            with closing_connect(db) as con:
                row = con.execute('SELECT tree, phase FROM fixture').fetchone()
            assert row is not None and row[1] == 'stopped', row
            recovered_tree = json.loads(row[0])
            assert recovered_tree['pkg/calc.py'] == round2_tree['pkg/calc.py'], recovered_tree.get('pkg/calc.py')


class _Closing:
    def __init__(self, con): self.con = con
    def __enter__(self): return self.con
    def __exit__(self, *a): self.con.close(); return False


def closing_connect(db):
    import sqlite3
    return _Closing(sqlite3.connect(f'file:{db}?mode=ro', uri=True))


class SubmissionRepairLoopTests(unittest.TestCase):
    def _run(self, replies, exec_status_out, spec_extra=None, patches=(), check_status=0, check_out='OK\n'):
        import vm_broker as broker
        execute_calls = []
        asks = []
        def fake_boot(root, **request):
            if request['kind'] == 'validate':
                return ['valid', 0, 0]
            if request['kind'] == 'execute':
                execute_calls.append(request['command'])
                return exec_status_out
            if request['kind'] == 'check':
                return dict(status=check_status, output=check_out, tree=exec_status_out[2], streams={})
            raise AssertionError(request['kind'])
        def fake_ask(spec, request, instructions, deadline, policy, **kwargs):
            asks.append((request, instructions))
            item = replies.pop(0)
            if isinstance(item, Exception):
                raise item
            return item
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'boot').touch()
            path = root / 'vm.json'
            spec = dict(images=tmp, attempt='sub-loop', readOnly=False, owned=['pkg'], source={}, graphNode='implement', submissionVerification=True)
            if spec_extra:
                for k, v in spec_extra.items():
                    if v is None:
                        spec.pop(k, None)
                    else:
                        spec[k] = v
            with ExitStack() as stack:
                stack.enter_context(patch.object(broker, 'ask', side_effect=fake_ask))
                stack.enter_context(patch.object(broker, 'boot', side_effect=fake_boot))
                for p in patches:
                    stack.enter_context(p)
                try:
                    answer = broker.session(path, spec, ['task'], root)
                    err = None
                except Exception as exc:  # noqa: BLE001
                    answer = None
                    err = exc
            execution = json.loads(path.with_suffix('.execution').read_bytes()) if path.with_suffix('.execution').exists() else None
            return dict(answer=answer, err=err, asks=asks, execute_calls=execute_calls, execution=execution)

    def test_exhaustion_raises_registered_broker_code_no_execution_file(self):
        from vm_diagnostic import broker_code, TERMINAL_FAILURE
        r = self._run([{'answer': f'a{i}', 'program': f'p{i}'} for i in range(5)], (1, 'Traceback: bad\n', GOOD_TREE))
        assert isinstance(r['err'], ValueError), repr(r['err'])
        assert r['err'].args == ('submission.verification-exhausted',), r['err'].args
        assert broker_code(r['err']) == 'submission.verification-exhausted'
        assert TERMINAL_FAILURE.fullmatch('VM execution failed: submission.verification-exhausted')
        assert len(r['asks']) == 3, len(r['asks'])
        assert len(r['execute_calls']) == 3, r['execute_calls']
        assert r['execution'] is None, 'no .execution written on exhausted submission'

    def test_failed_then_green_redacts_before_truncation_and_reaches_model(self):
        import vm_broker as broker
        secret = 'sk-SUPERSECRETTOKEN123456789'
        raw_out = 'prefix\napi_key=' + secret + '\n'
        execute_calls = []
        asks = []
        def fake_boot(root, **request):
            if request['kind'] == 'validate':
                return ['valid', 0, 0]
            if request['kind'] == 'execute':
                execute_calls.append(request['command'])
                if 'p1' in request['command']:
                    return 1, raw_out, GOOD_TREE
                return 0, 'ok\n', GOOD_TREE
            return dict(status=0, output='OK\n', tree=GOOD_TREE, streams={})
        def fake_ask(spec, request, instructions, deadline, policy, **kwargs):
            asks.append(request)
            return {'answer': f'a{len(asks)}', 'program': f'p{len(asks)}'}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); (root / 'boot').touch()
            path = root / 'vm.json'
            spec = dict(images=tmp, attempt='sub-redact', readOnly=False, owned=['pkg'], source={}, graphNode='implement', submissionVerification=True)
            with patch.object(broker, 'ask', side_effect=fake_ask), patch.object(broker, 'boot', side_effect=fake_boot):
                answer = broker.session(path, spec, ['task'], root)
        assert answer == 'a2', answer
        assert len(asks) == 2 and len(execute_calls) == 2, (len(asks), execute_calls)
        assert secret not in asks[1], 'synthetic token redacted before reaching model prompt'
        assert '[redacted]' in asks[1], asks[1][-1500:]

    def test_deadline_reserve_blocks_extra_submission_turn(self):
        import vm_broker as broker
        r = self._run([{'answer': 'a1', 'program': 'p1'}] * 5, (1, 'fail\n', GOOD_TREE), patches=(patch.object(broker, 'SUBMISSION_REPAIR_RESERVE_S', 10**9),))
        assert isinstance(r['err'], ValueError) and r['err'].args == ('submission.verification-exhausted',), repr(r['err'])
        assert len(r['asks']) == 1, len(r['asks'])

    def test_format_correction_budget_separate_from_submission_repairs(self):
        import vm_broker as broker
        # First reply invalid format (empty answer -> format rejection), second fails execution, third passes.
        asks = []
        executes = []
        def fake_boot(root, **request):
            if request['kind'] == 'validate':
                return ['valid', 0, 0]
            if request['kind'] == 'execute':
                executes.append(request['command'])
                return (1, 'boom\n', GOOD_TREE) if 'p_bad_exec' in request['command'] else (0, 'ok\n', GOOD_TREE)
            return dict(status=0, output='OK\n', tree=GOOD_TREE, streams={})
        def fake_ask(spec, request, instructions, deadline, policy, **kwargs):
            asks.append(request)
            seq = len(asks)
            if seq == 1:
                return {'answer': '', 'program': 'empty-answer'}
            if seq == 2:
                return {'answer': 'a2', 'program': 'p_bad_exec'}
            return {'answer': 'a3', 'program': 'p_good'}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); (root / 'boot').touch()
            path = root / 'vm.json'
            spec = dict(images=tmp, attempt='sub-fmt', readOnly=False, owned=['pkg'], source={}, graphNode='implement', submissionVerification=True)
            with patch.object(broker, 'ask', side_effect=fake_ask), patch.object(broker, 'boot', side_effect=fake_boot):
                answer = broker.session(path, spec, ['task'], root)
        assert answer == 'a3', answer
        assert len(asks) == 3 and executes == ['p_bad_exec', 'p_good'], (len(asks), executes)

    def test_unmarked_session_keeps_legacy_post_loop_execution(self):
        import vm_broker as broker
        r = self._run([{'answer': 'legacy', 'program': 'legacy-prog'}], (1, 'legacy fail\n', GOOD_TREE), spec_extra={'submissionVerification': None})
        # submissionVerification False in spec -> marker not True -> legacy session behavior
        assert isinstance(r['err'], ValueError) and r['err'].args == ('guest program failed',), repr(r['err'])
        assert len(r['execute_calls']) == 1 and len(r['asks']) == 1

    def test_proposal_verify_submission_none_skips_verifier(self):
        import vm_broker as broker
        called = []
        def verifier(program):
            called.append(program)
            return True
        with patch.object(broker, 'ask', return_value={'answer': 'ok', 'program': 'p'}):
            out = broker.proposal(dict(readOnly=False, owned=[], source={}, policy={'check': False, 'readOnly': False}, attempt='t', model='m'), ['t'], verify_submission=None)
            # explicit separate run with verifier injected returning False-ish obs still only runs when verifier supplied:
        assert out == {'answer': 'ok', 'program': 'p'} and called == []


class SubmissionRealGuest(unittest.TestCase):
    @unittest.skipUnless(os.environ.get('WAVE_TEST_IMAGE_DIR') and os.environ.get('WAVE_TEST_RUNTIME_DIR'), 'requires pinned VM images and Linux Node')
    def test_real_guest_submission_repair_and_single_final_tree(self):
        import vm_broker as broker
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            images = root / 'images'; images.mkdir()
            for name in ('Image', 'noble-server-cloudimg-arm64-root.tar.xz'):
                (images / name).symlink_to(Path(os.environ['WAVE_TEST_IMAGE_DIR']) / name)
            (images / 'node').symlink_to(Path(os.environ['WAVE_TEST_RUNTIME_DIR']) / 'node')
            p1 = (
                'from pathlib import Path\n'
                'Path("pkg").mkdir(exist_ok=True)\n'
                'Path("pkg/__init__.py").write_text("")\n'
                'Path("pkg/calc.py").write_text("def add(a, b):\\n    return a - b\\n")\n'
                'Path("pkg/test_calc.py").write_text("import unittest\\nfrom pkg.calc import add\\nclass T(unittest.TestCase):\\n    def test_add(self):\\n        self.assertEqual(add(2, 3), 5)\\nif __name__ == \\"__main__\\":\\n    unittest.main()\\n")\n'
            )
            p2 = (
                'from pathlib import Path\n'
                'Path("pkg/calc.py").write_text("def add(a, b):\\n    return a + b\\n")\n'
            )
            asks = []
            real_boot = broker.boot
            execute_programs = []
            def counting_boot(root_arg, **request):
                if request['kind'] == 'execute':
                    execute_programs.append(request['command'])
                return real_boot(root_arg, **request)
            def fake_ask(spec, request, instructions, deadline, policy, **kwargs):
                asks.append(request)
                return [{'answer': 'draft', 'program': p1}, {'answer': 'fixed', 'program': p2}][len(asks) - 1]
            spec = {'source': {}, 'owned': ['pkg'], 'readOnly': False, 'images': str(images), 'attempt': 'real-sub-repair',
                    'graphNode': 'implement', 'submissionVerification': True}
            path = root / 'vm.json'
            with patch.object(broker, 'ask', side_effect=fake_ask), patch.object(broker, 'boot', side_effect=counting_boot):
                answer = broker.session(path, spec, ['write calc add'], root)
            assert answer == 'fixed', answer
            assert execute_programs == [p1, p2], f'expected exactly 2 execute boots (no extra post-loop run), got {len(execute_programs)}'
            execution = json.loads(path.with_suffix('.execution').read_bytes())
            sub = execution['submission']
            assert sub['program'] == p2 and sub['status'] == 0
            assert any(c['kind'] == 'unittest' and c['status'] == 0 for c in sub['checks']), sub['checks']
            from vm.replay import recover
            import base64 as b64mod
            # Read authenticated .db fixture tree directly read-only:
            import sqlite3
            con = sqlite3.connect(f'file:{path.with_suffix(".db")}?mode=ro', uri=True)
            row = con.execute('SELECT tree, phase FROM fixture').fetchone()
            con.close()
            assert row and row[1] == 'stopped'
            tree = json.loads(row[0])
            assert 'return a + b' in b64mod.b64decode(tree['pkg/calc.py']).decode(), tree.get('pkg/calc.py')


if __name__ == '__main__':
    unittest.main()
