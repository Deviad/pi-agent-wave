"""Run with WAVE_TEST_IMAGE_DIR. Real ACPX, VM, collector; no live provider."""
from contextlib import chdir, closing, nullcontext
import json
import os
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[3] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import delegate_core as core


def latest_transcript_with(states, kind, attempts=200):
    """Wait for the *latest* nonempty snapshot to carry `kind`.

    A historical state must never satisfy this: a request that disappears from a later
    proposal snapshot is a real defect, not a pass. Bounded by attempt count rather than a
    monotonic deadline because these tests patch `time.monotonic` to a constant.
    """
    import time
    for _ in range(attempts):
        if states and kind in [entry['kind'] for entry in states[-1]['entries']]:
            return states[-1]
        time.sleep(0.01)
    raise AssertionError(f'{kind} never became visible in the latest transcript snapshot')


def wait_for_finished_progress(folder):
    """Keep the fixture alive until the asynchronous writer replaces its terminal base."""
    import time
    milestone = folder / 'vm-progress.json'
    for _ in range(200):
        if milestone.exists() and json.loads(milestone.read_bytes())['phase'] == 'finished':
            return
        time.sleep(0.01)
    raise AssertionError('missing final progress snapshot before teardown')


def transcript_boundary(folder, digest):
    """Keep every atomic publication for the TS reader, including intermediate redactions."""
    import io
    import vm_draft as draft
    auth = folder / 'providers/pi-agent/auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text(json.dumps({'test': 'KNOWN_CANARY\nSECOND_CANARY'}))
    secret = ('before\nBe\x1bar\u202eer BEAR_CANARY\nhttps://USER_CANARY:PASS_CANARY@example.invalid/\n'
              '/Users/PATH_CANARY/private\nAuthorization: HEAD_CANARY\n FOLD_CANARY\n\tMORE_CANARY\n'
              'password="QUOTE_CANARY\nCLOSE_CANARY" after\n-----BEGIN PRIVATE KEY-----\nKEY_CANARY\n'
              '-----END PRIVATE KEY-----\nKNOWN_CANARY\nSECOND_CANARY\nBearer\nNEXT_CANARY\nsafe-end\n')
    frames = [[1, 'native', '']]
    def add(kind, text):
        frames.extend(json.loads(frame) for frame in draft._frames(1, kind, text))
    for _ in range(260):
        add('check', 'tiny')
    add('tool', 'x' * 65537)
    add('tool', 'recovered')
    add('text', 'x' * 9000 + 'long-end\n')
    for i in range(4):
        add('proposal', '🌊e\u0301"\\' * 2800 + f'unicode-{i}')
    frames.extend([1, 'text', c] for c in secret)
    add('text', '')
    add('reasoning', 'a' * 8180 + '\n' + secret)
    add('tool', '{"name":"keep","password":"TOOL_CANARY"}')
    add('request', json.dumps({'nested': ['Be\u202earer JSON_CANARY', 'password="ESC_CANARY\nTAIL_CANARY"'],
                               'cookie': 'COOKIE_CANARY', 'task': 'keep-task'}))
    add('text', 'Be\tarer TAB_CANARY\npass\tword="MULTI_CANARY\nSUFFIX_CANARY"\n')
    add('text', '\ud800final-marker\n')
    write = draft._write
    def capture(path, state):
        write(path, state)
        os.link(path, folder / str(state['sequence']))
    with patch.object(draft, '_write', capture):
        draft._listen(io.BytesIO(b''.join(json.dumps(f).encode() + b'\n' for f in frames)),
                      folder / 'vm-draft.json', digest)


class MandatoryVM(unittest.TestCase):
    def test_edited_rename(self):
        import base64
        from stopped_tree import derive_delta
        old = {'old.py': 'pass', 'keep': ''}
        tree = {'new.ts': base64.b64encode(b'const n: number = 1').decode(), 'keep': ''}
        pair = [{'from': 'old.py', 'to': 'new.ts'}]
        owned = ['old.py', 'new.ts']
        def audit(inventory, paths=owned, moves=pair, protected=()):
            return derive_delta(old, paths, inventory, lambda *_: False, renames=moves, protected=protected)
        self.assertEqual(audit(tree)['owned'], {'new.ts': 'const n: number = 1'})
        for inventory in ({'keep': ''}, {'new.ts': ''}, dict(tree, **{'old.py': ''})):
            with self.assertRaises(ValueError):
                audit(inventory)
        for moves in ([], pair + pair, [{'from': 'old.py', 'to': 'keep'}]):
            with self.assertRaises(ValueError):
                audit(tree, moves=moves)
        with self.assertRaises(ValueError):
            audit(tree, paths=['new.ts'])
        with self.assertRaises(ValueError):
            audit(tree, protected=['old.py'])

    def test_move_leaves_only_original_empty_parents(self):
        from stopped_tree import derive_delta
        def audit(tree):
            return derive_delta({'src/old.py': 'pass'}, ['src', 'dst'], tree, lambda *_: False,
                                renames=[{'from': 'src/old.py', 'to': 'dst/new.py'}])
        tree = {'dst': None, 'dst/new.py': '', 'src': None}
        self.assertEqual(audit(tree)['owned'], {'dst/new.py': ''})
        with self.assertRaises(ValueError):
            audit(dict(tree, extra=None))

    def test_source_boundary(self):
        import time
        from vm_proposal import decode
        import vm_broker as broker
        text = 's = r"π\\n"\r\nprint(s)\r\n'
        bad = text.replace('\r\n', r'\n')
        policy = dict(check=True, readOnly=False)
        for native in (True, False):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / 'boot').touch()
                path = root / 'vm.json'
                spec = dict(images=tmp, attempt='fixture', readOnly=False, owned=['result'], source={})
                def parse(name, arguments):
                    block = (dict(type='toolCall', name=name, arguments=arguments, rawArguments=json.dumps(arguments))
                             if native else dict(type='text', text=json.dumps(dict(name=name, arguments=arguments))))
                    message = dict(stopReason='stop', content=[block])
                    return decode(spec, time.monotonic()+30, policy, message, native)
                replies = [parse('run_check', dict(check=text)), parse('submit_changes', dict(answer='ok', program=bad)),
                           parse('submit_changes', dict(answer='ok', program=text))]
                self.assertEqual(replies[1]['program'], bad)  # malformed at submission, not transport
                events = []
                def boot(_, **request):
                    decoded = json.loads(json.dumps(request).encode())
                    kind = decoded['kind']
                    program = decoded.get('text', decoded.get('command'))
                    events.append((kind, program))
                    if kind == 'validate':
                        return ['syntax', 1, 9] if program == bad else ['valid', 0, 0]
                    if kind == 'check':
                        return dict(status=0, output='', tree={})
                    return 0, '', {}
                with patch.object(broker, 'ask', side_effect=replies), patch.object(broker, 'boot', boot):
                    broker.session(path, spec, ['task'], root)
                self.assertEqual(events, [('validate', text), ('check', text), ('validate', bad),
                                          ('validate', text), ('execute', text)])
                self.assertEqual(json.loads(path.with_suffix('.execution').read_bytes())['command'], text)
                evidence = json.loads(path.with_suffix('.debug').read_bytes())
                # Control stripping is intentionally display-only; CR survives the execution journal.
                displayed = text.replace('\r', '')
                self.assertEqual(evidence['checks'][0]['program'], displayed)
                self.assertEqual(evidence['execution']['program'], displayed)

    def test_source_rejection_never_launches(self):
        import vm_broker as broker
        invalid = dict(answer='bad', program=r'x=1\nprint(x)')
        syntax = ['syntax', 1, 4]
        for responses, frames, reason in (
                ([invalid, invalid], [syntax, syntax], 'source syntax rejected'),
                ([invalid, dict(check='pass')], [syntax], 'source syntax rejected'),
                ([invalid], [TimeoutError()], 'source validator unavailable'),
                ([invalid], [['valid', False, 0]], 'source validator unavailable'),
                ([invalid], [['syntax', -1, 0]], 'source validator unavailable')):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / 'boot').touch()
                path = root / 'vm.json'
                spec = dict(images=tmp, attempt='fixture', readOnly=False, owned=['result'], source={})
                with patch.object(broker, 'ask', side_effect=responses) as ask, \
                        patch.object(broker, 'boot', side_effect=frames) as boot, \
                        self.assertRaisesRegex(ValueError, reason):
                    broker.session(path, spec, ['task'], root)
                self.assertEqual(ask.call_count, len(responses))
                self.assertEqual([c.kwargs['kind'] for c in boot.call_args_list], ['validate'] * len(frames))
                self.assertFalse(path.with_suffix('.execution').exists())
                self.assertFalse(path.with_suffix('.db').exists())
                self.assertEqual(path.with_suffix('.correction').exists(), len(responses) == 2)

    def test_malformed_replacement_retains_terminal_proposal_cause(self):
        import vm_broker as broker
        from vm_diagnostic import PROVIDER_FAILURE
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'boot').touch()
            path = root / 'vm.json'
            spec = dict(images=tmp, attempt='fixture', readOnly=False, owned=['result'], source={})
            responses = [dict(answer='bad', program='return'), broker.Rejection('schema-policy')]
            with patch.object(broker, 'ask', side_effect=responses), \
                    patch.object(broker, 'boot', return_value=['syntax', 1, 1]) as boot, \
                    self.assertRaises(broker.ProviderFailure) as failure:
                broker.session(path, spec, ['task'], root)
            self.assertEqual(boot.call_count, 1)
            self.assertEqual(path.with_suffix('.correction').read_bytes(), b'syntax')
            self.assertFalse(path.with_suffix('.execution').exists())
            self.assertRegex(str(failure.exception), 'invalid proposal')
            self.assertTrue(PROVIDER_FAILURE.fullmatch(str(failure.exception)), str(failure.exception))

    def test_source_competing_corrections(self):
        from concurrent.futures import ThreadPoolExecutor
        from source_preflight import Preflight
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            def claim(reason):
                try:
                    Preflight(path, 'attempt', None, None).debit(reason)
                    return reason
                except ValueError:
                    return None
            with ThreadPoolExecutor(max_workers=2) as pool:
                claims = list(pool.map(claim, ('format', 'syntax')))
            self.assertEqual([c for c in claims if c], [path.with_suffix('.correction').read_text()])

    def test_source_permit_and_durable_debit(self):
        from source_preflight import Preflight
        import time
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            def fresh():
                return Preflight(path, 'attempt', lambda _: ['valid', 0, 0], None)
            validator = fresh()
            validator.validate('check', 'pass\n', time.monotonic()+10)
            for source in (r'pass\n', 'pass\n'):
                with self.assertRaisesRegex(ValueError, 'assignment changed'):
                    validator.consume('check', source, 'attempt')
            validator.debit('format')
            with self.assertRaisesRegex(ValueError, 'correction unavailable'):
                fresh().debit('syntax')
            path.with_suffix('.execution').touch()
            with self.assertRaisesRegex(ValueError, 'assignment changed'):
                fresh().validate('program', 'pass', time.monotonic()+10)

    def test_checker_consent_and_destinations(self):
        import argparse
        import checker_setup as setup
        import hashlib
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            project = home / 'project'
            project.mkdir()
            package = home / 'fixture'
            package.write_bytes(b'fake standalone checker')
            args = argparse.Namespace(package=package, sha256=hashlib.sha256(package.read_bytes()).hexdigest(), existing=False)
            with patch.object(Path, 'home', return_value=home), patch.object(sys, 'stdin') as stdin, \
                    patch.object(sys, 'stdout'), patch.object(setup, 'verify_generation') as verify, \
                    patch.object(setup.prepared, 'prepare', return_value='pin') as prepare:
                stdin.isatty.return_value = False
                with self.assertRaisesRegex(ValueError, 'interactive'):
                    setup.install(args, project, 'python', [])
                stdin.isatty.return_value = True
                for scope in ('global', 'project'):
                    for choice in ('wave', 'host', 'both'):
                        store = setup.Store(project, scope, 'python')
                        for consent in ('no', 'yes'):
                            prompt = Mock(side_effect=[scope, choice, consent])
                            with patch('builtins.input', prompt):
                                setup.install(args, project, 'python', [])
                            for dest in ('wave', 'host'):
                                self.assertEqual(bool(store.read(dest)), consent == 'yes' and choice in (dest, 'both'))
                                store.remove(dest)
                verify.side_effect = ValueError('incomplete generation')
                with patch('builtins.input', side_effect=['project', 'wave', 'yes']):
                    setup.install(args, project, 'python', [])
                self.assertIsNone(store.read('wave'))
                prepare.side_effect = OSError('archive unavailable')
                args.existing = True
                package.chmod(0o700)
                with patch('builtins.input', side_effect=['project', 'both', 'yes']):
                    setup.install(args, project, 'python', [])
                self.assertIsNone(store.read('wave'))
                self.assertEqual(store.read('host')['path'], str(package))
                store.remove('host')
                self.assertTrue(package.exists())

    def test_manual_cli_matches_real_checkout(self):
        import checker_setup as setup
        import hashlib
        import shutil
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            project = home / 'project with spaces'
            project.mkdir()
            env = dict(HOME=str(home), PATH=os.environ['PATH'], GIT_CONFIG_NOSYSTEM='1')
            def git(*args):
                return subprocess.check_output(['git', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
                                                *args], cwd=project, env=env, text=True).strip()
            git('init', '-q')
            git('commit', '--allow-empty', '-qm', 'base')
            revision = git('rev-parse', 'HEAD')
            target = project / '-example file.ts'
            target.write_bytes(b'const n: number = 1;')
            node = Path(shutil.which('node')).resolve()
            with patch.object(Path, 'home', return_value=home):
                setup.Store(project, 'project', 'node').install_host(node, setup.prepared.digest(node), True)
            row = dict(path=target.name, sha256=hashlib.sha256(target.read_bytes()).hexdigest(),
                       dialect='module-typescript', revision=revision)
            proof = home / 'proof.json'
            proof.write_text(json.dumps(dict(revision=revision, sourceReports=[row])))
            def report(**extra):
                return subprocess.run([sys.executable, '-IB', str(SCRIPTS / 'checker_setup.py'), 'report', 'node',
                                       './' + target.name, '--proof', str(proof), '--revision', revision, '--result', 'valid'],
                                      env={**env, **extra}, cwd=project, capture_output=True, text=True, timeout=15)
            first = report()
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertIn('match supplied evidence', first.stdout)
            git('commit', '--allow-empty', '-qm', 'changed revision, same bytes')
            for result in (report(), report(GIT_DIR=str(home / 'unrelated'))):
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('revision mismatch', result.stderr)

    def test_checker_catalog_extension(self):
        with patch.object(sys, 'path', [str(SCRIPTS.parent / 'lib'), *sys.path]):
            import source_checks as checks
            from vm import prepared
        extra = checks.Checker('example', 'example-v1', 'test-runtime', 'parse-only', ('.example',), ('Examplefile',))
        spec = dict(attempt='a', revision='base', generation='synthetic', images='unused')
        with patch.object(checks, 'CATALOG', (*checks.CATALOG, extra)), patch.object(prepared, 'boot_generation') as boot:
            boot.return_value = [['valid', 0, 0], ['invalid', 2, 1]]
            reports = checks.inspect_delta(None, spec, {'Examplefile': 'ok', 'bad.example': 'bad', 'other': 'unknown'})
            self.assertEqual(boot.call_args.kwargs['files'], [['example-v1', 'ok'], ['example-v1', 'bad']])
            self.assertEqual([r['status'] for r in reports], ['valid', 'invalid', 'unchecked'])
            self.assertEqual(reports[0]['checker']['runtime'], 'test-runtime')
            self.assertEqual(reports[0]['checker']['language'], 'example')

    def test_checker_discovery_and_manual_revision(self):
        import checker_setup as setup
        import hashlib
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            project = home / 'project'
            project.mkdir()
            tool = home / 'node'
            tool.write_bytes(b'not executable code')
            tool.chmod(0o700)
            digest = hashlib.sha256(tool.read_bytes()).hexdigest()
            with patch.object(Path, 'home', return_value=home), patch.dict(os.environ, PATH=tmp), \
                    patch.object(subprocess, 'Popen', side_effect=AssertionError('unexpected discovery execution')):
                info = setup.discover(project, 'node', home)
                self.assertEqual(info['host'], 'unverified')
                self.assertEqual(info['wave'], 'missing')
                store = setup.Store(project, 'global', 'node')
                store.install_host(tool, digest, True)
                self.assertEqual(setup.discover(project, 'node', home)['host'], 'approved-bytes')
                tool.write_bytes(b'changed')
                self.assertEqual(setup.discover(project, 'node', home)['host'], 'changed')
                store.save('wave', dict(images=str(home), pin='0'*64, version=store.version))
                self.assertEqual(setup.discover(project, 'node', home)['wave'], 'changed')
                root = home / 'generations' / 'fixture'
                root.mkdir(parents=True)
                for name in setup.prepared.FILES:
                    (root / name).write_bytes(b'synthetic')
                pin = setup.prepared.seal(root)
                root.rename(root.parent / pin)
                store.save('wave', dict(images=str(home), pin=pin, version=store.version))
                self.assertEqual(setup.discover(project, 'node', home)['wave'], 'verified-generation')
            target = project / '-file name.ts'
            proof = home / 'proof.json'
            record = dict(revision='base', sourceReports=[dict(revision='base', path=target.name, sha256=digest, dialect='module-typescript')])
            proof.write_text(json.dumps(dict(vmProof=json.dumps(record))))
            hashes = {str(target): digest}
            self.assertEqual(setup.compare(proof, project, hashes, 'base'), 'base')
            for version, value in [('other', digest), ('base', '0'*64)]:
                with self.assertRaisesRegex(ValueError, 'revision mismatch'):
                    setup.compare(proof, project, {str(target): value}, version)
            record['sourceReports'] *= 2
            proof.write_text(json.dumps(record))
            with self.assertRaisesRegex(ValueError, 'revision mismatch'):
                setup.compare(proof, project, hashes, 'base')

    def test_checker_permission_and_concurrent_registration(self):
        import checker_setup as setup
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            project = home / 'project'
            project.mkdir()
            tool = home / 'trusted'
            tool.write_bytes(b'not an executable; discovery must not run this')
            digest = setup.prepared.digest(tool)
            with patch.object(Path, 'home', return_value=home):
                store = setup.Store(project, 'project', 'node')
                tool.chmod(0o777)
                with self.assertRaises(ValueError):
                    store.install_host(tool, digest, True)
                self.assertIsNone(store.read('host'))
                tool.chmod(0o700)
                store.install_host(tool, digest, True)
                tool.chmod(0o755)
                self.assertEqual(setup.discover(project, 'node', home)['host'], 'changed')
                store.remove('host')
                self.assertTrue(tool.exists())
                child = '''import sys, pathlib
sys.path.insert(0, sys.argv[1])
import checker_setup as setup
from unittest.mock import patch
sys.argv = ['checker_setup', 'setup', 'node', '--package', sys.argv[2], '--sha256', sys.argv[3]]
with patch.object(sys.stdin,'isatty',return_value=True), patch.object(sys.stdout,'isatty',return_value=True), patch('builtins.input', side_effect=['project','host','yes']):
    setup.main()
'''
                jobs = [subprocess.Popen([sys.executable, '-IBc', child, str(SCRIPTS), str(tool), digest],
                                         cwd=project, env=dict(HOME=str(home), PATH=os.environ['PATH']),
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE) for _ in range(2)]
                for job in jobs:
                    out, err = job.communicate(timeout=30)
                    self.assertEqual(job.returncode, 0, err)
                    self.assertIn(b'Host bytes verified', out)
                self.assertEqual(store.cli.read_bytes(), tool.read_bytes())
                self.assertEqual(store.read('host')['digest'], digest)
                self.assertIsNone(setup.lookup(home, 'node', 'host'))

    def test_checker_refuses_redirected_install(self):
        import checker_setup as setup
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            project = home / 'project'
            project.mkdir()
            package = home / 'package'
            package.write_bytes(b'fixture')
            with patch.object(Path, 'home', return_value=home):
                store = setup.Store(project, 'global', 'node')
                store.cli.parent.parent.mkdir()
                store.cli.parent.symlink_to(project)
                with self.assertRaises(ValueError):
                    store.install_host(package, setup.prepared.digest(package), False)
                self.assertEqual(list(project.iterdir()), [])
                self.assertIsNone(store.read('host'))

    def test_checker_partial_failure_cancellation_and_offline(self):
        import argparse
        import hashlib
        import pty
        import select
        import signal
        import time
        import urllib.request
        import checker_setup as setup
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            project_a = home / 'project-a'
            project_b = home / 'project-b'
            project_c = home / 'project-c'
            for directory in (project_a, project_b, project_c):
                directory.mkdir()
            images = home / 'images'
            images.mkdir()
            package = home / 'trusted-python'
            package.write_bytes(b'#!/usr/bin/env python3\n# trusted fixture\n')
            package.chmod(0o755)
            digest = hashlib.sha256(package.read_bytes()).hexdigest()
            args = argparse.Namespace(package=package, sha256=digest, existing=False)

            def printed(printer):
                return '\n'.join(' '.join(str(arg) for arg in call.args) for call in printer.call_args_list)

            with patch.object(Path, 'home', return_value=home), \
                    patch('socket.socket.connect', side_effect=AssertionError('network access forbidden')), \
                    patch('urllib.request.urlopen', side_effect=AssertionError('network access forbidden')), \
                    patch.object(sys, 'stdin') as stdin, patch.object(sys, 'stdout'), \
                    patch('builtins.print') as printer:
                stdin.isatty.return_value = True
                store_a = setup.Store(project_a, 'project', 'python')
                # Destination partial failure: wave unavailable offline, host succeeds and is reported separately.
                with patch.object(setup.prepared, 'prepare', side_effect=OSError('offline archive unavailable')), \
                        patch('builtins.input', side_effect=['project', 'both', 'yes']):
                    setup.install(args, project_a, 'python', [])
                self.assertIsNone(store_a.read('wave'))
                self.assertIsNotNone(store_a.read('host'))
                self.assertEqual(store_a.cli.read_bytes(), package.read_bytes())
                out = printed(printer)
                self.assertIn('wave unavailable: OSError', out)
                self.assertIn('Host bytes verified:', out)
                self.assertNotIn('New run only:', out)
                self.assertIsNone(setup.lookup(project_b, 'python', 'host'))
                self.assertIsNotNone(setup.lookup(project_a, 'python', 'host'))

                # Global scope persists across projects; project scope takes precedence.
                setup.Store(project_a, 'global', 'python').install_host(package, digest, True)
                self.assertIsNotNone(setup.lookup(project_b, 'python', 'host'))
                self.assertEqual(setup.lookup(project_a, 'python', 'host')['path'], str(store_a.cli))

                # Reuse is idempotent; a different package cannot replace an existing registration silently.
                self.assertEqual(store_a.install_host(package, digest, False), store_a.install_host(package, digest, False))
                other_package = home / 'other-python'
                other_package.write_bytes(b'other checker bytes')
                other_package.chmod(0o755)
                with self.assertRaisesRegex(ValueError, 'remove previous registration'):
                    store_a.install_host(other_package, setup.prepared.digest(other_package), True)

                # list and remove manage persisted records without touching external tools or other scopes.
                argv = ['checker_setup.py', 'list', 'python', '--scope', 'project']
                printer.reset_mock()
                with chdir(project_a), patch.object(sys, 'argv', argv):
                    setup.main()
                listed = json.loads(printer.call_args.args[0])
                self.assertEqual(set(listed), {'wave', 'host', 'manual'})
                self.assertEqual(listed['host']['digest'], digest)
                with chdir(project_a), patch.object(sys, 'argv', ['checker_setup.py', 'remove', 'python', '--destination', 'host']), \
                        patch('builtins.input', return_value='yes'):
                    setup.main()
                self.assertIsNone(store_a.read('host'))
                self.assertFalse(store_a.cli.exists())
                self.assertTrue(package.exists())
                self.assertIsNotNone(setup.lookup(project_b, 'python', 'host'))

                # Reverse partial failure: wave succeeds, host fails SHA-256 verification.
                store_b = setup.Store(project_b, 'project', 'python')
                bad_args = argparse.Namespace(package=package, sha256='0' * 64, existing=False)
                printer.reset_mock()
                with patch.object(setup.prepared, 'prepare', return_value='b' * 64), \
                        patch.object(setup, 'verify_generation'), \
                        patch('builtins.input', side_effect=['project', 'both', 'yes']):
                    setup.install(bad_args, project_b, 'python', [])
                self.assertEqual(store_b.read('wave')['pin'], 'b' * 64)
                self.assertIsNone(store_b.read('host'))
                self.assertFalse(store_b.cli.exists())
                out = printed(printer)
                self.assertIn('New run only: PI_WAVE_VM_GENERATION=' + 'b' * 64, out)
                self.assertIn('host unavailable: ValueError', out)
                self.assertNotIn('Host bytes verified:', out)

                # In-process cancellation before confirmation and mid-destination never persists partial state.
                store_c = setup.Store(project_c, 'project', 'python')
                with patch('builtins.input', side_effect=KeyboardInterrupt):
                    with self.assertRaises(KeyboardInterrupt):
                        setup.install(args, project_c, 'python', [])
                with patch('builtins.input', side_effect=['project', 'both', 'yes']), \
                        patch.object(setup.prepared, 'prepare', side_effect=KeyboardInterrupt):
                    with self.assertRaises(KeyboardInterrupt):
                        setup.install(args, project_c, 'python', [])
                self.assertIsNone(store_c.read('wave'))
                self.assertIsNone(store_c.read('host'))
                self.assertFalse(store_c.cli.exists())

            # Real CLI process on a real pty interrupted by SIGINT at confirmation: non-zero exit, nothing installed.
            project_pty = home / 'project-pty'
            project_pty.mkdir()
            master, slave = pty.openpty()
            env = dict(HOME=str(home), PATH=os.environ['PATH'], PI_WAVE_VM_IMAGES=str(images))
            # Background shells and CI runners may launch this suite with SIGINT ignored; POSIX
            # preserves SIG_IGN across exec so input() would never see KeyboardInterrupt. Reset
            # SIGINT in the child before running checker_setup.py as an operator terminal would.
            child_boot = (
                'import runpy, signal, sys; '
                'signal.signal(signal.SIGINT, signal.SIG_DFL); '
                'sys.argv = sys.argv[1:]; '
                'runpy.run_path(sys.argv[0], run_name="__main__")'
            )
            proc = subprocess.Popen(
                [sys.executable, '-I', '-B', '-c', child_boot, str(SCRIPTS / 'checker_setup.py'), 'setup', 'python',
                 '--package', str(package), '--sha256', digest],
                cwd=str(project_pty), env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            os.close(slave)
            captured = b''
            try:
                # Interactive handshake per prompt: blind pre-writing before readline starts races with
                # readline's TCSAFLUSH setup, which can discard queued input and leave a prompt blocked.
                deadline = time.monotonic() + 120
                for token, reply in ((b'[project/global/no]', b'project\n'), (b'[wave/host/both]', b'host\n'), (b'Confirm these exact changes', None)):
                    start = len(captured)
                    while token not in captured[start:]:
                        remaining = deadline - time.monotonic()
                        self.assertGreater(remaining, 0, captured)
                        ready, _, _ = select.select([master], [], [], min(remaining, 5))
                        if not ready:
                            continue
                        chunk = os.read(master, 4096)
                        self.assertTrue(chunk, captured)
                        captured += chunk
                    if reply is not None:
                        os.write(master, reply)
                self.assertIn(b'Confirm these exact changes', captured)
                os.kill(proc.pid, signal.SIGINT)
                proc.wait(timeout=120)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=15)
                os.close(master)
            self.assertNotEqual(proc.returncode, 0)
            store_pty = setup.Store(project_pty, 'project', 'python')
            self.assertIsNone(store_pty.read('wave'))
            self.assertIsNone(store_pty.read('host'))
            self.assertIsNone(store_pty.read('manual'))
            self.assertFalse(store_pty.cli.exists())
            listed = subprocess.run([sys.executable, '-I', '-B', str(SCRIPTS / 'checker_setup.py'), 'list', 'python'],
                                    cwd=str(project_pty), env=env, capture_output=True, text=True, timeout=15)
            self.assertEqual(listed.returncode, 0, listed.stderr)
            self.assertEqual(json.loads(listed.stdout), {'wave': None, 'host': None, 'manual': None})

    def test_manual_report_never_satisfies_mandatory_source_checks(self):
        import hashlib
        import checker_setup as setup
        from vm import prepared
        from vm_dispatch import collected_delta
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            project = home / 'project'
            root = home / 'run'
            project.mkdir()
            root.mkdir()
            request = root / 'request.json'
            request.write_text('{}')
            edits = {'src/mod.py': 'print("ok")\n', 'notes.json': '{"ok": true}'}
            base_spec = dict(revision='rev-1', attempt='attempt-1', readOnly=False, generation='gen-1',
                             images=str(home / 'images'), owned=list(edits), policy={}, inputs={},
                             buildInput={'snapshotSha256': 'c' * 64})
            result = dict(owned=edits, excluded={}, policy={}, inputs={})
            with patch.object(Path, 'home', return_value=home):
                manual = setup.Store(project, 'project', 'python')
                manual.save('manual', dict(
                    origin='operator-reported', revision='rev-1',
                    files={name: hashlib.sha256(value.encode()).hexdigest() for name, value in edits.items()},
                    checker=dict(version=setup.VERSIONS['python']), result='valid'))

                def run_delta(boot_value=None):
                    resource = dict(vm_source_checks=1, vm_request=str(request))
                    spec = dict(base_spec)
                    options = dict(side_effect=boot_value) if isinstance(boot_value, Exception) else dict(return_value=boot_value)
                    with patch.object(prepared, 'boot_generation', **options) as boot:
                        excluded, delta = collected_delta(resource, spec, result)
                    return resource, excluded, delta, boot

                # Declined, unavailable or pending Wave checker installation blocks required known-source checks.
                with self.assertRaisesRegex(ValueError, 'generated checker unavailable'):
                    run_delta(RuntimeError('checker installation pending or unavailable'))
                # Optional/unidentified files stay reported as unchecked and never reach the checker VM.
                resource, _, _, _ = run_delta([['valid', 0, 0]])
                by_path = {row['path']: row for row in resource['vm_source_reports']}
                self.assertEqual(by_path['src/mod.py']['status'], 'valid')
                self.assertEqual(by_path['notes.json']['status'], 'unchecked')
                self.assertEqual(by_path['notes.json']['reason'], 'unidentified')
                self.assertNotEqual(by_path['src/mod.py']['status'], 'unchecked')

                # Declined Wave profile (no generation) marks required files unavailable and blocks too.
                no_gen = {k: v for k, v in base_spec.items() if k != 'generation'}
                resource = dict(vm_source_checks=1, vm_request=str(request))
                with patch('source_checks.prepare', return_value=None), \
                        patch('source_checks.boot', side_effect=ValueError('checker declined by operator')):
                    with self.assertRaisesRegex(ValueError, 'generated checker unavailable'):
                        collected_delta(resource, no_gen, result)
                self.assertEqual({r['path']: r['status'] for r in resource['vm_source_reports']}['src/mod.py'], 'unavailable')

                # A 'valid' operator-reported manual record never overrides an 'invalid' or unavailable automated gate.
                with self.assertRaisesRegex(ValueError, 'generated source invalid'):
                    run_delta([['invalid', 1, 7]])
                self.assertEqual(manual.read('manual')['origin'], 'operator-reported')
                self.assertEqual(manual.read('manual')['result'], 'valid')
                # Malformed checker frame or unavailable boot also fails closed regardless of manual result.
                for bad in ('not-a-list', [['maybe', 0, 0]], RuntimeError('boot timeout')):
                    with self.assertRaisesRegex(ValueError, 'generated checker unavailable'):
                        run_delta(bad)
                # Assignment tampering or readOnly refusal cannot be bypassed.
                for bad_resource, bad_spec in ((dict(vm_source_checks=2, vm_request=str(request)), base_spec),
                                                (dict(vm_source_checks=1, vm_request=str(request)), dict(base_spec, readOnly=True))):
                    with self.assertRaisesRegex(ValueError, 'source assignment changed'):
                        collected_delta(bad_resource, bad_spec, result)

                # When the automated VM check really passes, its authenticated reports carry attempt and revision.
                resource, excluded, delta, boot = run_delta([['valid', 0, 0]])
                self.assertEqual(excluded, {})
                self.assertEqual(delta['edits'], edits)
                self.assertEqual(resource['vm_snapshot_sha256'], 'c' * 64)
                self.assertEqual(boot.call_args.kwargs['files'], [['python312', edits['src/mod.py']]])
                report = next(r for r in resource['vm_source_reports'] if r['path'] == 'src/mod.py')
                self.assertEqual(report['status'], 'valid')
                self.assertEqual((report['revision'], report['attempt']), ('rev-1', 'attempt-1'))
                self.assertNotIn('origin', report)
                # Changing the manual result never alters automated acceptance.
                manual.save('manual', dict(manual.read('manual'), result='invalid'))
                run_delta([['valid', 0, 0]])

    def test_scoped_checker(self):
        import hashlib
        import shlex
        import checker_setup as setup
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            package = home / 'trusted fake'
            package.write_bytes(b'fake')
            digest = hashlib.sha256(package.read_bytes()).hexdigest()
            project = home / 'project'
            other = home / 'other'
            project.mkdir()
            other.mkdir()
            with patch.object(Path, 'home', return_value=home):
                for scope in ('global', 'project'):
                    store = setup.Store(project, scope, 'python')
                    tool = store.install_host(package, digest, False)
                    self.assertEqual(tool, store.install_host(package, digest, False))
                    self.assertEqual(setup.lookup(project, 'python', 'host')['path'], str(tool))
                    command = setup.manual(tool, project / '-test file.py', 'python312')
                    self.assertEqual(shlex.split(command)[-1], str(project / '-test file.py'))
                    inherited = setup.lookup(other, 'python', 'host')
                    self.assertEqual(inherited, store.read('host') if scope == 'global' else None)
                    with self.assertRaises(ValueError):
                        store.install_host(package, '0'*64, False)
                    store.remove('host')
                    self.assertFalse(tool.exists())
                    self.assertTrue(package.exists())

    def test_preflight_once_before_execution_claim(self):
        import vm_broker as broker
        from tempfile import TemporaryDirectory
        bad = r'x = 1\nprint(x)'
        good = 'x = 1\nprint(x)'
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'boot').touch()
            path = root / 'evidence'
            spec = dict(images=tmp, attempt='fixture', readOnly=False, owned=['result'], source={})
            launched = []
            def boot(_, **request):
                if request['kind'] == 'validate':
                    self.assertFalse(path.with_suffix('.execution').exists())
                    self.assertNotIn('command', request)
                    return ['syntax', 1, 7] if request['text'] == bad else ['valid', 0, 0]
                launched.append(request['command'])
                return 0, '', {}
            replies = [dict(answer='done', program=text) for text in (bad, good)]
            with patch.object(broker, 'ask', side_effect=replies) as ask, patch.object(broker, 'boot', boot), \
                    patch.object(broker, 'record'):
                self.assertEqual(broker.session(path, spec, ['task'], root), 'done')
                self.assertEqual(launched, [good])
                self.assertIn('line 1', ask.call_args.args[2])
                self.assertTrue(path.with_suffix('.correction').exists())

    def test_attempt_skill_budget_and_integrity(self):
        import hashlib
        import vm_broker as broker
        text = 'private guidance'
        doc = dict(key='main', bytes=len(text), sha256=hashlib.sha256(text.encode()).hexdigest(), text=text)
        raw = json.dumps([dict(name='testing', description='test', documents=[doc])]).encode()
        spec = dict(workflow=dict(version=1, graph='research', skillsDigest=hashlib.sha256(raw).hexdigest()),
                    graphNode='search', readOnly=True, owned=[], source={})
        hit = dict(skill=dict(name='testing', key='main'))
        miss = dict(skill=dict(name='testing', key='../other'))
        final = dict(answer='done', program='')
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            skills = path.with_name('workflow-skills.json')
            skills.write_bytes(raw)
            skills.chmod(0o600)
            def run():
                return broker.proposal(spec, ['task'], lambda _: {}, evidence_path=path)
            with patch.object(broker, 'ask', side_effect=[miss] + [hit]*5 + [final]) as ask:
                self.assertEqual(run(), final)
                first, second, last = (ask.call_args_list[i].args for i in (0, 1, -1))
                self.assertNotIn(text, first[1])
                self.assertIn('skill_unavailable', second[1])
                self.assertIn(text, last[1])
                self.assertTrue(first[4]['skills'])
                self.assertFalse(last[4].get('skills'))
                self.assertTrue(last[4]['check'])
            with patch.object(broker, 'ask', return_value=hit):
                with self.assertRaisesRegex(ValueError, 'exhausted'):
                    run()
            with patch.object(broker, 'ask', return_value=dict(skill=dict(name='testing', key=42))):
                with self.assertRaisesRegex(ValueError, 'invalid skill query'):
                    run()
            skills.chmod(0o644)
            with self.assertRaisesRegex(ValueError, 'skill_integrity'):
                run()
            skills.chmod(0o600)
            damaged = raw.replace(b'private guidance', b'altered guidance')
            skills.write_bytes(damaged)
            with patch.dict(spec['workflow'], skillsDigest=hashlib.sha256(damaged).hexdigest()):
                with self.assertRaisesRegex(ValueError, 'skill_integrity'):
                    run()
            skills.write_bytes(raw + b' ')
            with patch.object(broker, 'ask') as ask:
                with self.assertRaisesRegex(ValueError, 'skill_integrity'):
                    run()
                ask.assert_not_called()

    def test_skill_queries_are_attempt_local_even_for_hidden_native_and_json_calls(self):
        import hashlib
        import time
        import vm_broker as broker
        from vm_proposal import decode, Rejection

        def query(key, native, enabled):
            args = dict(name='testing', key=key)
            call = dict(name='load_skill', arguments=args)
            block = (dict(type='toolCall', rawArguments=json.dumps(args), **call) if native else
                     dict(type='text', text=json.dumps(call)))
            message = dict(content=[block], stopReason='toolUse' if native else 'stop')
            return decode({}, time.monotonic() + 30, dict(skills=enabled, readOnly=True), message, native)

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            skills = path.with_name('workflow-skills.json')
            for key, native in [('boundaries', True), ('other', False)]:
                docs = [dict(key=k, text=k, bytes=len(k), sha256=hashlib.sha256(k.encode()).hexdigest())
                        for k in ('main', key)]
                raw = json.dumps([dict(name='testing', description='test', documents=docs)]).encode()
                skills.write_bytes(raw)
                skills.chmod(0o600)
                spec = dict(workflow=dict(version=1, graph='research', skillsDigest=hashlib.sha256(raw).hexdigest()),
                            graphNode='search', readOnly=True, owned=[], source={})
                with self.assertRaisesRegex(Rejection, 'schema-policy'):
                    query(key, native, False)
                request = query('boundaries', native, True)
                final = dict(answer='done', program='')
                with patch.object(broker, 'ask', side_effect=[request, final]) as ask:
                    self.assertEqual(broker.proposal(spec, ['task'], evidence_path=path), final)
                    guidance, = json.loads(ask.call_args.args[1])['guidance']
                    self.assertEqual(guidance['remainingLoads'], 5)
                    if key == 'boundaries':
                        self.assertEqual(guidance['text'], key)
                    else:
                        self.assertEqual(guidance['kind'], 'skill_unavailable')
                        self.assertNotIn('boundaries', json.dumps(guidance))
                del spec['workflow']['skillsDigest']
                with patch.object(broker, 'ask', return_value=request) as hidden:
                    with self.assertRaisesRegex(ValueError, 'unavailable or exhausted'):
                        broker.proposal(spec, ['task'], evidence_path=path)
                    self.assertNotIn('skills', hidden.call_args.args[4])

    def test_workflow_pages_share_snapshot_budget(self):
        import vm_broker as broker
        import hashlib
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as root:
            path = Path(root) / 'evidence'
            key = '@wave/history'
            text = '庭' * 9000
            raw = json.dumps({key: text}).encode()
            page = path.with_name('workflow-pages.json')
            page.write_bytes(raw)
            page.chmod(0o600)
            spec = dict(workflow=dict(version=1, graph='build', pagesDigest=hashlib.sha256(raw).hexdigest()),
                        graphNode='implement', readOnly=False, owned=['result'], source={})
            for _ in range(2):
                with patch.object(broker, 'ask', side_effect=[[{'read': key, 'offset': 8192}], {'answer': 'done', 'program': 'pass'}]) as ask:
                    broker.proposal(spec, ['task'], evidence_path=path)
                    self.assertEqual(ask.call_args.args[4]['reads'], 7)
                    self.assertEqual(json.loads(ask.call_args.args[1])['slices'][0]['text'], text[8192:])
                    self.assertEqual(spec['source'], {})
            page.chmod(0o644)
            with self.assertRaisesRegex(ValueError, 'workflow_pages_integrity'):
                broker.proposal(spec, ['task'], evidence_path=path)
            page.chmod(0o600)
            with patch.dict(spec['source'], {key: 'existing'}):
                with self.assertRaisesRegex(ValueError, 'workflow_pages_integrity'):
                    broker.proposal(spec, ['task'], evidence_path=path)
            page.write_bytes(b'{}')
            with self.assertRaisesRegex(ValueError, 'workflow_pages_integrity'):
                broker.proposal(spec, ['task'], evidence_path=path)

    def test_workflow_wire_budget_precedes_provider_launch(self):
        import vm_broker as broker
        spec = dict(model='offline/model', pi='unused', thinking=None, workflow=dict(inputBudget=50))
        with patch.object(broker, 'native_catalog', return_value=False), patch.object(broker, 'schema', return_value=[]), \
                patch.object(broker.subprocess, 'run') as launch:
            with self.assertRaisesRegex(ValueError, 'largest section request'):
                broker.ask(spec, '庭' * 200, 'guide', 0)
            spec['workflow']['inputBudget'] = 4096
            with self.assertRaises(broker.ProposalDeadline):
                broker.ask(spec, '庭' * 200, 'guide', 0)
            launch.assert_not_called()
        policy = dict(node='search', readOnly=True, verdicts=None, reads=0, check=False, services=['lookup'])
        spec['workflow']['graph'] = 'research'
        self.assertIn('2 remaining', broker.workflow_system(spec, policy, 0, 1, ''))
        with self.assertRaisesRegex(ValueError, 'unsupported workflow role'):
            broker.workflow_system(spec, dict(policy, node='implement'), 0, 0, '')

    def test_proof_keeps_snapshot_optional_for_older_attempts(self):
        with tempfile.TemporaryDirectory() as root:
            resource = dict(base_dir=root, run_dir=root, vm_request='vm.json', base_revision='base',
                            acpx_attempt_key='fixture', worker_result='answer', vm_checks=[], vm_exclusions=[])
            for digest in (None, 'a' * 64):
                if digest:
                    resource['vm_snapshot_sha256'] = digest
                config = core.runtime_settle_config(resource, 'coding', None, Path(root) / 'evidence')
                expected = dict(backend='diskless-linux', revision='base', checks=[], excluded=[])
                if digest:
                    expected['snapshotSha256'] = digest
                self.assertEqual(json.loads(config['vmProof']), expected)

    def test_audit_input_identity_and_check_scope(self):
        import vm_broker as broker
        import vm_dispatch as vm
        revision = 'a' * 40
        source = {'a': 'one', 'b': 'two'}
        applied = [{'revision': revision, 'path': 'a'}, {'revision': 'b' * 40, 'path': 'b'}]
        identity = vm.build_identity(revision, source, applied)
        self.assertEqual(identity['projectedPaths'], ['a'])
        self.assertEqual(identity, vm.build_identity(revision, dict(reversed(source.items())), applied))
        self.assertNotEqual(identity['snapshotSha256'], vm.build_identity(revision, {'a': 'other'}, applied)['snapshotSha256'])
        spec = dict(workflow={'version': 1, 'graph': 'build'}, buildInput=identity, graphNode='audit',
                    readOnly=True, source=source, owned=[], verdicts=['PASS', 'FAIL'])
        with patch.object(broker, 'ask', return_value={'answer': 'audit', 'program': ''}) as ask:
            broker.proposal(spec, ['objective'])
            self.assertEqual(json.loads(ask.call_args.args[1])['buildInput'], identity)
            self.assertIn('attempt-local', ask.call_args.args[2])
            self.assertIn('GREEN', ask.call_args.args[2])

    def test_research_citations_and_operational_assessment(self):
        import vm_broker as broker
        for revision in ('a' * 40, 'vm-create-only'):
            spec = dict(workflow={'version': 1, 'graph': 'research'}, revision=revision,
                        graphNode='search', readOnly=True, owned=[], source={})
            with patch.object(broker, 'ask', return_value=dict(answer='partial', program='')) as ask:
                broker.proposal(spec, ['question'])
                request = json.loads(ask.call_args.args[1])
                self.assertEqual(request.get('sourceRevision'), None if revision == 'vm-create-only' else revision)
                self.assertIn('revision and path', ask.call_args.args[2])
                self.assertIn('frozen input key', ask.call_args.args[2])
                self.assertNotIn('submit_review', ask.call_args.args[2])
        assessment = dict(workflow={'version': 1, 'graph': 'operations'}, graphNode='source_search',
                          verdicts=['DONE', 'BLOCKED'], readOnly=True, owned=[], source={})
        with patch.object(broker, 'ask', return_value=dict(answer='missing', program='')) as ask:
            broker.proposal(assessment, ['already executed'])
            instructions = ask.call_args.args[2]
            self.assertIn('already ran', instructions)
            self.assertIn('DONE|BLOCKED', instructions)
            self.assertIn('submit_review', instructions)
            self.assertNotIn('submit_changes', instructions)
            self.assertNotIn('run_check', instructions)

    def test_workflow_role_and_remaining_tools(self):
        import vm_broker as broker
        roles = {'build': ['thinker_plan', 'implement', 'review', 'test', 'audit'],
                 'research': ['thinker_split', 'search', 'thinker_synthesize'],
                 'operations': ['source_search', 'thinker_synthesize', 'audit']}
        for graph, nodes in roles.items():
            for node in nodes:
                writable = node in ('implement', 'source_search')
                spec = dict(workflow={'version': 1, 'graph': graph}, graphNode=node,
                            verdicts=['PASS', 'FAIL'] if node in ('review', 'test', 'audit') else None,
                            readOnly=not writable, owned=['result'] if writable else [], source={})
                final = {'answer': 'observed', 'program': 'pass' if writable else ''}
                with self.subTest(graph=graph, node=node), patch.object(broker, 'ask', side_effect=[{'check': 'pass'}] * 3 + [final]) as ask:
                    broker.proposal(spec, ['objective'], lambda _: {})
                    for i, call in enumerate(ask.call_args_list):
                        payload, system = json.loads(call.args[1]), call.args[2]
                        self.assertEqual(payload['owned'], spec['owned'])
                        self.assertIn(f'{graph}/{node}', system)
                        self.assertIn('Blocked:', system)
                        self.assertIn('Example:', system)
                        if node in ('thinker_plan', 'thinker_split'):
                            self.assertIn('one slice', system)
                            self.assertIn('coordination cost', system)
                        if node == 'thinker_split':
                            self.assertIn('freshness', system)
                            self.assertIn('inclusion criteria', system)
                        if node == 'thinker_synthesize':
                            self.assertIn('disagreement' if graph == 'research' else 'supervisor', system)
                            self.assertIn('submit_answer', system)
                            self.assertNotIn('submit_review', system)
                        self.assertIn('submit_', system)
                        self.assertEqual('run_check' in system, i < 3)
                        if i < 3:
                            self.assertIn(f'{3-i} remaining', system)
                    with patch.object(broker, 'ask', return_value=final) as once:
                        broker.proposal(spec, ['objective'])
                        self.assertNotIn('run_check', once.call_args.args[2])
        with patch.object(broker, 'ask', return_value=final) as legacy:
            del spec['workflow']
            broker.proposal(spec, ['objective'])
            self.assertNotIn('Blocked:', legacy.call_args.args[2])

    def rolling(self, scenario):
        import vm_draft as draft
        now = [1000]
        state = {}
        maxima = [0, 0, 0]
        def capture(path, snapshot):
            encoded = json.dumps(snapshot).encode()
            state.update(json.loads(encoded))
            entries = state['entries']
            sizes = [len(e['text'].encode('utf-16-le')) // 2 for e in entries]
            for size, entry in zip(sizes, entries):
                self.assertLessEqual(size, draft._CAPS[entry['kind']])
            for i, (value, limit) in enumerate(zip((len(encoded), sum(sizes), len(entries)), (104000, 48000, 256))):
                maxima[i] = max(maxima[i], value)
                self.assertLessEqual(value, limit)
        def send(kind, text, end=False, call=1):
            frames = list(draft._frames(call, kind, text))
            yield from frames if end else frames[:-1]
        class Reader(closing):
            def __iter__(self):
                return self.thing
        with tempfile.TemporaryDirectory() as tmp, patch.object(draft, '_write', capture), \
                patch('time.time', side_effect=lambda: now[0] / 1000):
            completed = []
            def run():
                yield from scenario(send, state, now)
                completed.append(True)
            draft._listen(Reader(run()), Path(tmp) / 'vm-draft.json', 'digest')
            self.assertTrue(completed, 'listener stopped before the end of the scenario')
        self.assertTrue(state.get('entries'))
        print(self._testMethodName, 'max bytes/units/fragments', maxima)

    def test_transcript_T1_open_streams_and_clock(self):
        def scenario(send, state, now):
            yield from send('native', '', True)
            self.assertIsNone(state.get('visibleAt'))
            for kind in ('text', 'reasoning'):
                for i in range(3):
                    now[0] += 1000
                    yield from send(kind, f'old-{i}\n' + ('A' * 60 + '\n') * 140 + f'new-{i}\n')
                    text = state['entries'][-1]['text']
                    self.assertTrue(text.endswith(f'new-{i}\n') and f'old-{i}' not in text)
                    self.assertTrue(state['rolled'] and state['truncated'])
                    self.assertEqual(state['visibleAt'], now[0])
                last = state['visibleAt']
                now[0] += 1000
                yield from send('native', '', True)
                yield from send(kind, 'unfinished')
                self.assertEqual(state['visibleAt'], last)
                yield from send(kind, '', True)
                self.assertTrue(state['entries'][-1]['text'].endswith('unfinished'))
                self.assertEqual(state['visibleAt'], now[0])
            yield from send('cli', '', True, 2)
            yield from send('text', 'late\n')
            self.assertEqual((state['entries'], state['visibleAt'], state['truncated']), ([], None, False))
            yield from send('text', 'ok\n', call=2)
            last = now[0]
            now[0] += 1000
            yield from send('text', ' \n', call=2)
            self.assertEqual(state['visibleAt'], last)
            same = 'z' * 8191 + '\n'
            yield from send('text', same, call=2)
            last = now[0]
            now[0] += 1000
            yield from send('text', same, call=2)
            self.assertEqual(state['visibleAt'], last)
            yield from send('tool', 'new-label', True, 2)
            self.assertEqual(state['visibleAt'], now[0])
        self.rolling(scenario)

    def test_transcript_T2_interleaved_and_total(self):
        def scenario(send, state, now):
            yield from send('text', 'oldest\n')
            yield from send('tool', 'interleaved', True)
            yield from send('text', 'a' * 6000 + '\n' + 'newer\n')
            yield from send('reasoning', 'middle\n')
            yield from send('text', 'b' * 6000 + '\n')
            self.assertEqual([e['kind'] for e in state['entries']], ['tool', 'text', 'reasoning', 'text'])
            self.assertEqual(state['entries'][1]['text'], 'newer\n')
            self.assertLessEqual(sum(len(e['text']) for e in state['entries'] if e['kind'] == 'text'), 8192)
            for i in range(8):
                yield from send('tool', 'z' * 19995 + f'end-{i}', True)
                self.assertTrue(state['entries'][-1]['text'].endswith(f'end-{i}'))
            yield from send('text', 'still-live\n', True)
            yield from send('tool', 'new-tool', True)
            self.assertEqual([e['text'] for e in state['entries'][-2:]], ['still-live\n', 'new-tool'])
        self.rolling(scenario)

    def test_transcript_T3_T4_every_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            transcript_boundary(root, 'a' * 64)
            seen = set()
            maxima = [0, 0, 0]
            for file in root.glob('[0-9]*'):
                raw = file.read_bytes()
                state = json.loads(raw)
                body = ''.join(e['text'] for e in state['entries'])
                self.assertFalse(any(leak in body for leak in ('CANARY', '\x1b', '\u202e')), file.name)
                for marker in ('before', 'after', 'safe-end', 'recovered', 'long-end', 'keep', 'final-marker',
                               'unicode-0', 'unicode-1', 'unicode-2', 'unicode-3'):
                    if marker in body:
                        seen.add(marker)
                for i, value in enumerate((len(raw), len(body.encode('utf-16-le')) // 2, len(state['entries']))):
                    maxima[i] = max(maxima[i], value)
            print(self._testMethodName, 'max bytes/units/fragments', maxima)
            self.assertEqual(seen, {'before', 'after', 'safe-end', 'recovered', 'long-end', 'keep', 'final-marker',
                                    'unicode-0', 'unicode-1', 'unicode-2', 'unicode-3'})
            self.assertTrue(all(v <= cap for v, cap in zip(maxima, (104000, 48000, 256))))
            last = json.loads((root / 'vm-draft.json').read_bytes())
            self.assertTrue(last['omitted'] and last['rolled'] and last['truncated'])
            self.assertTrue(any('keep-task' in e['text'] for e in last['entries']))

    def test_transcript_T4_unsafe_overflow_and_failed_write(self):
        import io
        import vm_draft as draft
        events = [[1, 'native', '']]
        def add(kind, text, end=True):
            frames = list(draft._frames(1, kind, text))
            events.extend(json.loads(f) for f in (frames if end else frames[:-1]))
        add('text', 'before\npassword="' + 'x' * 65536 + '\n', False)
        add('tool', 'other-mode')
        add('text', 'HIDDEN_SUFFIX"\n')
        add('text', 'resumed\n')
        states = []
        def capture(path, state):
            if not states:
                states.append(state)
                raise OSError('synthetic publication failure')
            states.append(state)
        with tempfile.TemporaryDirectory() as tmp, patch.object(draft, '_write', capture):
            draft._listen(io.BytesIO(b''.join(json.dumps(f).encode() + b'\n' for f in events)),
                          Path(tmp) / 'vm-draft.json', 'digest')
        self.assertNotIn('HIDDEN_SUFFIX', json.dumps(states))
        self.assertTrue(states[-1]['omitted'])
        self.assertEqual([e['text'] for e in states[-1]['entries']], ['before\n', 'other-mode', 'resumed\n'])

    def test_transcript_T4_tab_overlap_after_rollover(self):
        import vm_draft as draft
        def scenario(send, state, now):
            samples = ('Bearer fake\tCANARY', 'Be\tarer\tother\tCANARY', 'Auth\torization: hidden\n\tCANARY',
                       'Bearer known\tCANARY tail', 'Bearer multi\tline\nCANARY')
            yield from self.check_tab_samples(samples, send, state)
        with patch.object(draft.evidence, '_known', return_value=['fakeCANARY', 'knownCANARY tail', 'multiline\nCANARY']):
            self.rolling(scenario)

    def test_transcript_T4_ambiguous_tabs_after_rollover(self):
        import vm_draft as draft
        def scenario(send, state, now):
            samples = ('prefix\tBearer fake\tCANARY', 'prefix\tAuth\torization: hidden\n\tCANARY',
                       'two words\tBe\tar\ter\tfake\tCANARY',
                       'two words\tProxy-Auth\toriza\ttion: hidden\n first\n\t\tCANARY',
                       'one\ttwo\tSet-Co\tokie: hidden\n\tfirst\n  CANARY',
                       'prefix\tX-API-\tKey: hidden\n \tCANARY')
            yield from self.check_tab_samples(samples, send, state)
        with patch.object(draft.evidence, '_known', return_value=[]):
            self.rolling(scenario)

    def check_tab_samples(self, samples, send, state):
        for call, sample in enumerate(samples, 1):
            yield from send('text', 'x' * 9000 + '\n', call=call)
            self.assertTrue(state['rolled'])
            with self.subTest(sample=sample):
                yield from send('text', '\tbefore-marker\n', call=call)
                for char in sample + '\nsafe-marker\n\t  indented-marker\n':
                    yield from send('text', char, call=call)
                    body = json.dumps(state['entries'])
                    self.assertNotIn('CANARY', body)
                    self.assertNotIn('tail', body)
                for marker in ('before-marker', 'safe-marker', 'indented-marker'):
                    self.assertIn(marker, body)

    def test_transcript_T9_dropped_envelope(self):
        import vm_draft as draft
        write = os.write
        states = []
        def drop(fd, data):
            if b'lose-this' in data:
                raise BlockingIOError()
            return write(fd, data)
        with tempfile.TemporaryDirectory() as tmp, patch.object(draft, '_write', lambda _, s: states.append(s)), \
                patch.object(draft, 'provider_call', return_value=1) as call, patch.object(os, 'write', drop), \
                draft.preview(Path(tmp) / 'vm.json', 'digest'):
            draft.begin(1, False, {})
            draft.publish('request', 'x' * 64 + 'lose-this')
            draft.publish('request', '{"credential":"CANARY"}')
            call.return_value = 2
            draft.begin(2, False, {})
            draft.publish('request', 'recovered')
        self.assertNotIn('CANARY', json.dumps(states))
        self.assertFalse(any(s['entries'] for s in states if s['call'] == 1))
        self.assertIn('recovered', json.dumps(states[-1]))
        self.assertFalse(states[-1]['truncated'])

    def test_transcript_T9_broker_observer_isolation(self):
        import io
        import threading
        import time
        import vm_broker as broker
        import vm_draft as draft
        import vm_progress as progress
        canary = 'DRAFT_ONLY_CANARY'
        def scenario(mode, root):
            path = root / 'acpx/test/vm.json'
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps(dict(model='fixture/model', attempt='test', pi='pi', thinking=None)))
            event = dict(id=1, method='session/prompt', params=dict(sessionId='test', prompt=[dict(text='prompt')]))
            outputs, inputs, drafts = [], [], []
            write = progress._write
            release = threading.Event()
            timed_out = threading.Event()
            activity = threading.Event()
            finished = threading.Event()
            def capture(target, state):
                write(target, state)
                outputs.append((target.name, state))
                if target.name == 'vm-activity.json' and state['lastEventAt']:
                    activity.set()
                if state.get('phase') == 'finished':
                    finished.set()
            def publish(target, state):
                drafts.append(state)
                if mode == 'failed':
                    raise OSError('synthetic publication failure')
                write(target, state)
            def unread(reader, *_):
                with reader:
                    if not release.wait(5):
                        timed_out.set()
            def cli(argv, **kwargs):
                inputs.append((argv, kwargs['input']))
                draft.publish('check', canary)
                if len(inputs) == 1:
                    with progress.activity(True, {}) as writer:
                        os.write(writer, b'.')
                        self.assertTrue(activity.wait(2))
                    if mode == 'unread':
                        draft.publish('check', 'x' * 1000000)
                        self.assertEqual(draft._pipe.get().lost_call, 1)
                return subprocess.CompletedProcess(argv, 0, 'fixture', '')
            def session(path, spec, prompt, tmp):
                try:
                    for _ in range(2):
                        prompt = broker.ask(spec, json.dumps(prompt), 'system', time.monotonic() + 10)
                    return prompt
                finally:
                    release.set()
            out = io.StringIO()
            observer = (lambda *_: nullcontext()) if mode == 'disabled' else draft.preview
            with patch.object(broker, 'preview', observer), patch.object(broker, 'session', session), \
                    patch.object(draft, '_listen', unread if mode == 'unread' else draft._listen), \
                    patch.object(draft, '_write', publish), patch.object(progress, '_write', capture), \
                    patch.object(broker, 'native_catalog', return_value=False), patch.object(broker, 'schema', return_value=[]), \
                    patch.object(broker, 'assistant_message', return_value={'content': []}), \
                    patch.object(broker, 'decode', return_value='authoritative'), patch.object(broker.subprocess, 'run', cli), \
                    patch.object(sys, 'stdin', io.StringIO(json.dumps(event))), patch.object(sys, 'stdout', out):
                self.assertIsNone(broker.serve(path))
                self.assertTrue(finished.wait(2))
            self.assertFalse(timed_out.is_set())
            self.assertEqual(len(inputs), 2)
            self.assertEqual(canary in json.dumps(drafts), mode in ('enabled', 'failed'))
            self.assertEqual(path.with_name('vm-draft.json').exists(), mode == 'enabled')
            # Exercise the graph summary reader against the same private directory.
            graph = subprocess.check_output(['node', '--experimental-strip-types', '--input-type=module', '-e',
                "import {readProgress, renderProgress} from './lib/vm-progress.ts';"
                "console.log(renderProgress(readProgress(process.argv[1], 'test', 'test')))", str(root)],
                cwd=SCRIPTS.parent, text=True)
            self.assertIn('call 2', graph)
            self.assertNotIn(canary, json.dumps([outputs, inputs, out.getvalue(), graph]))
            self.assertIn('end_turn', out.getvalue())
            self.assertIn('authoritative', out.getvalue())
            return inputs, out.getvalue()
        with tempfile.TemporaryDirectory() as tmp:
            baseline = scenario('disabled', Path(tmp))
        for mode in ('enabled', 'unread', 'failed'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                self.assertEqual(scenario(mode, Path(tmp)), baseline)

    def test_transcript_T9_cleanup_preserves_outcome(self):
        import vm_draft as draft
        close = os.close
        def fail(fd):
            close(fd)
            raise OSError('synthetic close failure')
        def worker(path, error):
            with draft.preview(path, 'digest'):
                if error:
                    raise error
                return 'authoritative'
        with tempfile.TemporaryDirectory() as tmp, patch.object(os, 'close', fail):
            path = Path(tmp) / 'vm.json'
            with self.subTest(outcome='success'):
                self.assertEqual(worker(path, None), 'authoritative')
            with self.subTest(outcome='failure'), self.assertRaisesRegex(ValueError, 'worker failure'):
                worker(path, ValueError('worker failure'))
            with self.subTest(outcome='join failure'), patch.object(draft.threading.Thread, 'join', side_effect=RuntimeError):
                self.assertEqual(worker(path, None), 'authoritative')
            with self.subTest(outcome='setup failure'), patch.object(os, 'set_blocking', side_effect=OSError):
                self.assertEqual(worker(path, None), 'authoritative')

    def test_transcript_partial_idle_flush_and_secret_ticks(self):
        import threading
        import time
        import vm_draft as draft
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'providers/pi-agent').mkdir(parents=True)
            (root / 'providers/pi-agent/auth.json').write_text(json.dumps({'test': {'key': 'hunter2-canary-xyz'}}))
            path = root / 'request.json'
            seen = []
            stop = threading.Event()

            def collect():
                while not stop.is_set():
                    try:
                        raw = (root / 'vm-draft.json').read_text()
                        if raw and (not seen or seen[-1] != raw):
                            seen.append(raw)
                    except OSError:
                        pass
                    time.sleep(0.01)

            sampler = threading.Thread(target=collect, daemon=True)
            sampler.start()
            try:
                with patch.object(draft, 'provider_call', return_value=1), draft.preview(path, 'digest'):
                    draft.begin(1, True, {})
                    pipe = draft._pipe.get()
                    def send(mode, text):
                        payload = ''.join(json.dumps([1, mode, text[i:i + 64]]) + '\n' for i in range(0, len(text), 64)) or (json.dumps([1, mode, '']) + '\n')
                        for line in payload.splitlines(True):
                            os.write(pipe.fd, line.encode())
                    send('reasoning', 'Investigating parser boundaries without newline')
                    deadline = time.monotonic() + 2.5
                    while time.monotonic() < deadline:
                        texts = [e['text'] for s in map(json.loads, seen) for e in s.get('entries', [])]
                        if any('Investigating parser' in t for t in texts):
                            break
                        time.sleep(0.02)
                    texts = [e['text'] for s in map(json.loads, seen) for e in s.get('entries', [])]
                    self.assertTrue(any('Investigating parser' in t for t in texts), f'idle partial line never published: {texts}')
                    time.sleep(0.35)
                    partial_states = list(seen)
                    send('reasoning', ' and finishing the last words now')
                    deadline = time.monotonic() + 2.5
                    while time.monotonic() < deadline:
                        texts = [e['text'] for s in map(json.loads, seen) for e in s.get('entries', [])]
                        if any('Investigating parser boundaries without newline and finishing the last words' in t for t in texts):
                            break
                        time.sleep(0.02)
                    final_mid = [e['text'] for s in map(json.loads, seen) for e in s.get('entries', []) if e['kind'] == 'reasoning']
                    self.assertTrue(any('Investigating parser boundaries without newline and finishing the last words' in t for t in final_mid), final_mid)
                    for t in final_mid:
                        self.assertEqual(t.count('Investigating parser'), 1, t)
                    send('reasoning', '')

                    secrets = [
                        'Authorization: Bearer canary-bearer-secret-12345\n',
                        'config = {"api_key": "canary-key-secret-98765"} done_marker\n',
                        '-----BEGIN PRIVATE KEY-----\ncanary-pem-secret-body\n-----END PRIVATE KEY-----\n',
                        'https://user:canary-pass-secret@example.invalid/x done_marker\n',
                        'value is hunter2-canary-xyz next_marker\n',
                    ]
                    for text in secrets:
                        pos = 0
                        while pos < len(text):
                            step = text[pos:pos + 7]
                            os.write(pipe.fd, json.dumps([1, 'reasoning', step]).encode() + b'\n')
                            pos += 7
                            time.sleep(0.06)
                        time.sleep(0.3)
            finally:
                stop.set()
                sampler.join(1)
            all_text = '\n'.join(e['text'] for raw in seen for e in json.loads(raw).get('entries', []))
            texts_only = [e['text'] for raw in seen for e in json.loads(raw).get('entries', [])]
            for canary in ('canary-bearer-secret-12345', 'canary-key-secret-98765', 'canary-pem-secret-body', 'canary-pass-secret', 'hunter2-canary-xyz'):
                self.assertNotIn(canary, all_text)
                grams = {canary[i:i + 5] for i in range(len(canary) - 4)}
                leaked = [g for g in grams if any(g in t for t in texts_only)]
                self.assertEqual(leaked, [], f'secret fragment leaked for {canary}: {leaked[:4]}')
            self.assertIn('done_marker', all_text)
            self.assertIn('next_marker', all_text)

    def test_transcript_is_lossy_private_and_redacted(self):
        import io
        import vm_draft as draft
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / 'vm-draft.json'
            auth = root / 'providers/pi-agent/auth.json'
            auth.parent.mkdir(parents=True)
            auth.write_text(json.dumps({'test': {'key': 'synthetic-canary'}}))
            def replay(*frames):
                events = [[1, 'native', '']] + [list(f) for f in frames]
                draft._listen(io.BytesIO(b''.join(json.dumps(e).encode() + b'\n' for e in events)), target, 'digest')
                self.assertEqual(target.stat().st_mode & 0o777, 0o600)
                return json.loads(target.read_text())
            state = replay([1, 'request', '{"task":'], [1, 'request', ' "build"}'], [1, 'request', ''],
                           [1, 'reasoning', 'think'], [1, 'reasoning', 'ing\n'],
                           [1, 'text', 'safe\n'], [1, 'text', 'synthetic-'], [1, 'text', 'canary\n'],
                           [1, 'text', '\x1b[31mred\n'], [1, 'text', '\u202eoverride\n'],
                           [1, 'tool', '{"name":"run_check","arguments":{"check":"print(1)"}}'], [1, 'tool', ''],
                           [1, 'proposal', '{"answer":"ok","program":""}'], [1, 'proposal', ''])
            self.assertEqual([e['kind'] for e in state['entries']], ['request', 'reasoning', 'text', 'tool', 'proposal'])
            by = {e['kind']: e['text'] for e in state['entries']}
            self.assertEqual(by['request'], '{"task": "build"}')
            self.assertEqual(by['reasoning'], 'thinking\n')
            self.assertIn('safe\n', by['text'])
            self.assertIn('[redacted]', by['text'])
            self.assertNotIn('synthetic-canary', by['text'])
            self.assertNotIn('\x1b', by['text'])
            self.assertNotIn('\u202e', by['text'])
            self.assertIn('run_check', by['tool'])
            self.assertIn('print(1)', by['tool'])
            self.assertEqual(by['proposal'], '{"answer":"ok","program":""}')
            self.assertFalse(state['truncated'])
            self.assertEqual(replay([1, 'text', 'Caf'], [1, 'text', 'é\nunfinished'])['entries'][0]['text'], 'Café\n')
            self.assertTrue(replay([1, 'text', 'x' * 8193], [1, 'text', ''])['truncated'])
            draft._listen(io.BytesIO(b'[2,"native",""]\n[1,"text","late"]\n'), target, 'digest')
            state = json.loads(target.read_text())
            self.assertEqual((state['call'], state['entries']), (2, []))
            with draft.preview(root / 'request', 'digest'), patch('vm_draft.os.write', side_effect=BlockingIOError):
                self.assertEqual(draft.begin(1, True, {}), {})
                draft.publish('request', 'x')

    def test_private_failed_program_evidence(self):
        import base64
        from vm_evidence import record
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            auth = root / 'providers/pi-agent/auth.json'
            auth.parent.mkdir(parents=True)
            secret = 'private-test+credential/987'
            auth.write_text(json.dumps({'test': {'key': secret}}))
            encoded = base64.b64encode(secret.encode()).decode()
            output = ('Traceback (most recent call last):\n  File "src/a.py", line 8\nTypeError: expected text\n'
                      'Authorization: Basic header-canary\nCookie: sid=cookie-canary; a=2\n'
                      '-----BEGIN PRIVATE KEY-----\nkey-canary\n-----END PRIVATE KEY-----\n'
                      'postgres://dev:db-canary@localhost /Users/test/private.txt\n' + encoded)
            spec = dict(attempt='test', source={'a.py': 'old\n'}, owned=['a.py'])
            tree = {'a.py': base64.b64encode(b'new\n').decode(), 'other.py': 'aGlkZGVu'}
            request = dict(spec, command='print(42)\n# ' + secret, kind='execute')
            record(root / 'vm.json', dict(request, kind='check'), tree, 2, 'expected 4, got 3')
            record(root / 'vm.json', request, tree, 1, output)
            (root / 'worker.stderr.txt').write_text('-----BEGIN PRIVATE KEY-----\n' + 'x' * 4200 + '\nkey-canary\n-----END PRIVATE KEY-----')
            (root / 'worker.stdout.ndjson').write_text(json.dumps({'text': 'a' * 480 + secret}) + '\n')
            (root / 'worker-result.json').write_text(json.dumps({'nested': {'password': 'password-canary'}, 'answer': secret}))
            resource = dict(vm_request=str(root / 'vm.json'), acpx_attempt_key='test', attempt_dir=tmp, run_dir=tmp)
            path = core.write_failure_diagnostics(resource, 'VM settlement refused: journal.ambiguous-launch')
            raw = path.read_text()
            for private in (secret, encoded, 'canary', '/Users/test', 'hidden', 'other.py'):
                self.assertNotIn(private, raw)
            data = json.loads(raw)['untrustedDebugEvidence']
            self.assertNotIn('private-test', raw)
            self.assertEqual(data['checks'][0]['output'], 'expected 4, got 3')
            self.assertEqual(data['execution']['status'], 1)
            self.assertIn('print(42)', data['execution']['program'])
            self.assertIn('src/a.py", line 8\nTypeError: expected text', data['execution']['output'])
            self.assertIn('-old\n+new', data['execution']['patch'])
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            resource['acpx_attempt_key'] = 'another'
            self.assertNotIn('untrustedDebugEvidence', json.loads(core.write_failure_diagnostics(resource, 'failed').read_text()))

    def test_settlement_diagnostics_before_cleanup(self):
        import vm_dispatch as vm
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'vm.json'
            spec = dict(attempt='test', policy=vm.POLICY, source={}, revision='base',
                        readOnly=False, owned=['expected.py'])
            path.write_text(json.dumps(spec))
            request = dict(spec, kind='execute', command='secret-canary')
            path.with_suffix('.execution').write_text(json.dumps(request))
            resource = dict(vm_request=str(path), acpx_attempt_key='test', base_revision='base',
                            read_only=False, agent='worker', node='implement', attempt_dir=tmp, run_dir=tmp)
            (root / 'worker-result.json').write_text(json.dumps({'answer': 'probe'}))
            vm.recover(path.with_suffix('.db'), request, lambda: {}, None)
            reasons = []
            def abort(_, current):
                retained = core.write_failure_diagnostics(current, 'later cleanup error')
                bundle = json.loads(retained.read_text())
                reasons.append(bundle['reason'])
                self.assertNotIn('secret-canary', retained.read_text())
                if len(reasons) == 1:
                    detail = bundle['untrustedDebugEvidence']['settlement']
                    self.assertIn('ValueError: missing owned edit', detail)
                    self.assertIn('stopped_tree.py', detail)
                    self.assertNotIn(str(Path(__file__).parent), detail)
                return []
            with patch.object(core, 'wait_for_settled_agent'), patch.object(core, 'abort_acpx_attempt', abort):
                for error, code in [(None, 'inventory.missing-owned-edit'),
                                    (ValueError('unowned change'), 'inventory.unowned-change'),
                                    (ValueError('invalid tree digest'), 'journal.tree-digest'),
                                    (ValueError('VM attempt binding mismatch'), 'request.binding'),
                                    (ValueError('missing owned edit secret-canary'), 'validation.unknown')]:
                    ctx = patch.object(vm, 'collect', side_effect=error) if error else nullcontext()
                    with ctx, self.assertRaises(core.DelegateError) as caught:
                        core.settle_runtime_attempt(root, resource.copy())
                    expected = 'VM settlement refused: ' + code
                    self.assertEqual(str(caught.exception), expected)
                    self.assertEqual(reasons[-1], expected)
                    self.assertFalse((root / 'runtime-settlement-worker.json').exists())

    def test_cli_transcript_request_and_proposal_parity(self):
        import vm_broker as broker
        import vm_draft as draft
        states, requests = [], []
        def publish(_, state):
            states.append(state)
        def kinds(state):
            return [e['kind'] for e in state['entries']]
        def cli(argv, **kwargs):
            requests.append((argv, kwargs))
            if len(requests) == 2:
                # The listener thread publishes asynchronously and its first write is the
                # empty initial state; wait for the latest snapshot to carry the request
                # instead of accepting any historical state that once did.
                latest_transcript_with(states, 'request')
            return subprocess.CompletedProcess(argv, 0, 'private-envelope', '')
        spec = dict(model='fixture/model', pi='pi', thinking=None)
        message = {'content': [{'type': 'text', 'text': '{"answer":"a","program":""}'}]}
        with tempfile.TemporaryDirectory() as tmp, patch.object(draft, '_write', publish), \
                patch.object(draft, 'provider_call', return_value=1), \
                patch.object(broker, 'native_catalog', return_value=False), patch.object(broker, 'schema', return_value=[]), \
                patch.object(broker, 'assistant_message', return_value=message), patch.object(broker, 'decode', return_value='same'), \
                patch.object(broker.subprocess, 'run', cli), patch.object(broker.time, 'monotonic', return_value=1):
            path = Path(tmp) / 'vm.json'
            for enabled in (False, True):
                with patch.object(broker, 'provider_call', return_value=1), draft.preview(path, 'digest') if enabled else nullcontext():
                    payload = json.dumps({'task': 'prompt', 'guidance': [{'text': 'private-guidance'}]})
                    self.assertEqual(broker.ask(spec, payload, 'system', 50), 'same')
            self.assertEqual(requests[0], requests[1])
            latest_transcript_with(states, 'proposal')
            # Parity is not enough: the request must still be present at the later checkpoint.
            self.assertIn('request', kinds(states[-1]), 'the request vanished from the proposal snapshot')
            self.assertNotIn('private-envelope', json.dumps(states))
            self.assertIn('private-guidance', requests[-1][1]['input'])
            self.assertNotIn('private-guidance', json.dumps(states))

    def test_transcript_request_missing_from_proposal_snapshot_fails(self):
        """Negative control: a request that disappears must fail, not pass on history."""
        states = [
            {'entries': [{'kind': 'request', 'text': 'asked'}]},
            {'entries': [{'kind': 'proposal', 'text': 'proposed'}]},
        ]
        latest = latest_transcript_with(states, 'proposal')
        self.assertNotIn('request', [entry['kind'] for entry in latest['entries']])
        with self.assertRaises(AssertionError):
            self.assertIn('request', [entry['kind'] for entry in latest['entries']],
                          'the request vanished from the proposal snapshot')

    def test_transcript_never_delivered_request_times_out(self):
        """A never-delivered request must time out rather than hang or pass."""
        states = [{'entries': []}]
        with self.assertRaises(AssertionError):
            latest_transcript_with(states, 'request', attempts=3)

    def test_transcript_delayed_delivery_after_empty_initial_state_passes(self):
        """The empty first write is not a failure when the request arrives shortly after."""
        import threading
        import time
        states = [{'entries': []}]
        def deliver():
            time.sleep(0.05)
            states.append({'entries': [{'kind': 'request', 'text': 'asked'}]})
        thread = threading.Thread(target=deliver)
        thread.start()
        try:
            latest = latest_transcript_with(states, 'request')
            self.assertIn('request', [entry['kind'] for entry in latest['entries']])
        finally:
            thread.join()

    def test_rejected_proposal_stays_visible(self):
        import time
        import vm_broker as broker
        import vm_draft as draft
        from vm_proposal import Rejection
        states = []
        def publish(_, state):
            states.append(state)
        def kinds(state):
            return [e['kind'] for e in state['entries']]
        def cli(argv, **kwargs):
            return subprocess.CompletedProcess(argv, 0, 'rejected-envelope', '')
        spec = dict(model='fixture/model', pi='pi', thinking=None)
        message = {'content': [{'type': 'text', 'text': '{"answer":"bad"}'}]}
        with tempfile.TemporaryDirectory() as tmp, patch.object(draft, '_write', publish), \
                patch.object(draft, 'provider_call', return_value=1), \
                patch.object(broker, 'native_catalog', return_value=False), patch.object(broker, 'schema', return_value=[]), \
                patch.object(broker, 'assistant_message', return_value=message), \
                patch.object(broker, 'decode', side_effect=Rejection('syntax')), \
                patch.object(broker.subprocess, 'run', cli), patch.object(broker.time, 'monotonic', return_value=1), \
                patch.object(broker, 'provider_call', return_value=1):
            path = Path(tmp) / 'vm.json'
            with draft.preview(path, 'digest'):
                with self.assertRaises(Rejection):
                    broker.ask(spec, 'prompt', 'system', 50)
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline and not any('proposal' in kinds(s) for s in states):
                time.sleep(0.01)
            self.assertTrue(any('proposal' in kinds(s) for s in states))
            self.assertTrue(any('answer' in e['text'] and 'bad' in e['text'] for s in states for e in s['entries'] if e['kind'] == 'proposal'))
            self.assertNotIn('rejected-envelope', json.dumps(states))

    def test_transcript_redacts_credential_shapes_and_bounds_total(self):
        import io
        import vm_draft as draft
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / 'vm-draft.json'
            (root / 'providers/pi-agent').mkdir(parents=True)
            (root / 'providers/pi-agent/auth.json').write_text(json.dumps({'test': {'key': 'unused'}}))
            def replay(*frames):
                events = [[1, 'native', '']] + [list(f) for f in frames]
                draft._listen(io.BytesIO(b''.join(json.dumps(e).encode() + b'\n' for e in events)), target, 'digest')
                return json.loads(target.read_text())
            secret_text = ('-----BEGIN PRIVATE KEY-----\nkey-canary\n-----END PRIVATE KEY-----\n'
                           'Authorization: Bearer bearer-canary\n'
                           'sk-ant-canary0123456789\n'
                           'https://user:pass@example.invalid/x\n'
                           '/Users/davidepugliese/secret.py\n'
                           'password=hunter2\n')
            text = replay([1, 'text', secret_text], [1, 'text', ''])['entries'][0]['text']
            for leak in ('key-canary', 'bearer-canary', 'sk-ant-canary', 'user:pass', '/Users/davidepugliese', 'hunter2'):
                self.assertNotIn(leak, text)
            self.assertIn('[redacted]', text)
            self.assertIn('[host-path]', text)
            code = replay([1, 'tool', '{"name":"run_check","arguments":{"check":"print(1)"}}'], [1, 'tool', ''])
            self.assertIn('print(1)', code['entries'][0]['text'])
            big = replay(*[[1, 'proposal', 'x' * 16384], [1, 'proposal', '']] * 4)
            self.assertTrue(big['truncated'])
            self.assertLessEqual(sum(len(e['text']) for e in big['entries']), 48000)

    def test_transcript_canary_matrix_every_split_with_idle_ticks(self):
        import threading
        import time
        import vm_draft as draft
        canaries = [
            ('bearer', 'Authorization: Bearer canarybearer7777', ('canarybearer7777',)),
            ('quoted assignment', 'password = "quotedcanary8888"', ('quotedcanary8888',)),
            ('sk- token', 'sk-canarysk0000111122223333', ('canarysk0000', 'sk-canarysk')),
            ('sk-ant- token', 'sk-ant-canaryant000044445555', ('canaryant0000', 'sk-ant-canary')),
            ('URL userinfo', 'https://canaryuser:canarypass6666@example.invalid/x', ('canarypass6666', 'canaryuser')),
            ('PEM key', '-----BEGIN PRIVATE KEY-----\npemcanaryline1abc\npemcanaryline2def\n-----END PRIVATE KEY-----', ('pemcanaryline1', 'pemcanaryline2')),
            ('folded header', 'X-Api-Key: foldedhdrAAAA0000\r\n foldedtailBBBB1111', ('foldedhdrAAAA', 'foldedtailBBBB')),
            ('multiline known', 'knownfirst9999\nknownsecond8888', ('knownfirst9999', 'knownsecond8888')),
        ]
        old_idle = draft._IDLE_SECONDS
        orig_write = draft._write
        published = []
        def capture(target_arg, state):
            published.append(dict(state))
            return orig_write(target_arg, state)
        draft._IDLE_SECONDS = 0.002
        draft._write = capture
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                target = root / 'vm-draft.json'
                (root / 'providers/pi-agent').mkdir(parents=True)
                (root / 'providers/pi-agent/auth.json').write_text(json.dumps({'token': 'knownfirst9999\nknownsecond8888'}))
                cases = []
                meta = {}
                next_call = [500]

                def add_case(name, leaks, line):
                    call_no = next_call[0]
                    next_call[0] += 1
                    cases.append(call_no)
                    meta[call_no] = (name, leaks)
                    return call_no

                whole_cases = []
                for name, secret, leaks in canaries:
                    line = 'Start safe ' + secret + ' end safe'
                    whole_cases.append((add_case(name, leaks, line), line))
                split_cases = []
                for name, secret, leaks in canaries:
                    line = 'Start safe ' + secret + ' end safe'
                    for cut in range(1, len(line)):
                        call_no = add_case(name, leaks, line)
                        split_cases.append((call_no, line[:cut], line[cut:]))

                r_fd, w_fd = os.pipe()
                def feed():
                    try:
                        for call_no, text in whole_cases:
                            os.write(w_fd, (json.dumps([call_no, 'text', text]) + '\n').encode())
                            os.write(w_fd, (json.dumps([call_no, 'text', '']) + '\n').encode())
                        for call_no, first, second in split_cases:
                            os.write(w_fd, (json.dumps([call_no, 'text', first]) + '\n').encode())
                            time.sleep(0.005)
                            os.write(w_fd, (json.dumps([call_no, 'text', second]) + '\n').encode())
                            os.write(w_fd, (json.dumps([call_no, 'text', '']) + '\n').encode())
                            time.sleep(0.0015)
                    finally:
                        os.close(w_fd)
                thread = threading.Thread(target=feed)
                thread.start()
                draft._listen(os.fdopen(r_fd, 'rb'), target, 'digest')
                thread.join()

                by_call = {}
                for state in published:
                    by_call.setdefault(state['call'], []).append(state)
                for call_no in cases:
                    snaps = by_call.get(call_no, [])
                    self.assertTrue(snaps, f'case {call_no} published nothing')
                    name, leaks = meta[call_no]
                    for snap in snaps:
                        raw = json.dumps(snap)
                        for leak in leaks:
                            self.assertNotIn(leak, raw, f'{name} call {call_no} leaked {leak} in {raw[:300]}')
                    final_text = ''.join(e['text'] for e in snaps[-1]['entries'])
                    self.assertIn('Start safe', final_text, f'{name} call {call_no} lost safe prefix')
        finally:
            draft._IDLE_SECONDS = old_idle
            draft._write = orig_write

    def test_native_activity_is_live_private_and_call_bound(self):
        import hashlib
        import time
        import vm_broker as broker
        import vm_draft as draft
        import vm_progress as progress
        writers = []
        digest = hashlib.sha256(b'private-attempt').hexdigest()

        def snapshot(call, seen):
            for _ in range(200):
                if target.exists():
                    state = json.loads(target.read_bytes())
                    if state['call'] == call and (state['lastEventAt'] is not None) == seen:
                        self.assertEqual(state, dict(attempt=digest, call=call, lastEventAt=state['lastEventAt']))
                        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
                        return state['lastEventAt']
                time.sleep(0.01)
            self.fail('missing live activity snapshot')

        def run(argv, *, env, pass_fds, **kwargs):
            fd = int(env['WAVE_ACTIVITY_FD'])
            writers.append(fd)
            self.assertFalse(os.get_blocking(fd))
            self.assertEqual(set(pass_fds), {int(env['WAVE_DRAFT_FD']), fd})
            call = len(writers)
            snapshot(call, False)
            if call == 2:
                raise subprocess.TimeoutExpired(argv, 1)
            before = time.time_ns() // 1_000_000
            os.write(fd, b'.')
            self.assertGreaterEqual(snapshot(call, True), before)
            return subprocess.CompletedProcess(argv, 0, 'envelope', '')

        spec = dict(model='fixture/model', pi='pi', providerNode='node', thinking=None)
        with tempfile.TemporaryDirectory() as tmp, patch.object(broker, 'native_catalog', return_value=True), \
                patch.object(broker.subprocess, 'run', run), patch.object(broker, 'assistant_message', return_value={}), \
                patch.object(broker, 'decode', return_value='same'):
            path = Path(tmp) / 'vm.json'
            target = path.with_name('vm-activity.json')
            with progress.tracking(path, 'private-attempt'), draft.preview(path, digest):
                self.assertEqual(broker.ask(spec, 'prompt', 'system', time.monotonic() + 10), 'same')
                with self.assertRaises(OSError):
                    os.get_blocking(writers[-1])
                progress.mark('check')
                with self.assertRaises(subprocess.TimeoutExpired):
                    broker.ask(spec, 'prompt', 'system', time.monotonic() + 10)
                with self.assertRaises(OSError):
                    os.get_blocking(writers[-1])

            wait_for_finished_progress(path.parent)

    def test_activity_discards_stale_calls_and_retains_only_latest(self):
        import vm_progress as progress
        state = dict(attempt='digest', calls=1, phase='provider')
        observer = progress._Activity(Path('vm.json'), state)
        observer.observe(1, None)
        for timestamp in range(1000):
            observer.observe(1, timestamp)
        self.assertEqual(observer.latest, dict(attempt='digest', call=1, lastEventAt=999))
        state['phase'] = 'check'
        observer.observe(1, 1000)
        self.assertEqual(observer.latest['lastEventAt'], 999)
        state.update(calls=2, phase='provider')
        observer.observe(2, None)
        observer.observe(1, 1001)
        self.assertEqual(observer.latest, dict(attempt='digest', call=2, lastEventAt=None))

    def test_activity_pipe_failure_and_cli_leave_milestones_unchanged(self):
        import threading
        import vm_progress as progress
        sequences = []
        for native, broken in [(True, False), (True, True), (False, False)]:
            finished = threading.Event()
            milestones = []

            def capture(path, state):
                if path.name == 'vm-progress.json':
                    milestones.append((state['sequence'], state['phase'], state['calls']))
                    if state['phase'] == 'finished':
                        finished.set()

            with tempfile.TemporaryDirectory() as tmp, patch.object(progress, '_write', capture):
                with progress.tracking(Path(tmp) / 'vm.json', 'key'):
                    progress.mark('provider')
                    env = {}
                    with patch.object(os, 'pipe', side_effect=OSError) if broken else nullcontext(), \
                            progress.activity(native, env) as writer:
                        if native and not broken:
                            os.write(writer, b'.')
                        else:
                            self.assertIsNone(writer)
                            self.assertEqual(env, {})
                    progress.mark('returned')
                    progress.mark('check')
                    progress.mark('check_return')
                self.assertTrue(finished.wait(2))
            sequences.append(milestones)
        # Coalescing may skip intermediate writes; the terminal cumulative state must not differ.
        for captured in sequences:
            self.assertEqual(captured[-1], (6, 'finished', 1))
            self.assertEqual([s for s, _, _ in captured], sorted({s for s, _, _ in captured}))
            self.assertTrue(all(a[0] < b[0] for a, b in zip(captured, captured[1:])))

    def test_progress_counters_and_slow_or_broken_observer(self):
        import threading
        import vm_broker as broker
        import vm_progress as progress

        secret = 'secret-canary'
        spec = dict(attempt='attempt', source={secret: 'x' * 48001}, readOnly=True,
                    owned=[], interactive=[secret])
        batch = [dict(read=secret, offset=i) for i in [0, 0, 1, 2, 3, 4, 5, 6]]
        replies = [broker.Rejection('syntax'), batch, dict(service=secret, message=secret),
                   dict(check=secret), dict(answer=secret, program='')]
        histories = []
        for slow in (False, True):
            resume, done = threading.Event(), threading.Event()
            events = []
            def write(path, event):
                if slow:
                    resume.wait(5)
                events.append(event)
                if event['phase'] == 'finished':
                    done.set()
                if slow:
                    raise OSError(secret)
            with patch.object(progress, '_write', write), patch.object(broker, 'ask', side_effect=replies) as ask:
                with progress.tracking(Path('vm.json'), secret):
                    answer = broker.proposal(spec, [secret], lambda _: {}, lambda *_: secret)
                self.assertEqual(answer, replies[-1])
                self.assertEqual([c.args[-1]['reads'] for c in ask.call_args_list], [8, 8, 0, 0, 0])
                histories.append([(c.args[1], c.args[2], c.args[-1]) for c in ask.call_args_list])
                if slow:
                    self.assertFalse(done.is_set())
                resume.set()
                self.assertTrue(done.wait(2))
            self.assertNotIn(secret, json.dumps(events))
            # Latest-value delivery: intermediate phases may coalesce, but order, terminal
            # bypass and the cumulative counters survive skipped sequence numbers (M03).
            order = ['preparing', 'indexed', 'rejected', 'correcting', 'reads', 'service',
                     'service_return', 'check', 'check_return', 'submitted', 'finished']
            phases = [e['phase'] for e in events]
            self.assertEqual(phases[-1], 'finished')
            self.assertEqual(phases, [p for p in order if p in phases])
            self.assertTrue(all(a['sequence'] < b['sequence'] for a, b in zip(events, events[1:])))
            final = events[-1]
            self.assertEqual(final['sequence'], 11)
            self.assertEqual((final['reason'], final['correction'], final['reads'], final['repeats']),
                             ('syntax', True, 8, 1))
        self.assertEqual(*histories)

    def test_progress_timeout_never_reports_return_or_leaks_exception(self):
        import threading
        import vm_progress as progress
        done = threading.Event()
        events = []
        def write(path, event):
            events.append(event)
            if event['phase'] == 'failed':
                done.set()
        with tempfile.TemporaryDirectory() as root, patch.object(progress, '_write', write):
            with self.assertRaises(TimeoutError), progress.tracking(Path(root) / 'vm.json', 'secret'):
                progress.mark('provider')
                raise TimeoutError('secret')
            self.assertTrue(done.wait(2))
        # The terminal failure always reaches disk; coalesced intermediates keep order and counts.
        phases = [e['phase'] for e in events]
        self.assertEqual(phases[-1], 'failed')
        self.assertNotIn('returned', phases)
        self.assertEqual(phases, [p for p in ['preparing', 'provider', 'failed'] if p in phases])
        self.assertEqual(events[-1]['sequence'], 3)
        self.assertNotIn('secret', json.dumps(events))

    def test_provider_diagnostic_only_accepts_a_fixed_category_or_http_status(self):
        import time
        from vm_broker import ask, ProviderFailure
        spec = {'model': 'claude-code/fixture', 'providerNode': 'node', 'pi': 'pi', 'thinking': None}
        with patch.dict(os.environ, {'CLAUDE_CODE_OAUTH_TOKEN': 'synthetic'}, clear=True):
            for stderr, expected in [('VM provider HTTP 401\n', 'HTTP 401'),
                                     ('VM provider HTTP 429 rate limited\n', 'HTTP 429 rate limited'),
                                     ('VM provider stream failed\n', 'stream failed'),
                                     ('VM provider stream failed: event model_not_found\n', 'stream failed: event model_not_found'),
                                     ('VM provider stream failed: event private\n', 'request failed'),
                                     ('VM provider HTTP 401\nsecret\n', 'request failed'),
                                     ('secret', 'request failed')]:
                failure = subprocess.CompletedProcess([], 1, '', stderr)
                with patch('vm_broker.subprocess.run', return_value=failure), self.assertRaises(ProviderFailure) as caught:
                    ask(spec, '{}', 'system', time.monotonic() + 10)
                self.assertEqual(str(caught.exception), 'VM provider ' + expected)

    def test_proposal_deadline_survives_broker_without_subprocess_arguments(self):
        import vm_broker as broker
        spec = dict(model='fixture/model', pi='pi', thinking=None, source={}, owned=[], readOnly=True)
        expired = subprocess.TimeoutExpired(['private-argument'], 1)
        for boundary in (patch('vm_proposal.run', side_effect=expired),
                         patch.object(broker.subprocess, 'run', side_effect=expired),
                         patch.object(broker.time, 'monotonic', side_effect=[0, 4000])):
            with boundary, self.assertRaisesRegex(broker.ProviderFailure, '^VM proposal deadline exceeded$'):
                broker.proposal(spec, 'task')

    def test_broker_json_boundaries(self):
        import vm_broker as broker
        spec = dict(model='fixture/model', pi='pi', thinking=None, source={}, owned=[], readOnly=True)
        final = dict(answer='a\u2028b\u0085c\u2029d', program='')
        def tool(name, **args):
            return json.dumps(dict(name=name, arguments=args), ensure_ascii=False)
        text = tool('submit_answer', answer=final['answer'])

        def reply(value):
            message = dict(provider='fixture', model='model', role='assistant', stopReason='stop',
                           content=[dict(type='text', text=value)])
            line = json.dumps(dict(type='message_end', message=message), ensure_ascii=False)
            return subprocess.CompletedProcess([], 0, line + '\n', '')

        for value in (text, '  ' + text + '\n'):
            with patch.object(broker.subprocess, 'run', return_value=reply(value)) as run:
                self.assertEqual(broker.proposal(spec, 'task'), final)
                self.assertEqual(run.call_count, 1)
        plan = 'Plan: edit "screen.py"\n```json\n{"check":"not a command"}\n```'
        marked = reply(tool('submit_answer', answer=plan))
        with patch.object(broker.subprocess, 'run', side_effect=[marked]) as run:
            self.assertEqual(broker.proposal(spec, 'task', self.fail), dict(answer=plan, program=''))
            self.assertIn('submit_answer', run.call_args.args[0][-1])
        with patch.object(broker.subprocess, 'run', return_value=marked):
            with self.assertRaises(broker.ProviderFailure):
                broker.proposal(dict(spec, readOnly=False), 'task')
        markdown = '## Slices\n1. Read the spec\n2. Implement\n```json\n{"check":"never"}\n```'
        for invalid in [markdown, '```json\n' + text + '\n```', 'WAVE_FINAL\n' + plan, tool('run_check', check='pass', extra=True)]:
            with patch.object(broker.subprocess, 'run', return_value=reply(invalid)), self.assertRaises(broker.ProviderFailure):
                broker.proposal(spec, 'task', self.fail)
        indexed = dict(spec, source={'one': 'a' * 48001, 'two': 'second'})
        reads = [{'read': 'one', 'offset': 0}, {'read': 'two', 'offset': 0}]
        for batch in (tool('read_files', reads=reads),):
            with patch.object(broker.subprocess, 'run', side_effect=[reply(batch), marked]) as run:
                self.assertEqual(broker.proposal(indexed, 'task')['answer'], plan)
                self.assertEqual([s['path'] for s in json.loads(run.call_args.kwargs['input'])['slices']], ['one', 'two'])
        for batch in (reads + [{'check': 'never'}], reads + [{'read': 'one', 'offset': i} for i in range(1, 8)],
                      reads + [{'read': '../missing', 'offset': 0}], reads + [{'read': 'two', 'offset': 6}]):
            with patch.object(broker.subprocess, 'run', return_value=reply(tool('read_files', reads=batch))):
                with self.assertRaises((ValueError, broker.ProviderFailure)):
                    broker.proposal(indexed, 'task', self.fail)
        with patch.object(broker.subprocess, 'run', return_value=reply(markdown)):
            with self.assertRaises(broker.ProviderFailure):
                broker.proposal(dict(spec, readOnly=False), 'task')
        bad = reply('private prose ' + text)
        with patch.object(broker.subprocess, 'run', side_effect=[bad, marked]) as run:
            self.assertEqual(broker.proposal(spec, 'task')['answer'], plan)
            self.assertIn('previous reply was invalid', run.call_args.args[0][-1])
        with patch.object(broker.subprocess, 'run', side_effect=[bad, reply(text)]) as run:
            self.assertEqual(broker.proposal(spec, 'task'), final)
            first, second = run.call_args_list
            self.assertEqual(first.kwargs['input'], second.kwargs['input'])
            self.assertNotIn('private prose', str(second))
            self.assertLessEqual(second.kwargs['timeout'], first.kwargs['timeout'])
        with patch.object(broker.subprocess, 'run', side_effect=[bad, reply(tool('run_check', check='test')), bad]) as run:
            checks = []

            def check(program):
                checks.append(program)
                return {'status': 0, 'output': ''}

            with self.assertRaisesRegex(broker.ProviderFailure, r'^VM provider invalid proposal \(syntax then syntax\)$'):
                broker.proposal(spec, 'task', check)
            self.assertEqual(checks, ['test'])
            self.assertEqual(run.call_count, 3)
        for stream in ('private', '', '{}', 'null', '[]'):
            with patch.object(broker.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, stream, '')) as run:
                with self.assertRaisesRegex(broker.ProviderFailure, '^VM provider invalid event stream$'):
                    broker.proposal(spec, 'task')
                self.assertEqual(run.call_count, 1)

    def test_shared_correction_matrix(self):
        import vm_broker as broker
        spec = dict(source={'file': 'x' * 50000}, owned=[], readOnly=False)
        first = dict(read='file', offset=0)
        final = dict(program='pass', answer='done')
        errors = [[first, dict(read='absent', offset=0)], [first, dict(read='file', offset=50000)],
                  broker.Rejection('blocks'), broker.Rejection('syntax')]
        for prefix in ([], [[dict(read='file', offset=1)]]):
            for bad in errors:
                for follow in [final, *errors]:
                    turns = [*prefix, bad, follow, final]
                    with self.subTest(prefix=len(prefix), bad=bad, follow=follow), patch.object(broker, 'ask', side_effect=turns) as ask:
                        if follow == final:
                            self.assertEqual(broker.proposal(spec, 'task'), final)
                        else:
                            with self.assertRaises((broker.ProviderFailure, ValueError)):
                                broker.proposal(spec, 'task')
                        self.assertEqual(ask.call_count, len(prefix) + 2)
                        before, after = [call.args for call in ask.call_args_list[-2:]]
                        self.assertEqual(json.loads(before[1])['slices'], json.loads(after[1])['slices'])
                        self.assertEqual(after[4]['reads'], 8 - len(prefix) - (2 if isinstance(bad, list) else 0))

    def test_normalize_before_private_redaction(self):
        import vm_evidence
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            auth = root / 'providers/pi-agent/auth.json'
            auth.parent.mkdir(parents=True)
            auth.write_text(json.dumps({'key': 'SECRET123'}))
            clean = vm_evidence.sanitizer(root)
            self.assertEqual(clean({'pass\x01word': 'hidden'}), {'password': vm_evidence.MASK})
            path = root / 'vm.json'
            request = dict(kind='execute', attempt='test', source={}, owned=[], command='SECRET\x01123')
            vm_evidence.record(path, request, {}, 1, 'SEC\x85RET123 SECRET\x7f123 pass\x02word=hidden')
            raw = path.with_suffix('.debug').read_text()
            self.assertNotIn('SECRET123', raw)
            self.assertNotIn('hidden', raw)
            self.assertIn(vm_evidence.MASK, raw)

    def test_input_debug_preserves_context_before_truncation(self):
        import base64
        import vm_evidence
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            encoded = base64.b64encode('prefix-fragment-tail πλ'.encode()).decode()
            request = dict(kind='execute', attempt='test', source={'a.py': 'old\n'}, owned=['a.py'],
                           command='print(42) # frag\x01ment ' + encoded, inputs={'sample': encoded})
            tree = {'a.py': base64.b64encode(b'new fragment\n').decode()}
            for kind in ('check', 'execute'):
                vm_evidence.record(path, dict(request, kind=kind), tree, 1, 'TypeError: fragment πλ')
            state = vm_evidence.load(path, 'test')
            for entry in (state['execution'], state['checks'][0]):
                self.assertIn('print(42)', entry['program'])
                self.assertIn('TypeError:', entry['output'])
                self.assertIn('-old\n+new', entry['patch'])
                for private in ('fragment', encoded, 'πλ'):
                    self.assertNotIn(private, str(entry))
            request['command'] = 'x' * (vm_evidence.LIMIT - 4) + 'fragment'
            vm_evidence.record(path, request, {}, 1, '')
            self.assertNotIn('frag', vm_evidence.load(path, 'test')['execution']['program'])
            request['inputs'] = {'tiny': 'YQ==', 'other': 'cmVk'}
            vm_evidence.record(path, request, {}, 1, 'ared!')
            self.assertEqual(vm_evidence.load(path, 'test')['execution']['output'], vm_evidence.MASK + '!')
            request['inputs'] = {'bad': '!'}
            vm_evidence.record(path, request, {}, 1, 'sensitive')
            self.assertEqual(vm_evidence.load(path, 'test')['execution']['output'], vm_evidence.MASK)

    def test_input_fragments_never_enter_guest_debug(self):
        import vm_evidence
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            for kind in ('check', 'execute'):
                request = dict(kind=kind, source={}, owned=[], attempt='test', command='print("fragment")', inputs={'sample': 'ZnJhZ21lbnQ='})
                vm_evidence.record(path, request, {}, 1, 'fragment')
            debug = vm_evidence.load(path, 'test')
            self.assertEqual(debug['execution']['status'], 1)
            self.assertEqual(debug['checks'][0]['status'], 1)
            self.assertNotIn('fragment', str(debug))

    def test_named_input_guidance_and_private_rejections(self):
        import vm_broker as broker
        import vm_evidence
        spec = dict(source={'file': 'x' * 50000, 'asset': '\0binary'}, inputs={'journeys': 'input-canary'},
                    owned=[], readOnly=False, attempt='test', images='unused')
        final = dict(program='pass', answer='done')
        def choose(_, payload, system, deadline, policy):
            data = json.loads(payload)
            self.assertEqual(data['runtimeOnlyInputs'], ['journeys'])
            self.assertIn('run_check', system)
            self.assertNotIn('input-canary', payload + system)
            return final if data['checks'] else {'check': 'open("/inputs/journeys").read()'}
        with patch.object(broker, 'ask', side_effect=choose), patch.object(broker, 'mark') as marks:
            self.assertEqual(broker.proposal(spec, 'task', lambda _: dict(status=0, output='ok')), final)
            self.assertNotIn('correcting', str(marks.call_args_list))
        for key, namespace in [('journeys', 'declared-input'), ('/inputs/journeys', 'declared-input'),
                               ('asset', 'tracked-but-absent'), ('/tmp/key-canary', 'unknown')]:
            def reject(*args):
                if 'batch rejected' not in args[2]:
                    return [dict(read=key, offset=0)]
                self.assertEqual('named input' in args[2].lower().split('batch rejected')[-1], namespace == 'declared-input')
                if namespace == 'declared-input':
                    self.assertIn('run_check', args[2].split('batch rejected')[-1])
                return broker.decode({}, 0, {}, dict(content=[dict(type='thinking'), dict(type='text', text='draft-canary'),
                                     dict(type='toolCall', rawArguments='token-canary'), dict(type='toolCall')]), True)
            with tempfile.TemporaryDirectory() as tmp, patch.object(broker, 'ask', side_effect=reject) as ask, patch.object(broker, 'mark') as marks:
                path = Path(tmp) / 'vm.json'
                with self.assertRaisesRegex(broker.ProviderFailure, 'snapshot.unknown-key then blocks'):
                    broker.session(path, spec, 'task', Path(tmp))
                data = vm_evidence.load(path, 'test')
                self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in data['proposalRejections']], [
                    dict(call=1, reason='snapshot.unknown-key', namespace=namespace),
                    dict(call=2, reason='blocks', shape='text+toolCall+toolCall')])
                self.assertNotIn('canary', str(data) + str(marks.call_args_list) + ask.call_args.args[2])
                self.assertIsNone(vm_evidence.load(path, 'another-attempt'))
                resource = dict(vm_request=str(path), acpx_attempt_key='test', attempt_dir=tmp, run_dir=tmp)
                bundle = core.write_failure_diagnostics(resource, 'VM provider invalid proposal (snapshot.unknown-key then blocks)')
                raw = bundle.read_text()
                self.assertNotIn('canary', raw)
                self.assertEqual(json.loads(raw)['untrustedDebugEvidence'], data)

    def test_indexed_read_correction_is_atomic_and_budgeted(self):
        import vm_broker as broker
        spec = dict(source={'dir/file': 'x' * 50000, 'empty': '', 'asset': '\0binary'}, owned=[], readOnly=False)
        first = dict(read='dir/file', offset=0)
        final = dict(answer='ok', program='pass')
        for name, offset, code in [('secret-canary', 0, 'snapshot.unknown-key'), ('asset', 0, 'snapshot.unknown-key'),
                                   ('empty', 0, 'snapshot.invalid-offset'), ('dir/file', 50000, 'snapshot.invalid-offset')]:
            bad = [first, dict(read=name, offset=offset)]
            with patch.object(broker, 'ask', side_effect=[bad, [first], final]) as ask, patch.object(broker, 'mark') as mark, \
                    tempfile.TemporaryDirectory() as tmp:
                import vm_evidence
                path = Path(tmp) / 'vm.json'
                self.assertEqual(broker.proposal(dict(spec, attempt='fixture'), 'task', evidence_path=path), final)
                if code == 'snapshot.invalid-offset':
                    self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in vm_evidence.load(path, 'fixture')['proposalRejections']], [dict(call=1, reason=code)])
                original, retry, done = [c.args for c in ask.call_args_list]
                self.assertEqual(original[3], retry[3])
                self.assertEqual([c[4]['reads'] for c in (original, retry, done)], [8, 6, 5])
                self.assertEqual(json.loads(retry[1])['slices'], [])
                self.assertIn('item 2', retry[2])
                self.assertIn(code, retry[2])
                self.assertNotIn('secret-canary', retry[2])
                self.assertNotIn(code, done[2])
                self.assertEqual(len(json.loads(done[1])['slices']), 1)
                mark.assert_any_call('reads', reads=3, repeats=0)
        with patch.object(broker, 'ask', side_effect=[[dict(read='missing', offset=0)] * 8, final]) as ask:
            self.assertEqual(broker.proposal(spec, 'task'), final)
            self.assertEqual(ask.call_args.args[4]['reads'], 0)
        for category in ('syntax', 'blocks'):
            with patch.object(broker, 'ask', side_effect=[[dict(read='missing', offset=0)], broker.Rejection(category)]) as ask:
                with self.assertRaisesRegex(broker.ProviderFailure, 'snapshot.unknown-key then ' + category):
                    broker.proposal(spec, 'task')
                self.assertEqual(ask.call_count, 2)

    def test_repeated_snapshot_reads_reuse_content_and_spend_the_read_budget(self):
        import vm_broker as broker
        spec = dict(model='fixture/model', pi='pi', thinking=None, graphNode='implement',
                    source={'file': 'abc' * 18000, 'other': 'second'}, owned=['file'], readOnly=False)

        def reply(name, **args):
            text = json.dumps(dict(name=name, arguments=args))
            message = dict(provider='fixture', model='model', role='assistant', stopReason='stop',
                           content=[dict(type='text', text=text)])
            return subprocess.CompletedProcess([], 0, json.dumps(dict(type='message_end', message=message)), '')

        first = dict(read='file', offset=0)
        batch = reply('read_files', reads=[first, dict(read='other', offset=0)])
        repeat = reply('read_files', reads=[first])
        overlap = reply('read_files', reads=[first, dict(read='file', offset=1), first, first, first])
        final = reply('submit_changes', answer='ok', program='pass')
        missing = reply('read_files', reads=[dict(read='../not-in-inventory', offset=0)])
        with patch.object(broker.subprocess, 'run', side_effect=[missing, batch, final]) as run:
            self.assertEqual(broker.proposal(spec, 'task')['answer'], 'ok')
            retry, done = run.call_args_list[1:]
            self.assertIn('snapshot.unknown-key', retry.args[0][-1])
            self.assertNotIn('../not-in-inventory', str(retry))
            self.assertEqual([s['path'] for s in json.loads(done.kwargs['input'])['slices']], ['file', 'other'])
        with patch.object(broker.subprocess, 'run', side_effect=[batch, repeat, overlap, final]) as run:
            self.assertEqual(broker.proposal(spec, 'task')['answer'], 'ok')
            turns = run.call_args_list
            self.assertEqual(json.loads(turns[1].kwargs['input'])['slices'], json.loads(turns[2].kwargs['input'])['slices'])
            self.assertIn('already supplied', turns[2].args[0][-1])
            payload = json.loads(turns[3].kwargs['input'])
            self.assertEqual([(s['path'], s['offset']) for s in payload['slices']], [('file', 0), ('other', 0), ('file', 1)])
            self.assertEqual(payload['slices'][-1]['text'], spec['source']['file'][1:8193])
            schemas = [json.loads(t.args[0][-1].split('matching one schema: ')[1]) for t in turns]
            self.assertEqual([s[0]['parameters']['properties']['reads']['maxItems'] for s in schemas[:-1]], [8, 6, 5])
            self.assertEqual([tool['name'] for tool in schemas[-1]], ['submit_changes'])
        with tempfile.TemporaryDirectory() as tmp, patch.object(broker.subprocess, 'run', return_value=repeat) as run:
            import vm_evidence
            path = Path(tmp) / 'vm.json'
            spec['attempt'] = 'fixture'
            with self.assertRaisesRegex(broker.ProviderFailure, 'schema-policy then schema-policy'):
                broker.proposal(spec, 'task', evidence_path=path)
            self.assertEqual(run.call_count, 10)
            self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in vm_evidence.load(path, 'fixture')['proposalRejections']], [
                dict(call=n, reason='schema-policy', detail='tool-unavailable') for n in (9, 10)])
            guidance = run.call_args.args[0][-1].split('previous reply')[1]
            self.assertIn('tool-unavailable', guidance)
            self.assertIn('submit_changes', guidance)
            self.assertNotIn('read_files', guidance)

    def test_pi_reasons_survive_capture_without_echoing_rejected_data(self):
        import io
        import vm_broker as broker
        spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, graphNode='implement',
                    source={'file': 'x' * 48001}, owned=['file'], readOnly=False)
        event = dict(id=2, method='session/prompt', params=dict(sessionId='fixture', prompt=[dict(text='task')]))
        secret = 'canary-do-not-log'

        def reply(text, count=1, stop='stop'):
            message = dict(provider='fixture', model='model', role='assistant', stopReason=stop,
                           content=[dict(type='text', text=text)] * count)
            return subprocess.CompletedProcess([], 0, json.dumps(dict(type='message_end', message=message)), '')

        read = reply(json.dumps(dict(name='read_files', arguments=dict(reads=[dict(read='file', offset=0)]))))
        bad = reply('{"name":"' + secret + '","arguments":{}}')
        duplicate = reply('{"name":"' + secret + '","name":"b"}')
        syntax = reply('{"name":')
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            path.write_text(json.dumps(spec))
            import vm_evidence
            missing = reply(json.dumps(dict(name='submit_changes', arguments=dict(answer=secret))))
            with patch.object(broker.subprocess, 'run', side_effect=[bad, read, missing]) as run:
                with self.assertRaisesRegex(broker.ProviderFailure, 'schema-policy then schema-policy'):
                    broker.proposal(spec, 'task', evidence_path=path)
                self.assertEqual(run.call_count, 3)
                self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in vm_evidence.load(path, 'fixture')['proposalRejections']], [
                    dict(call=1, reason='schema-policy', detail='tool-unavailable'),
                    dict(call=3, reason='schema-policy', detail='missing-field')])
                self.assertNotIn(secret, str(run.call_args_list))
            capture = Path(tmp) / 'worker.stdout.ndjson'
            for replies, expected in [([bad, read, duplicate], 'schema-policy then duplicate-key'),
                                      ([syntax, bad], 'syntax then schema-policy'),
                                      ([reply(secret, 2), reply('{"program":"' + secret + '"}')], 'blocks then envelope'),
                                      ([reply(secret, stop='length')], 'stop'),
                                      ([duplicate, reply(secret, stop='length')], 'duplicate-key then stop')]:
                output = io.StringIO()
                with patch.object(broker.sys, 'stdin', io.StringIO(json.dumps(event))), patch.object(broker.sys, 'stdout', output), \
                        patch.object(broker, 'execute', side_effect=lambda _, s, p: broker.proposal(s, p, self.fail)), \
                        patch.object(broker.subprocess, 'run', side_effect=replies) as run:
                    broker.serve(path)
                self.assertEqual(run.call_count, len(replies))
                self.assertNotIn(secret, output.getvalue() + str(run.call_args_list))
                capture.write_text(output.getvalue())
                self.assertEqual(core.vm_provider_failure({'attempt_dir': tmp}), f'VM provider invalid proposal ({expected})')
                if len(replies) == 3:
                    self.assertIn('schema-policy', run.call_args_list[1].args[0][-1])
                    self.assertNotIn('previous reply', run.call_args_list[2].args[0][-1])
            with patch('vm_proposal.run', side_effect=OSError(secret)), patch.object(broker.subprocess, 'run') as run:
                with self.assertRaisesRegex(broker.ProviderFailure, r'^VM provider invalid proposal \(validator-failure\)$'):
                    broker.proposal(spec, 'task')
                run.assert_not_called()

        check = reply(json.dumps(dict(name='run_check', arguments=dict(check='pass'))))
        final = reply(json.dumps(dict(name='submit_changes', arguments=dict(answer='ok', program='pass'))))
        with patch.object(broker.subprocess, 'run', side_effect=[syntax, read, check, final]) as run:
            checks = []
            self.assertEqual(broker.proposal(spec, 'task', lambda p: checks.append(p) or {'status': 0})['answer'], 'ok')
            self.assertEqual(checks, ['pass'])
            prompt = run.call_args_list[1].args[0][-1]
            self.assertIn('syntax', prompt)
            self.assertIn('Escape quotes', prompt)
            self.assertEqual(run.call_args_list[0].kwargs['input'], run.call_args_list[1].kwargs['input'])
            self.assertLessEqual(run.call_args_list[1].kwargs['timeout'], run.call_args_list[0].kwargs['timeout'])
            self.assertEqual([t['name'] for t in json.loads(prompt.split('matching one schema: ')[1])],
                             ['read_files', 'run_check', 'submit_changes'])

    def test_exhausted_tools_are_not_advised_and_service_does_not_reset_correction(self):
        import vm_broker as broker
        import vm_evidence
        spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, source={}, owned=[],
                    readOnly=False, interactive=['fixture'])

        def reply(name, **args):
            text = json.dumps(dict(name=name, arguments=args))
            message = dict(provider='fixture', model='model', role='assistant', stopReason='stop',
                           content=[dict(type='text', text=text)])
            return subprocess.CompletedProcess([], 0, json.dumps(dict(type='message_end', message=message)), '')

        check = reply('run_check', check='pass')
        service = reply('call_service', service='fixture', message='ping')
        final = reply('submit_changes', answer='ok', program='pass')
        for replies in ([check] * 4 + [service, check], [check] * 3 + [service] * 4 + [final]):
            with tempfile.TemporaryDirectory() as tmp, patch.object(broker.subprocess, 'run', side_effect=replies) as run:
                path = Path(tmp) / 'vm.json'
                checks, exchanges = [], []
                def propose():
                    return broker.proposal(spec, 'task', lambda p: checks.append(p) or {},
                                           lambda s, m: exchanges.append((s, m)) or 'ok', evidence_path=path)
                if replies[-1] is check:
                    with self.assertRaisesRegex(broker.ProviderFailure, 'schema-policy then schema-policy'):
                        propose()
                    calls = [4, 6]
                    self.assertEqual(exchanges, [('fixture', 'ping')])
                else:
                    self.assertEqual(propose(), dict(answer='ok', program='pass'))
                    calls = [7]
                    self.assertEqual(exchanges, [('fixture', 'ping')] * 3)
                    self.assertNotIn('call_service', run.call_args.args[0][-1])
                self.assertEqual(checks, ['pass'] * 3)
                self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in vm_evidence.load(path, 'fixture')['proposalRejections']], [
                    dict(call=n, reason='schema-policy', detail='tool-unavailable') for n in calls])
                guidance = run.call_args_list[calls[0]].args[0][-1]
                self.assertIn('tool-unavailable', guidance)
                self.assertNotIn('run_check', guidance)
                self.assertIn('submit_changes', guidance)

    def test_rejection_context_carries_capability_counts_offered_class_and_size_bucket(self):
        import time
        import vm_broker as broker
        import vm_evidence

        spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, graphNode='implement',
                    source={'ui/screen.tsx': 'x' * 48500, 'ui/locale.json': '{"label":"Hola"}'},
                    owned=['ui/screen.tsx', 'ui/locale.json'], readOnly=False, interactive=['fixture'])
        secret = 'canary-do-not-log'

        def raw_reply(payload):
            text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
            message = dict(provider='fixture', model='model', role='assistant', stopReason='stop',
                           content=[dict(type='text', text=text)])
            return json.dumps(dict(type='message_end', message=message)) + '\n'

        def run_with(payloads, check=None, interactive=None):
            body = dict(spec, interactive=interactive) if interactive is not None else spec
            with tempfile.TemporaryDirectory() as tmp:
                evidence = Path(tmp) / 'vm-progress.json'
                with patch.object(broker.subprocess, 'run',
                                  side_effect=[subprocess.CompletedProcess([], 0, raw_reply(p), '') for p in payloads]):
                    try:
                        broker.proposal(body, ['ui task'], check=check, evidence_path=evidence)
                    except Exception as exc:
                        state = vm_evidence.load(evidence, 'fixture') or {}
                        return type(exc).__name__, str(exc), state.get('proposalRejections'), json.dumps(state, ensure_ascii=False)
                self.fail('expected proposal failure')

        # A name never in Wave's catalog is 'unknown'; run_check with check=None is 'not-offered'.
        bad_unknown = dict(name='canary-do-not-log', arguments={'x': 1})
        read_ok = dict(name='read_files', arguments={'reads': [{'read': 'ui/locale.json', 'offset': 0}]})
        missing = dict(name='submit_changes', arguments={'answer': secret})
        kind, message, rejections, dumped = run_with([bad_unknown, read_ok, missing])
        self.assertEqual(kind, 'ProviderFailure', message)
        self.assertEqual(message, 'VM provider invalid proposal (schema-policy then schema-policy)')
        self.assertEqual(rejections, [
            dict(call=1, reason='schema-policy', detail='tool-unavailable', offered='unknown',
                 remaining=dict(reads=8, checks=3, services=3), size='lt-4k'),
            dict(call=3, reason='schema-policy', detail='missing-field', offered='offered',
                 remaining=dict(reads=7, checks=3, services=3), size='lt-4k'),
        ])
        self.assertNotIn(secret, dumped)
        self.assertNotIn('canary-do-not-log', dumped)
        self.assertNotIn('locale.json', dumped)

        # run_check is a known Wave tool not currently offered (check=None), then an oversized syntax error.
        oversized = '{"name":"' + ('x' * 5000)
        kind, message, rejections, dumped = run_with([
            dict(name='run_check', arguments={'check': 'x'}), oversized])
        self.assertEqual(kind, 'ProviderFailure', message)
        self.assertEqual(message, 'VM provider invalid proposal (schema-policy then syntax)')
        self.assertEqual(rejections, [
            dict(call=1, reason='schema-policy', detail='tool-unavailable', offered='not-offered',
                 remaining=dict(reads=8, checks=3, services=3), size='lt-4k'),
            dict(call=2, reason='syntax', offered='unknown',
                 remaining=dict(reads=8, checks=3, services=3), size='4k-32k'),
        ])

        # Boundary sizes map to fixed buckets; invalid context fields are omitted field-by-field by the writer.
        self.assertEqual(broker.size_bucket(0), 'lt-4k')
        self.assertEqual(broker.size_bucket(4095), 'lt-4k')
        self.assertEqual(broker.size_bucket(4096), '4k-32k')
        self.assertEqual(broker.size_bucket(32767), '4k-32k')
        self.assertEqual(broker.size_bucket(32768), '32k-128k')
        self.assertEqual(broker.size_bucket(131071), '32k-128k')
        self.assertEqual(broker.size_bucket(131072), '128k+')
        with tempfile.TemporaryDirectory() as tmp:
            evidence = Path(tmp) / 'vm-progress.json'
            vm_evidence.record_rejection(evidence, 'fixture', 1, 'syntax',
                                         context={'offered': secret, 'size': 'huge',
                                                  'remaining': dict(reads=99, checks=0, services=0)})
            vm_evidence.record_rejection(evidence, 'fixture', 2, 'syntax',
                                         context={'offered': 'offered', 'size': 'bogus',
                                                  'remaining': dict(reads=2, checks=1, services=0)})
            state = vm_evidence.load(evidence, 'fixture')
            self.assertEqual(state['proposalRejections'], [
                dict(call=1, reason='syntax'),
                dict(call=2, reason='syntax', offered='offered', remaining=dict(reads=2, checks=1, services=0)),
            ])
            self.assertNotIn(secret, json.dumps(state))

        for raw, expected in [(0, 'lt-4k'), (4095, 'lt-4k'), (4096, '4k-32k'), (32767, '4k-32k'), (32768, '32k-128k'), (131071, '32k-128k'), (131072, '128k+')]:
            self.assertEqual(broker.size_bucket(raw), expected)

    def test_rendered_prompt_schema_matches_validator(self):
        import time
        import vm_broker as broker
        import vm_proposal

        spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, graphNode='implement',
                    source={'ui/a.tsx': 'x' * 48500}, owned=['ui/a.tsx'], readOnly=False, interactive=['fixture'])
        import vm_evidence

        real_schema = broker.schema
        real_ask = broker.ask
        turn_policies = []

        def tracking_ask(*args, **kw):
            policy = args[4] if len(args) > 4 else kw.get('policy')
            turn_policies.append(dict(policy))
            return real_ask(*args, **kw)

        calls = [
            dict(name='run_check', arguments={'check': '1+1'}),
            dict(name='call_service', arguments={'service': 'fixture', 'message': 'ping'}),
            dict(name='run_check', arguments={'check': '2+2'}),
            dict(name='run_check', arguments={'check': '3+3'}),
            dict(name='run_check', arguments={'check': '4+4'}),  # checks exhausted -> not-offered rejection
            dict(name='submit_changes', arguments={'answer': 'ok', 'program': 'pass'}),
        ]
        prompts = []
        with tempfile.TemporaryDirectory() as tmp:
            evidence = Path(tmp) / 'vm-progress.json'
            with patch.object(broker, 'ask', side_effect=tracking_ask), \
                    patch.object(broker.subprocess, 'run', side_effect=[
                        subprocess.CompletedProcess([], 0, json.dumps(dict(
                            type='message_end',
                            message=dict(provider='fixture', model='model', role='assistant', stopReason='stop',
                                         content=[dict(type='text', text=json.dumps(c))]))) + '\n') for c in calls
                    ]) as run:
                content = broker.proposal(
                    spec, ['ui task'], check=lambda p: {'status': 0},
                    exchange=lambda service, message: {'status': 'ok'}, evidence_path=evidence)
            self.assertEqual(content, dict(answer='ok', program='pass'))
            for i in range(len(calls)):
                argv = run.call_args_list[i].args[0]
                system = argv[argv.index('--system-prompt') + 1]
                prompts.append(json.loads(system.split('matching one schema: ')[1]))
            rejections = vm_evidence.load(evidence, 'fixture')['proposalRejections']

        self.assertEqual(len(rejections), 1)
        self.assertEqual(rejections[0], dict(
            call=5, reason='schema-policy', detail='tool-unavailable', offered='not-offered',
            remaining=dict(reads=8, checks=0, services=2), size='lt-4k'))

        turn_catalogs = [real_schema(spec, time.monotonic() + 60, policy=p) for p in turn_policies]
        self.assertEqual(len(prompts), 6)
        self.assertEqual(len(turn_catalogs), len(prompts))
        for i, prompt in enumerate(prompts):
            self.assertEqual(prompt, turn_catalogs[i], f'turn {i + 1} rendered prompt matches validator schemas')

        first_prompt = prompts[0]
        names = [t['name'] for t in first_prompt]
        for expected in ('read_files', 'run_check', 'call_service', 'submit_changes'):
            self.assertIn(expected, names)
        self.assertNotIn('run_check', [t['name'] for t in prompts[-1]])

        for catalog in (first_prompt, prompts[-1]):
            submit_tool = next(t for t in catalog if t['name'] == 'submit_changes')
            self.assertEqual(submit_tool['parameters']['required'], ['answer', 'program'])
            self.assertFalse(submit_tool['parameters'].get('additionalProperties', False))
            for tool in catalog:
                tname = tool['name']
                sample = {
                    'read_files': {'reads': [{'read': 'ui/a.tsx', 'offset': 0}]},
                    'run_check': {'check': 'pass'},
                    'call_service': {'service': 'fixture', 'message': 'ping'},
                    'submit_changes': {'answer': 'ok', 'program': 'pass'},
                }[tname]
                checker = (
                    'import { Value } from "typebox/value";'\
                    'const schema = JSON.parse(process.argv[1]); const args = JSON.parse(process.argv[2]);'\
                    'const bad = JSON.parse(process.argv[3]);'\
                    'process.stdout.write(JSON.stringify([Value.Check(schema, args), Value.Check(schema, bad)]));'
                )
                missing_args = {k: v for k, v in sample.items() if k != tool['parameters']['required'][-1]}
                proc = subprocess.run(['node', '--input-type=module', '-e', checker, json.dumps(tool['parameters']),
                                       json.dumps(sample), json.dumps(missing_args)],
                                      cwd=SCRIPTS.parent, capture_output=True, text=True, timeout=30, check=True)
                self.assertEqual(json.loads(proc.stdout), [True, False], f'{tname} parity')

    def test_multifile_ui_fixture_tiny_and_realistic_edits_and_invalid_never_execute(self):
        import time
        import vm_broker as broker

        files = {
            'ui/screen.tsx': 'import React from "react";\n\nexport function Screen() {\n  return <h1 title="Cáceres">Cáceres</h1>;\n}\n',
            'ui/theme.css': '.title {\n  color: #123456;\n}\n',
            'ui/locale.json': '{\n  "greeting": "Cáceres",\n  "quote": "She said \\"hi\\""\n}\n',
            'ui/other.ts': 'export const untouched = 42;\n',
            'README.md': 'Fixture README — untouched.\n',
            'ui/vendor-data.txt': 'v' * 48500,
        }
        owned = ['ui/screen.tsx', 'ui/theme.css', 'ui/locale.json']
        spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, graphNode='implement',
                    source=files, owned=owned, readOnly=False, interactive=[])
        read_three = dict(name='read_files', arguments={'reads': [
            {'read': 'ui/screen.tsx', 'offset': 0},
            {'read': 'ui/theme.css', 'offset': 0},
            {'read': 'ui/locale.json', 'offset': 0},
        ]})

        tiny_answer = 'Update locale greeting to Albacete.'
        tiny_program = (
            'from pathlib import Path\n'
            'p = Path("ui/locale.json")\n'
            's = p.read_text(encoding="utf-8")\n'
            'assert s.count("Cáceres") == 1\n'
            'p.write_text(s.replace("Cáceres", "Albacete"), encoding="utf-8")\n'
        )

        rich_tsx = (
            'import React from "react";\n\n'
            'export function Screen({ name = "Cáceres" }: { name?: string }) {\n'
            '  const note = "Zürich — nested \\"quote\\" and backslash \\\\ newline \\n end";\n'
            '  return <section className="title" data-note={note} title={`${name} · ${note.length}`}>{name} — 東京</section>;\n'
            '}\n'
        )
        rich_css = '.title {\n  color: #0a58ca;\n  content: "Cáceres \\"zurich\\"";\n  /* slash \\ and newline */\n}\n'
        rich_json = '{\n  "greeting": "Cáceres",\n  "city": "Zürich — 東京",\n  "path": "C:\\\\tmp\\\\demo\\n"\n}\n'
        rich_answer = 'Updated Screen.tsx, theme.css and locale.json with "Cáceres" labels and \\n paths.'
        rich_program = (
            'from pathlib import Path\n'
            f'Path("ui/screen.tsx").write_text({rich_tsx!r}, encoding="utf-8")\n'
            f'Path("ui/theme.css").write_text({rich_css!r}, encoding="utf-8")\n'
            f'Path("ui/locale.json").write_text({rich_json!r}, encoding="utf-8")\n'
        )
        tiny_expected = dict(files, **{'ui/locale.json': files['ui/locale.json'].replace('Cáceres', 'Albacete')})
        rich_expected = dict(files, **{'ui/screen.tsx': rich_tsx, 'ui/theme.css': rich_css, 'ui/locale.json': rich_json})

        def check_bytes(label, directory, expected):
            actual = {}
            for p in sorted(Path(directory).rglob('*')):
                if p.is_file():
                    actual[str(p.relative_to(directory))] = p.read_text(encoding='utf-8')
            self.assertEqual(actual, expected, label)

        def run_accepted(program, expected, label):
            with tempfile.TemporaryDirectory() as d:
                for rel, text in files.items():
                    fp = Path(d) / rel
                    fp.parent.mkdir(parents=True, exist_ok=True)
                    fp.write_text(text, encoding='utf-8')
                subprocess.run([sys.executable, '-B', '-c', program], cwd=d, check=True, capture_output=True, timeout=20)
                # Remove __pycache__ artifacts if any script imported local modules (none here).
                for pyc in Path(d).rglob('__pycache__'):
                    import shutil
                    shutil.rmtree(pyc)
                check_bytes(label, d, expected)
                self.assertFalse((Path(d) / 'CANARY_EXECUTED').exists())

        def envelope(name, arguments):
            return json.dumps(dict(name=name, arguments=arguments), ensure_ascii=False)

        def propose(replies, check=None):
            with tempfile.TemporaryDirectory() as tmp:
                evidence = Path(tmp) / 'vm-progress.json'
                payloads = [subprocess.CompletedProcess([], 0, json.dumps(dict(
                    type='message_end',
                    message=dict(provider='fixture', model='model', role='assistant', stopReason='stop',
                                 content=[dict(type='text', text=r)]))) + '\n', '') for r in replies]
                with patch.object(broker.subprocess, 'run', side_effect=payloads):
                    content = broker.proposal(spec, ['ui task'], check=check, evidence_path=evidence)
                import vm_evidence
                state = vm_evidence.load(evidence, 'fixture') or {}
                return content, state

        c_tiny, s_tiny = propose([envelope('read_files', read_three['arguments']),
                                  envelope('submit_changes', {'answer': tiny_answer, 'program': tiny_program})])
        self.assertEqual(c_tiny, dict(answer=tiny_answer, program=tiny_program))
        self.assertNotIn('proposalRejections', s_tiny)
        run_accepted(c_tiny['program'], tiny_expected, 'tiny edit exact bytes')

        c_rich, s_rich = propose([envelope('read_files', read_three['arguments']),
                                  envelope('submit_changes', {'answer': rich_answer, 'program': rich_program})])
        self.assertEqual(c_rich, dict(answer=rich_answer, program=rich_program))
        self.assertNotIn('proposalRejections', s_rich)
        run_accepted(c_rich['program'], rich_expected, 'rich TSX/CSS/JSON edit exact bytes')

        # Invalid JSON (substring salvage trap carrying destructive Python) never executes and recovers once.
        bad_truncated = '{"name":"submit_changes","arguments":{"answer":"x","program":"Path(\'CANARY_EXECUTED\').write_text(\'bad\')"'
        c_fix, s_fix = propose([bad_truncated, envelope('submit_changes', {'answer': rich_answer, 'program': rich_program})])
        self.assertEqual(c_fix, dict(answer=rich_answer, program=rich_program))
        self.assertEqual([r['reason'] for r in s_fix.get('proposalRejections', [])], ['syntax'])
        self.assertFalse(Path('CANARY_EXECUTED').exists())
        run_accepted(c_fix['program'], rich_expected, 'invalid->valid candidate exact')

        with tempfile.TemporaryDirectory() as tmp:
            payloads = [subprocess.CompletedProcess([], 0, json.dumps(dict(
                type='message_end', message=dict(provider='fixture', model='model', role='assistant', stopReason='stop',
                                                 content=[dict(type='text', text=r)]))) + '\n', '') for r in
                        (bad_truncated, '{"name":')]
            evidence = Path(tmp) / 'vm-progress.json'
            with patch.object(broker.subprocess, 'run', side_effect=payloads), self.assertRaises(Exception) as caught:
                broker.proposal(spec, ['ui task'], evidence_path=evidence)
            self.assertEqual(str(caught.exception), 'VM provider invalid proposal (syntax then syntax)')
            self.assertFalse((Path(tmp) / 'CANARY_EXECUTED').exists())
            for rel, text in files.items():
                self.assertEqual(files[rel], text)

    def test_writable_guidance_specifies_disk_writer_program(self):
        import json as json_mod
        import subprocess as sp
        import vm_broker as broker

        self.assertNotIn('Provide complete Python source with actual line breaks.', broker.SYSTEM)
        self.assertIn('writes each changed owned file', broker.SYSTEM)
        self.assertIn('def statements', broker.SYSTEM)
        self.assertIn('timer.py', broker.SYSTEM)
        self.assertNotIn('\\', broker.SYSTEM)
        self.assertLess(len(broker.SYSTEM), 2200)

        spec = {'owned': ['timer.py'], 'workflow': {'graph': 'build'}}
        policy = {'node': 'implement', 'readOnly': False, 'reads': 0, 'check': False, 'skills': False, 'services': [], 'verdicts': [], 'adaptive': {}}
        guide = broker.workflow_system(spec, policy, 1, 1, 'run python3 timer_check.py')
        self.assertNotIn('<complete Python source>', guide)
        self.assertIn('Path(', guide)
        self.assertIn('write', guide)

        tools_url = Path(broker.__file__).with_name('vm-tools.mjs').as_uri()
        out = sp.run(
            ['node', '--input-type=module', '-e',
             f'import {{ toolsFor }} from {json_mod.dumps(tools_url)}; console.log(JSON.stringify(toolsFor({{ node: "implement", readOnly: false }})))'],
            capture_output=True, text=True, check=True,
        ).stdout
        tools = {t['name']: t for t in json_mod.loads(out)}
        desc = tools['submit_changes']['description']
        self.assertNotEqual(desc, 'Submit final Python source and public answer.')
        self.assertIn('write', desc)
        self.assertIn('disk', desc)

    def test_system_self_check_guidance_uses_chr92_and_parsed_values(self):
        import vm_broker as broker

        # Concise guidance phrases exist in SYSTEM and SYSTEM introduces no literal backslashes of its own.
        self.assertIn('bs = chr(92)', broker.SYSTEM)
        self.assertIn('json.loads(text) == expected', broker.SYSTEM)
        self.assertIn('before write', broker.SYSTEM)
        self.assertNotIn('\\', broker.SYSTEM)
        self.assertLess(len(broker.SYSTEM), 2200)

        # Behavioral proof: the guided self-check pattern passes on the exact backslash/quote/non-ASCII fixture
        # where retyping literals at two escaping levels failed with AssertionError at line 48.
        guided_program = '\n'.join([
            'from pathlib import Path',
            'import json',
            'bs = chr(92)',
            'expected = {',
            '    "greeting": "Cáceres · Zürich",',
            '    "quote": \'Ella dijo "hola" y él respondió "sí"\',',
            '    "pathNote": "Ruta local C:" + bs + "proyectos" + bs + "notas" + bs + "resumen.txt",',
            '}',
            'text = json.dumps(expected, ensure_ascii=False, indent=2) + "\\n"',
            'assert json.loads(text) == expected',
            'assert json.loads(text)["pathNote"].count(bs) == 3',
            'Path("ui").mkdir(exist_ok=True)',
            'Path("ui/locale.json").write_text(text, encoding="utf-8")',
        ])
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            r = subprocess.run([sys.executable, '-B', '-c', guided_program], cwd=td, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            written = json.loads((Path(td) / 'ui/locale.json').read_text('utf-8'))
            self.assertEqual(written['pathNote'], 'Ruta local C:' + chr(92) + 'proyectos' + chr(92) + 'notas' + chr(92) + 'resumen.txt')

    def _marked_review_fixture(self):
        lib_url = (SCRIPTS.parent / 'lib' / 'adversarial-review.ts').as_uri()
        js = (
            "import { packagedReview, reviewContext, validateReview } from " + json.dumps(lib_url) + ";\n"
            "const revision = 'c'.repeat(64);\n"
            "const ctx = reviewContext(packagedReview, 'run_marked', 'op_marked', 'attempt_marked', revision);\n"
            "const letters = [...'ABCDEFGH'];\n"
            "const tuple = [ctx.binding, 'Review UI slice', 'Implement exact UI', 'Rubric obligations', [], letters.map(a => [a, 'CHECKED', 'inspected']), [], [], [], [], true, 'ACCEPT'];\n"
            "const findings = JSON.stringify(tuple) + '\\nREVISION: ' + ctx.revision;\n"
            "const answer = findings + '\\nVERDICT: PASS';\n"
            "validateReview(Buffer.from(answer, 'utf8'), ctx);\n"
            "const named = { binding: tuple[0], scope: tuple[1], goal: tuple[2], criteria: tuple[3], claims: tuple[4], areas: tuple[5], High: tuple[6], Medium: tuple[7], Low: tuple[8], risks: tuple[9], complete: tuple[10], recommendation: tuple[11] };\n"
            "console.log(JSON.stringify({ revision, binding: ctx.binding, findings, answer, report: tuple, named }));\n"
        )
        return json.loads(subprocess.check_output(['node', '--input-type=module', '-e', js], text=True))

    def test_marked_review_broker_corrects_invalid_report_and_records_safe_detail(self):
        import tempfile
        import time
        import vm_broker as broker
        import vm_evidence
        from vm_diagnostic import DETAIL_HINTS, REVIEW_FIELD_HINTS

        f = self._marked_review_fixture()
        canary = 'CANARY-MARKED-FINDINGS-SECRET'
        bad_report = json.loads(json.dumps(f['named']))
        bad_report['binding'] = ['CANARY-BINDING-SECRET', 'b', 'c', 'd', 'e', 'f', 'g']
        bad = json.dumps({'name': 'submit_review', 'arguments': {'report': bad_report, 'verdict': 'PASS'}})
        good = json.dumps({'name': 'submit_review', 'arguments': {'report': f['named'], 'verdict': 'PASS'}})

        def proc(text):
            msg = dict(provider='fixture', model='model', role='assistant', stopReason='stop', content=[dict(type='text', text=text)])
            return subprocess.CompletedProcess([], 0, json.dumps(dict(type='message_end', message=msg)), '')

        spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, graphNode='review',
                    source={'README.md': 'hello'}, owned=[], readOnly=True, interactive=[],
                    verdicts=['PASS', 'FAIL'], reviewReport=dict(revision=f['revision'], binding=f['binding']))
        with tempfile.TemporaryDirectory() as td:
            ep = Path(td) / 'evidence.json'
            replies = [proc(bad), proc(good)]
            prompts = []

            def fake_run(argv, **kw):
                prompts.append(argv[argv.index('--system-prompt') + 1])
                return replies.pop(0)

            with patch.object(broker.subprocess, 'run', side_effect=fake_run):
                result = broker.proposal(spec, 'review task', None, None, evidence_path=ep)
            self.assertEqual(result, {'answer': f['answer'], 'program': ''})
            self.assertEqual(prompts and len(prompts), 2)
            self.assertIn('REVISION: ' + f['revision'], prompts[0])
            self.assertIn('submit_review(report={', prompts[0])
            catalog0 = json.loads(prompts[0].split('matching one schema: ')[1])
            sub0 = next(t for t in catalog0 if t['name'] == 'submit_review')
            self.assertIn('REVISION:', sub0['description'])
            self.assertEqual(sub0['parameters']['properties']['report']['type'], 'object')
            self.assertIn('complete', sub0['parameters']['properties']['report']['properties'])
            self.assertIn('schema-policy: review-report', prompts[1])
            self.assertIn(DETAIL_HINTS['review-report'], prompts[1])
            self.assertIn('Failing check: attempt or policy binding', prompts[1])
            self.assertIn(REVIEW_FIELD_HINTS['attempt or policy binding'], prompts[1])
            debug = vm_evidence.load(ep, 'fixture')
            rejections = debug['proposalRejections']
            self.assertEqual(len(rejections), 1)
            self.assertEqual(rejections[0]['call'], 1)
            self.assertEqual(rejections[0]['reason'], 'schema-policy')
            self.assertEqual(rejections[0]['detail'], 'review-report')
            self.assertEqual(rejections[0]['field'], 'attempt or policy binding')
            self.assertEqual(rejections[0]['offered'], 'offered')
            self.assertEqual(rejections[0]['size'], 'lt-4k')
            self.assertEqual(rejections[0]['remaining'], dict(reads=0, checks=3, services=3))
            self.assertNotIn(canary, json.dumps(debug))

        # Non-legacy guide in workflow branch also uses marked example.
        wf_policy = dict(node='review', verdicts=['PASS', 'FAIL'], readOnly=True, reads=0, check=False, services=[],
                         reviewReport=dict(revision=f['revision'], binding=f['binding']))
        wf_system = broker.workflow_system(dict(workflow=dict(graph='build')), wf_policy, 0, 0, '')
        self.assertIn('REVISION: ' + f['revision'], wf_system)

    def test_review_report_field_allowlist_and_python_ts_parity(self):
        import tempfile
        import vm_evidence
        from vm_diagnostic import REVIEW_REPORT_FIELDS

        lib_url = (SCRIPTS.parent / 'lib' / 'adversarial-review.ts').as_uri()
        ts_fields = json.loads(subprocess.check_output(
            ['node', '--input-type=module', '-e',
             f'import {{ REVIEW_REPORT_FIELDS }} from {json.dumps(lib_url)}; console.log(JSON.stringify(REVIEW_REPORT_FIELDS));'],
            text=True))
        self.assertEqual(len(REVIEW_REPORT_FIELDS), 18)
        self.assertEqual(list(REVIEW_REPORT_FIELDS), list(ts_fields))
        from vm_proposal import Rejection
        self.assertEqual(Rejection('schema-policy', detail='review-report', field='JSON').field, 'JSON')
        self.assertIsNone(Rejection('schema-policy', detail='review-report', field='canary bad field').field)
        self.assertIsNone(Rejection('schema-policy', detail='missing-field', field='JSON').field)
        with tempfile.TemporaryDirectory() as td:
            ep = Path(td) / 'evidence.json'
            vm_evidence.record_rejection(ep, 'fixture', 1, 'schema-policy', detail='review-report', field='JSON')
            vm_evidence.record_rejection(ep, 'fixture', 2, 'schema-policy', detail='review-report', field='canary bad field')
            entries = vm_evidence.load(ep, 'fixture')['proposalRejections']
            self.assertEqual(entries[0].get('field'), 'JSON')
            self.assertNotIn('field', entries[1])
            self.assertNotIn('canary bad field', json.dumps(vm_evidence.load(ep, 'fixture')))

    def test_marked_review_native_argument_integrity_hint_and_attribution(self):
        import tempfile
        import time
        import vm_broker as broker
        import vm_evidence

        f = self._marked_review_fixture()

        def native_proc(block):
            msg = dict(provider='fixture', model='model', role='assistant', stopReason='toolUse', content=[block])
            return subprocess.CompletedProcess([], 0, json.dumps(dict(type='message_end', message=msg)) + '\n', '')

        broken_block = {'type': 'toolCall', 'name': 'submit_review', 'arguments': None}  # SDK repaired JSON dropped rawArguments
        args = {'report': f['named'], 'verdict': 'PASS'}
        good_block = {'type': 'toolCall', 'name': 'submit_review', 'rawArguments': json.dumps(args), 'arguments': args}

        with tempfile.TemporaryDirectory() as td:
            ep = Path(td) / 'evidence.json'
            spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, graphNode='review',
                        source={'README.md': 'hello'}, owned=[], readOnly=True, interactive=[],
                        verdicts=['PASS', 'FAIL'], catalogTransport='native', providerNode='node',
                        reviewReport=dict(revision=f['revision'], binding=f['binding']))
            with patch.object(broker, 'native_catalog', return_value=True), \
                    patch.object(broker.subprocess, 'run', side_effect=[native_proc(broken_block), native_proc(good_block)]) as run_mock:
                result = broker.proposal(spec, 'review task', None, None, evidence_path=ep)
            self.assertEqual(result, {'answer': f['answer'], 'program': ''})
            # vm-provider.mjs receives system prompt as argv[4]
            systems = [c.args[0][4] for c in run_mock.call_args_list]
            combined = '\n'.join(systems)
            self.assertIn('malformed or incomplete JSON arguments', combined)
            debug = vm_evidence.load(ep, 'fixture')
            self.assertEqual(debug['proposalRejections'][0]['reason'], 'argument-integrity')
            self.assertEqual(debug['proposalRejections'][0]['offered'], 'offered')

    def test_marked_review_exhaustion_and_legacy_unmarked_and_config_validation(self):
        import tempfile
        import vm_broker as broker
        import vm_evidence

        f = self._marked_review_fixture()

        def proc(text):
            msg = dict(provider='fixture', model='model', role='assistant', stopReason='stop', content=[dict(type='text', text=text)])
            return subprocess.CompletedProcess([], 0, json.dumps(dict(type='message_end', message=msg)), '')

        bad_report = json.loads(json.dumps(f['named']))
        bad_report['binding'] = ['wrong-binding', 'b', 'c', 'd', 'e', 'f', 'g']
        bad = json.dumps({'name': 'submit_review', 'arguments': {'report': bad_report, 'verdict': 'FAIL'}})
        legacy_good = json.dumps({'name': 'submit_review', 'arguments': {'findings': 'plain legacy prose', 'verdict': 'PASS'}})

        with tempfile.TemporaryDirectory() as td:
            ep = Path(td) / 'evidence.json'
            spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, graphNode='review',
                        source={'README.md': 'hello'}, owned=[], readOnly=True, interactive=[],
                        verdicts=['PASS', 'FAIL'], reviewReport=dict(revision=f['revision'], binding=f['binding']))
            with patch.object(broker.subprocess, 'run', side_effect=[proc(bad), proc(bad)]), \
                    self.assertRaises(broker.ProviderFailure) as cm:
                broker.proposal(spec, 'review task', None, None, evidence_path=ep)
            self.assertEqual(str(cm.exception), 'VM provider invalid proposal (schema-policy then schema-policy)')
            debug = vm_evidence.load(ep, 'fixture')
            self.assertEqual([(r['call'], r['detail'], r.get('field')) for r in debug['proposalRejections']],
                             [(1, 'review-report', 'attempt or policy binding'), (2, 'review-report', 'attempt or policy binding')])

            # Legacy unmarked review still accepts plain prose findings with one appended VERDICT line.
            legacy_spec = {k: v for k, v in spec.items() if k != 'reviewReport'}
            with patch.object(broker.subprocess, 'run', side_effect=[proc(legacy_good)]) as run_mock:
                legacy_result = broker.proposal(legacy_spec, 'review task')
            self.assertEqual(legacy_result, {'answer': 'plain legacy prose\nVERDICT: PASS', 'program': ''})
            self.assertEqual(run_mock.call_count, 1)

        # Pure config validation helper used by start command.
        task_text = 'header\nBinding: ' + json.dumps(f['binding'], separators=(',', ':')) + '\nREVISION: ' + f['revision'] + '\ntail\n'
        cfg_json = json.dumps(dict(revision=f['revision'], binding=f['binding']))
        self.assertEqual(core.review_report_config(cfg_json, 'run_marked', 'op_marked', 'attempt_marked', 'review', task_text), json.loads(cfg_json))
        for bad_args in [
            (cfg_json, 'run_marked', 'op_marked', 'attempt_marked', 'implement', task_text),
            (json.dumps({'revision': 'xyz', 'binding': f['binding']}), 'run_marked', 'op_marked', 'attempt_marked', 'review', task_text),
            (json.dumps({'revision': f['revision'], 'binding': f['binding']}), 'run_other', 'op_marked', 'attempt_marked', 'review', task_text),
            (cfg_json, 'run_marked', 'op_marked', 'attempt_marked', 'review', 'no binding header'),
        ]:
            with self.assertRaises(core.DelegateError):
                core.review_report_config(*bad_args)

        # vm_dispatch.configure rejects bad reviewReport shapes and passes valid one through.
        import vm_dispatch
        vd_src = Path(vm_dispatch.__file__).read_text()
        self.assertIn('spec[\'reviewReport\']', vd_src)

    def test_validator_output_is_not_a_proposal_on_protocol_failure(self):
        import vm_broker as broker
        import vm_evidence
        spec = dict(attempt='fixture', model='fixture/model', pi='pi', thinking=None, source={}, owned=[], readOnly=False)
        for raw in ['{}', '[]', 'not-json', '{"rejected":"canary"}', '{"rejected":[]}',
                    '{"rejected":"missing-field","program":"pass","answer":"ok"}',
                    '{"rejected":"canary","rejected":"missing-field"}']:
            with self.subTest(raw=raw), tempfile.TemporaryDirectory() as tmp, patch.object(broker.subprocess, 'run') as provider, \
                    patch('vm_proposal.run', return_value=subprocess.CompletedProcess([], 0, raw)):
                path = Path(tmp) / 'vm.json'
                with self.assertRaisesRegex(broker.ProviderFailure, r'^VM provider invalid proposal \(validator-failure\)$'):
                    broker.proposal(spec, 'task', evidence_path=path)
                provider.assert_not_called()
                self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in vm_evidence.load(path, 'fixture')['proposalRejections']], [dict(call=None, reason='validator-failure')])

    def test_native_commentary_never_selects_an_ambiguous_or_invalid_call(self):
        import vm_proposal as proposal
        text = dict(type='text', text='{"name":"run_check","arguments":{"check":"canary"}}')
        tool = dict(type='toolCall', name='submit_answer', arguments={}, rawArguments='{}')
        with patch.object(proposal, 'schema') as validate:
            for blocks, native, reason in [
                    ([text, tool], False, 'blocks'), ([tool, tool], True, 'blocks'),
                    ([text, tool, tool], True, 'blocks'), ([text, text, tool], True, 'blocks'),
                    ([text, text], True, 'blocks'), ([dict(type='image'), tool], True, 'blocks'),
                    ([dict(text, text=None), tool], True, 'blocks'),
                    ([text, dict(tool, rawArguments='{')], True, 'syntax'),
                    ([dict(tool, argumentsParseError=True), text], True, 'argument-integrity'),
                    ([text, dict(tool, arguments={'answer': 'other'})], True, 'argument-integrity')]:
                with self.subTest(blocks=blocks, native=native), self.assertRaises(proposal.Rejection) as raised:
                    proposal.decode({}, 0, {}, dict(content=blocks, stopReason='stop'), native)
                self.assertEqual(raised.exception.reason, reason)
            validate.assert_not_called()
        import time
        expected = {'name': 'submit_answer', 'arguments': {}}
        with patch.object(proposal, 'schema', return_value=expected) as validate:
            for blocks in ([text, tool], [tool, text]):
                self.assertIs(proposal.decode({}, time.time() + 60, {}, dict(content=blocks, stopReason='toolUse'), True), expected)
            self.assertEqual(validate.call_count, 2)
        with self.assertRaises(proposal.Rejection) as json_bad:
            proposal.decode({}, time.time() + 60, {}, dict(content=[text, text], stopReason='stop'), False)
        self.assertEqual(json_bad.exception.reason, 'blocks')

    def test_native_planner_correction_never_runs_an_unvalidated_call(self):
        import vm_broker as broker
        spec = dict(model='openai-codex/custom', pi='pi', providerNode='node', thinking='high',
                    source={}, owned=[], readOnly=True, graphNode='thinker_plan')
        plan = dict(slices=[dict(id='ui', name='UI', task='edit', ownedPaths=['screen.py'])])

        def reply(*blocks):
            message = dict(provider='openai-codex', model='custom', role='assistant', stopReason='toolUse', content=blocks)
            return subprocess.CompletedProcess([], 0, json.dumps(dict(type='message_end', message=message)), '')

        final = dict(type='toolCall', name='submit_plan', arguments=plan, rawArguments=json.dumps(plan))
        check = dict(type='toolCall', name='run_check', arguments=dict(check='pass'), rawArguments='{"check":"pass"}')
        with patch.dict(os.environ, {'CODEX_HOME': 'fixture'}):
            import vm_evidence
            commentary = dict(type='text', text='{"name":"run_check","arguments":{"check":"canary"}}')
            mixed = [reply(commentary, dict(type='thinking'), check), reply(check), reply(final, commentary)]
            with patch.object(broker.subprocess, 'run', side_effect=mixed) as run, patch.object(broker, 'mark') as marks:
                checks = []
                result = broker.proposal(spec, 'task', lambda command: checks.append(command) or {})
                self.assertEqual(json.loads(result['answer']), plan)
                self.assertEqual(checks, ['pass', 'pass'])
                self.assertEqual(run.call_count, 3)
                self.assertNotIn('canary', str(run.call_args_list))
                self.assertNotIn('correcting', str(marks.call_args_list))
            incomplete = dict(slices=[dict(id='canary', name='UI', task='edit')])
            bad = reply(dict(final, arguments=incomplete, rawArguments=json.dumps(incomplete)))
            with tempfile.TemporaryDirectory() as tmp, patch.object(broker.subprocess, 'run', side_effect=[bad, reply(final)]) as run:
                path = Path(tmp) / 'vm.json'
                result = broker.proposal(dict(spec, attempt='fixture'), 'task', self.fail, evidence_path=path)
                self.assertEqual(json.loads(result['answer']), plan)
                self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in vm_evidence.load(path, 'fixture')['proposalRejections']], [
                    dict(call=1, reason='schema-policy', detail='missing-field')])
                self.assertIn('missing-field', run.call_args.args[0][-3])
                self.assertNotIn('canary', str(run.call_args_list))
            unavailable = reply(commentary, dict(final, name='private-canary'))
            malformed = reply(dict(final, rawArguments='{"slices":'))
            with tempfile.TemporaryDirectory() as tmp, patch.object(broker.subprocess, 'run', side_effect=[unavailable, malformed]) as run:
                path = Path(tmp) / 'vm.json'
                with self.assertRaisesRegex(broker.ProviderFailure, 'schema-policy then syntax'):
                    broker.proposal(dict(spec, attempt='fixture'), 'task', self.fail, evidence_path=path)
                self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in vm_evidence.load(path, 'fixture')['proposalRejections']], [
                    dict(call=1, reason='schema-policy', detail='tool-unavailable'), dict(call=2, reason='syntax')])
                self.assertNotIn('private-canary', str(run.call_args_list))
            with patch.object(broker.subprocess, 'run', return_value=reply(final)) as run, \
                    patch('vm_proposal.run', return_value=subprocess.CompletedProcess([], 0, 'null')):
                with self.assertRaisesRegex(broker.ProviderFailure, 'schema-policy then schema-policy'):
                    broker.proposal(spec, 'task', self.fail)
                self.assertEqual(run.call_count, 2)
            for raw in ['{}', '[]', 'not-json', '{"rejected":"canary"}', '{"rejected":[]}',
                        '{"rejected":"missing-field","answer":"ok","program":""}',
                        '{"rejected":"canary","rejected":"missing-field"}']:
                with self.subTest(raw=raw), patch.object(broker.subprocess, 'run', return_value=reply(final)) as run, \
                        patch('vm_proposal.run', return_value=subprocess.CompletedProcess([], 0, raw)):
                    with self.assertRaisesRegex(broker.ProviderFailure, r'^VM provider invalid proposal \(validator-failure\)$'):
                        broker.proposal(spec, 'task', self.fail)
                    self.assertEqual(run.call_count, 1)
            with patch.object(broker.subprocess, 'run', side_effect=[reply(dict(final, arguments={})), reply(final, check)]):
                with self.assertRaisesRegex(broker.ProviderFailure, r'^VM provider invalid proposal \(argument-integrity then blocks\)$'):
                    broker.proposal(spec, 'task', self.fail)
            for invalid in [reply(check, final), reply(dict(check, rawArguments='{"check":"pass"')),
                            reply(dict(check, rawArguments='{"check":"other","check":"pass"}')),
                            reply(dict(final, name='submit_changes')), reply(dict(final, arguments={})),
                            reply(dict(final, rawArguments='{"slices":[]}'))]:
                with patch.object(broker.subprocess, 'run', side_effect=[invalid, reply(final)]) as run:
                    result = broker.proposal(spec, 'task', self.fail)
                    self.assertEqual(json.loads(result['answer']), plan)
                    self.assertEqual(run.call_count, 2)
                    self.assertEqual(json.loads(run.call_args.args[0][-1])['node'], 'thinker_plan')

    def test_failed_vm_closes_after_exit_and_cancels_only_when_needed(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(core, 'ACTIVE_TRANSPORT', 'headless'):
            launcher = Path(tmp) / 'cancel-acpx.sh'
            launcher.touch()
            for exited, close_ok in [(True, True), (True, False), (False, False)]:
                resource = dict(acpx_session='fixture', acpx_cancel_script=str(launcher), vm_request='fixture',
                                worker_exit={'exited': exited})
                with patch.object(core, 'write_failure_diagnostics'), patch.object(core, 'run_acpx_again', return_value={
                        'processExitCode': 0, 'closed': True, 'noSession': close_ok}) as close:
                    cancelled = []
                    core.abort_acpx_attempt(Path(tmp), resource, lambda _: cancelled.append(True) or {'noSession': True})
                    self.assertEqual(close.called, exited)
                    self.assertEqual(cancelled, [] if close_ok else [True])
                    self.assertEqual(resource['session_closure'], 'close-proved' if close_ok else 'cancel-proved')

    def test_broker_error_precedes_missing_execution_in_retained_failure(self):
        import io
        import vm_broker as broker
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'vm.json'
            spec = dict(attempt='test', model='offline/test', images=tmp, readOnly=False,
                        source={'large': 'x' * 50000}, owned=['expected.py'])
            path.write_text(json.dumps(spec))
            event = dict(id=2, method='session/prompt', params=dict(sessionId='test', prompt=[dict(text='test')]))
            output = io.StringIO()
            with patch.object(sys, 'stdin', io.StringIO(json.dumps(event))), patch.object(sys, 'stdout', output), \
                    patch.object(broker, 'tracking', return_value=nullcontext()), \
                    patch.object(broker, 'ask', return_value=[dict(read='secret-canary', offset=0)]):
                broker.serve(path)
            self.assertFalse(path.with_suffix('.execution').exists())
            (root / 'worker.stdout.ndjson').write_text(output.getvalue())
            resource = dict(vm_request=str(path), acpx_attempt_key='test', read_only=False,
                            agent='worker', node='implement', attempt_dir=tmp, run_dir=tmp)
            def abort(_, current):
                core.write_failure_diagnostics(current, 'later cleanup error')
                return []
            with patch.object(core, 'wait_for_settled_agent'), patch.object(core, 'abort_acpx_attempt', abort):
                with self.assertRaisesRegex(core.DelegateError, 'VM execution failed: snapshot.unknown-key'):
                    core.settle_runtime_attempt(root, resource)
            bundle = json.loads((root / ('failure-' + root.name + '.json')).read_text())
            self.assertEqual(bundle['reason'], 'VM execution failed: snapshot.unknown-key')
            detail = bundle['untrustedDebugEvidence']
            self.assertIn('append_slice', detail['broker'])
            self.assertIn('FileNotFoundError', detail['settlement'])
            self.assertNotIn('secret-canary', json.dumps(bundle))

    def test_only_terminal_broker_failure_explains_missing_vm_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'worker.stdout.ndjson'
            resource = {'attempt_dir': tmp}
            for message in ('VM provider HTTP 429 rate limited', 'VM provider HTTP 400 unsupported model', 'VM provider stream failed',
                            'VM proposal deadline exceeded', 'VM provider invalid event stream', 'VM provider invalid proposal JSON',
                            'VM provider invalid proposal JSON (empty then object)', 'VM provider invalid proposal JSON (object then object)',
                            'VM provider invalid proposal (argument-integrity then blocks)', 'VM execution invalid JSON',
                            'VM execution failed: ValueError', 'VM execution failed: guest.program-failed'):
                event = {'jsonrpc': '2.0', 'id': 2, 'error': {'code': -32603, 'message': message}}
                path.write_text(json.dumps(event) + '\n')
                self.assertEqual(core.vm_provider_failure(resource), message)
                path.write_text(json.dumps(event) + '\n{}\n')
                self.assertIsNone(core.vm_provider_failure(resource))
                event['error']['message'] += ' secret'
                path.write_text(json.dumps(event))
                self.assertIsNone(core.vm_provider_failure(resource))


class ProviderPreparation(unittest.TestCase):
    def test_vm_credentials_match_stream_requirements(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            root = Path(tmp)
            (root / '.codex').mkdir()
            (root / '.codex/auth.json').write_text('{"OPENAI_API_KEY":"synthetic"}')
            (root / '.claude').mkdir()
            (root / '.claude/.credentials.json').write_text('{}')
            for agent in ('codex', 'claude'):
                with self.assertRaises(core.DelegateError):
                    core.preflight_agent_credentials(agent, '', 'fixture', root)

    def test_claude_header_parity(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {'PATH': os.environ['PATH']}, clear=True):
            root = Path(tmp)
            agent = root / 'custom'
            agent.mkdir()
            os.environ['PI_CODING_AGENT_DIR'] = str(agent)
            store = agent / 'auth.json'
            store.write_text(json.dumps({'claude-code': dict(type='oauth', access='sk-ant-oat' + 'x' * 40, expires=9000000000000)}))
            store.chmod(0o600)
            source = agent / 'claude-code-headers.json'
            config = dict(schemaVersion=1, claudeCodeVersion='2.1.332')
            source.write_text(json.dumps({**config, 'extra': 'not-for-worker'}))
            model = 'claude-code/claude-opus-5-5'
            env, links = core.provider_runtime_environment(root / 'attempt', root, root, model)
            script = '''
                import {buildClaudeRequestMetadata, transformClaudeRequest} from './lib/claude-auth-headers.ts';
                const model = 'claude-opus-5-5';
                const meta = buildClaudeRequestMetadata(model);
                const req = transformClaudeRequest({model, messages:[{role:'user', content:'hello'}]}, meta);
                const billing = req.system.find(b => b.text.startsWith('x-anthropic-billing-header:')).text;
                console.log(JSON.stringify([meta.headers['user-agent'], billing.match(/cc_version=([0-9]+[.][0-9]+[.][0-9]+)/)[1]]));
            '''
            def metadata(directory):
                return json.loads(subprocess.check_output([core.NODE, '--experimental-strip-types', '--input-type=module', '-e', script],
                    cwd=SCRIPTS.parent, env={'PATH': os.environ['PATH'], 'PI_CODING_AGENT_DIR': str(directory)}))
            self.assertEqual(metadata(agent), metadata(env['PI_CODING_AGENT_DIR']))
            snapshot = Path(env['PI_CODING_AGENT_DIR']) / source.name
            self.assertEqual(json.loads(snapshot.read_bytes()), config)
            self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
            self.assertIn(str(snapshot), [link['link'] for link in links])
            cli = root / '.local/bin/claude'
            cli.parent.mkdir(parents=True)
            cli.write_text('#!/bin/sh\n[ "$1" = --version ] && [ -z "$ANTHROPIC_API_KEY" ] || exit 1\necho 2.1.333\n')
            cli.chmod(0o700)
            project = root / 'repo'
            project.mkdir()
            (project / 'claude').write_text('#!/bin/sh\necho 9.9.9\n')
            (project / 'claude').chmod(0o700)
            subprocess.run([core.NODE, '--experimental-strip-types', '--input-type=module', '-e',
                "import {syncClaudeHeaders} from './lib/claude-auth-config.ts'; await syncClaudeHeaders();"],
                cwd=SCRIPTS.parent, check=True, env={'HOME': tmp, 'PI_CODING_AGENT_DIR': str(agent),
                'PATH': os.pathsep.join([str(project), str(cli.parent)]), 'ANTHROPIC_API_KEY': 'synthetic'})
            updated, _ = core.provider_runtime_environment(root / 'updated', root, root, model)
            self.assertEqual(metadata(agent)[1], '2.1.333')
            self.assertEqual(metadata(agent), metadata(updated['PI_CODING_AGENT_DIR']))
            source.write_text('{}')
            self.assertEqual(metadata(snapshot.parent)[1], '2.1.332')
            with self.assertRaisesRegex(core.DelegateError, 'Claude header'):
                core.provider_runtime_environment(root / 'bad', root, root, model)
            source.unlink()
            source.symlink_to(store)
            with self.assertRaisesRegex(core.DelegateError, 'Claude header'):
                core.provider_runtime_environment(root / 'link', root, root, model)

    def test_pi_claude_subscription(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            root = Path(tmp)
            agent = root / 'custom'
            agent.mkdir()
            os.environ['PI_CODING_AGENT_DIR'] = str(agent)
            os.environ['ANTHROPIC_API_KEY'] = 'not-a-subscription'
            store = agent / 'auth.json'
            token = 'sk-ant-oat01-' + 'x' * 50
            entry = dict(type='oauth', access=token, refresh='private-refresh', expires=1)
            def save():
                store.write_text(json.dumps({'claude-code': entry}))
                store.chmod(0o600)
            save()
            model = 'claude-code/fixture'
            self.assertEqual(core.preflight_agent_credentials('claude', 'claude-code', model, root), 'oauth')
            calls = []
            def refresh(argv, **kwargs):
                calls.append(argv)
                self.assertEqual(kwargs['env']['PI_CODING_AGENT_DIR'], str(agent.resolve()))
                self.assertEqual(kwargs['env']['HOME'], '/dev/null')
                self.assertEqual(kwargs['env']['PATH'], '/dev/null')
                self.assertNotIn('ANTHROPIC_API_KEY', kwargs['env'])
                entry.update(access=token + 'new', expires=9000000000000)
                save()
                return subprocess.CompletedProcess(argv, 0, '', '')
            for name in ('expired', 'current'):
                env, links = core.provider_runtime_environment(root / name, root, root, model, refresh)
                snapshot = Path(links[0]['link'])
                self.assertEqual(snapshot.read_text().strip(), token + 'new')
                self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
                self.assertNotIn('private-refresh', str((env, links)))
                self.assertNotIn(token, str((env, links)))
            self.assertEqual(calls, [[core.NODE, '--experimental-strip-types', str(core.SCRIPT_DIR / 'claude-vm-oauth.mjs')]])
            entry.update(expires=1)
            save()
            def failed(argv, **kwargs):
                return subprocess.CompletedProcess(argv, 1, token, 'private-refresh')
            with self.assertRaises(core.DelegateError) as caught:
                core.provider_runtime_environment(root / 'failed', root, root, model, failed)
            self.assertNotIn('private-refresh', str(caught.exception))
            self.assertNotIn(token, str(caught.exception))
            entry.update(type='api_key', key='not-a-subscription')
            save()
            os.environ['PI_CLAUDE_OAUTH_TOKEN_FILE'] = str(store)
            with self.assertRaises(core.DelegateError):
                core.preflight_agent_credentials('claude', 'claude-code', model, root)

    def test_codex_expiry_and_rotation(self):
        import base64
        import time
        from concurrent.futures import ThreadPoolExecutor

        def jwt(exp, account='acct'):
            claims = {'exp': exp, 'https://api.openai.com/auth': {'chatgpt_account_id': account}}
            return 'test.' + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=') + '.test'

        with tempfile.TemporaryDirectory() as tmp, patch('http.client.HTTPSConnection') as http:
            root = Path(tmp)
            home = root / '.codex'
            home.mkdir()
            source = home / 'auth.json'
            expired = {'tokens': {'access_token': jwt(1), 'account_id': 'acct'}, 'other': 'keep'}
            source.write_text(json.dumps(expired))
            source.chmod(0o600)
            model = 'openai-codex/gpt-5.6-luna'
            with patch.dict(os.environ, {'CODEX_HOME': str(home)}):
                def check():
                    return core.preflight_agent_credentials('codex', 'openai-codex', model, root)

                with self.assertRaisesRegex(core.DelegateError, 'codex login'):
                    check()
                expired['tokens']['refresh_token'] = 'SYNTHETIC_OLD'
                expired['tokens']['oauth_provenance'] = {'issuer': 'https://auth.openai.com', 'client_id': 'app_EMoamEEZ73f0CkXaXp7hrann'}
                before = json.dumps(expired)
                source.write_text(before)
                self.assertEqual(check(), 'oauth-refresh-required')
                http.assert_not_called()
                self.assertEqual(source.read_text(), before)
                response = http.return_value.getresponse.return_value
                response.status = 401
                with self.assertRaisesRegex(core.DelegateError, 'codex login') as failure:
                    core.copy_codex_token(source, root / 'not-staged')
                self.assertNotIn('SYNTHETIC', str(failure.exception))
                self.assertFalse((root / 'not-staged').exists())
                self.assertEqual(source.read_text(), before)
                response.status = 200
                fresh = jwt(int(time.time()) + 3600)
                for invalid in [jwt(1), jwt(int(time.time()) + 3600, 'different'), 'bad', 'bad.jwt.token']:
                    response.read.return_value = json.dumps({'access_token': invalid}).encode()
                    with self.assertRaises(core.DelegateError):
                        core.copy_codex_token(source, root / 'not-staged')
                    self.assertEqual(source.read_text(), before)
                response.read.return_value = json.dumps({'access_token': fresh, 'refresh_token': 'SYNTHETIC_NEW', 'id_token': 'new-id'}).encode()
                # A writer not cooperating with auth.lock must not lose a newer login.
                replacement = json.dumps({'tokens': {'access_token': fresh}})
                def replace_during_request(*args):
                    source.write_text(replacement)
                    return response.read.return_value

                response.read.side_effect = replace_during_request
                with self.assertRaises(core.DelegateError):
                    core.copy_codex_token(source, root / 'not-staged')
                self.assertEqual(source.read_text(), replacement)
                self.assertFalse((root / 'not-staged').exists())
                source.write_text(before)
                response.read.side_effect = None
                http.reset_mock()

                def prepare(i):
                    env, _ = core.provider_runtime_environment(root / f'attempt{i}', root / f'home{i}', root, model)
                    return json.loads((Path(env['CODEX_HOME']) / 'auth.json').read_bytes())

                with ThreadPoolExecutor(2) as pool:
                    staged = list(pool.map(prepare, range(2)))
                self.assertEqual(staged, [{'tokens': {'access_token': fresh}}] * 2)
                http.assert_called_once()
                self.assertEqual(http.call_args.args[0], 'auth.openai.com')
                self.assertEqual(http.return_value.request.call_args.args[:2], ('POST', '/oauth/token'))
                from urllib.parse import parse_qs
                self.assertEqual(parse_qs(http.return_value.request.call_args.args[2]), {
                    'grant_type': ['refresh_token'], 'refresh_token': ['SYNTHETIC_OLD'],
                    'client_id': ['app_EMoamEEZ73f0CkXaXp7hrann']})
                saved = json.loads(source.read_text())
                self.assertEqual(saved['tokens']['refresh_token'], 'SYNTHETIC_NEW')
                self.assertEqual(saved['tokens']['id_token'], 'new-id')
                self.assertEqual(saved['other'], 'keep')
                self.assertEqual(source.stat().st_mode & 0o777, 0o600)
                self.assertEqual(check(), 'chatgpt')

    def test_codex_minimal_credentials(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            root = Path(tmp)
            (root / '.codex').mkdir()
            source = root / '.codex/auth.json'
            source.write_text(json.dumps({'tokens': {'access_token': 'synthetic', 'refresh_token': 'private'}}))
            env, links = core.provider_runtime_environment(root / 'attempt', root / 'home', root, 'openai-codex/gpt-5.6-luna')
            copy = Path(env['CODEX_HOME']) / 'auth.json'
            self.assertEqual(json.loads(copy.read_bytes()), {'tokens': {'access_token': 'synthetic'}})
            self.assertEqual(copy.stat().st_mode & 0o777, 0o600)
            self.assertNotIn('INITIAL_AGENT_MODE', env)
            self.assertEqual(len(links), 1)

    def test_vm_settlement_refuses_missing_request_without_host_operations(self):
        # The AgentFS mount-release machinery is sunset; a VM attempt must still refuse a missing VM
        # request before any host operation, and nothing inspects host mounts anymore.
        resource = {'execution': 'acpx-vm', 'agentfs_home': 'unused'}
        with patch.object(core, 'run', side_effect=AssertionError('unexpected host operation')):
            with self.assertRaisesRegex(core.DelegateError, 'missing VM request'):
                core.settle_runtime_attempt(Path('.'), resource)

    def test_refuse_before_runtime_or_credential_access(self):
        from argparse import Namespace
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {'HOME': home}, clear=True), patch.object(core, 'require_worker_runtime', side_effect=AssertionError('runtime reached')):
            for value in (None, '', 'relative'):
                args = Namespace(vm_images=value)
                with self.assertRaisesRegex(core.DelegateError, 'PI_WAVE_VM_IMAGES'):
                    core.command_start(args)
                with self.assertRaisesRegex(core.DelegateError, 'PI_WAVE_VM_IMAGES'):
                    core.prepare_acpx_attempt(Path('.'), args, {}, 'fixture', 'test', Path('task'), 'implement')
            cache = Path(home) / '.cache/pi-agent-wave'
            cache.mkdir(parents=True)
            for name in ('Image', 'noble-server-cloudimg-arm64-root.tar.xz'):
                (cache / name).touch()
            self.assertEqual(core.required_vm_images(Namespace()), str(cache))
            os.environ['PI_WAVE_VM_IMAGES'] = home
            self.assertEqual(core.required_vm_images(Namespace()), home)
            os.environ['PI_WAVE_VM_IMAGES'] = ''
            with self.assertRaisesRegex(core.DelegateError, 'PI_WAVE_VM_IMAGES'):
                core.required_vm_images(Namespace())


class StoppedCollection(unittest.TestCase):
    def test_snapshot_reads_are_bounded_and_never_resolve_host_paths(self):
        import vm_broker as broker
        spec = {'source': {'large': 'x' * 60000 + 'needle'}, 'owned': ['large'], 'readOnly': False}
        final = {'answer': 'ok', 'program': 'pass'}
        read = {'read': 'large', 'offset': 60000}
        with patch.object(broker, 'ask', side_effect=[[read], [read], final]) as ask:
            self.assertEqual(broker.proposal(spec, 'task'), final)
            self.assertNotIn('needle', ask.call_args_list[0].args[1])
            self.assertIn('needle', ask.call_args_list[1].args[1])
            self.assertEqual(ask.call_args_list[2].args[1].count('needle'), 1)
        for item, reason in [({'read': __file__, 'offset': 0}, 'unknown VM snapshot key'),
                             ({'read': 'large', 'offset': -1}, 'invalid VM snapshot offset')]:
            with patch.object(broker, 'ask', side_effect=[[item], [item]]) as ask, \
                    patch('builtins.open', side_effect=AssertionError('host lookup')), \
                    patch('io.open', side_effect=AssertionError('host lookup')):
                with self.assertRaisesRegex(ValueError, reason):
                    broker.proposal(spec, 'task')
                self.assertEqual(ask.call_count, 2)
                self.assertNotIn(__file__, str(ask.call_args))
                self.assertEqual(json.loads(ask.call_args.args[1])['slices'], [])
        for replies in [[read],
                        [[{'read': 'large', 'offset': i}] for i in range(9)], [[read]] * 9]:
            with patch.object(broker, 'ask', side_effect=replies), self.assertRaises(ValueError):
                broker.proposal(spec, 'task')

    def test_probe_limits_and_evidence_boundary(self):
        import vm_broker as broker
        spec = {'source': {'screen.py': 'old'}, 'owned': [], 'readOnly': True}
        probe = {'check': 'print(1)'}
        answer = {'answer': 'checked', 'program': ''}
        with patch.object(broker, 'ask', side_effect=[probe, answer]) as ask:
            self.assertEqual(broker.proposal(spec, 'task', lambda _: {'status': 1, 'output': 'failed check'}), answer)
            self.assertIn('failed check', ask.call_args_list[1].args[1])
        with patch.object(broker, 'ask', return_value=probe), self.assertRaises(ValueError):
            broker.proposal(spec, 'task', lambda _: {})
        with patch.object(broker, 'ask', return_value=probe), self.assertRaises(ValueError):
            broker.proposal(spec, 'task')
        with self.assertRaises(ValueError):
            broker.audit_check(spec, {'tree': {'screen.py': 'bmV3'}, 'status': 0, 'output': ''})

    def test_probe_unowned_change_is_failed_observation_not_worker_failure(self):
        import base64
        import vm_broker as broker

        def b64(text):
            return base64.b64encode(text.encode()).decode('ascii')

        spec = {
            'source': {'screen.py': 'old', 'guard.py': 'keep'},
            'owned': ['out.py'],
            'protected': ['guard.py'],
            'readOnly': False,
        }
        clean_tree = {**{p: b64(t) for p, t in spec['source'].items()}, **dict.fromkeys(broker.parents({'screen.py', 'guard.py'}))}
        unowned_tree = {**clean_tree, 'screen.py': b64('changed outside owned'), 'out.py': b64('draft')}
        cache_tree = {**clean_tree, 'other/__pycache__/mod.cpython-312.pyc': b64('bytecode'), 'other/__pycache__': None, 'other': None}

        obs = broker.audit_probe_result(spec, {'tree': unowned_tree, 'status': 0, 'output': 'probe ran', 'streams': {'stdout': 'probe ran', 'stderr': ''}})
        self.assertEqual(obs['status'], 1)
        self.assertIn('discarded', obs['output'])

        cache_obs = broker.audit_probe_result(spec, {'tree': cache_tree, 'status': 0, 'output': 'imported', 'streams': {'stdout': 'imported', 'stderr': ''}})
        self.assertEqual(cache_obs['status'], 1)

        answer = {'answer': 'done', 'program': 'from pathlib import Path\nPath("out.py").write_text("ok")\n'}
        with patch.object(broker, 'ask', side_effect=[{'check': 'print(1)'}, answer]) as ask:
            got = broker.proposal(spec, 'task', lambda _: broker.audit_probe_result(
                spec, {'tree': unowned_tree, 'status': 0, 'output': 'probe ran'}))
            self.assertEqual(got, answer)
            self.assertEqual(ask.call_count, 2)

        owned_tree = {**clean_tree, 'out.py': b64('draft')}
        ok_obs = broker.audit_probe_result(spec, {'tree': owned_tree, 'status': 0, 'output': 'ran ok'})
        self.assertEqual(ok_obs['status'], 0)
        self.assertNotIn('discarded', ok_obs['output'])

        guard_tree = {**clean_tree, 'guard.py': b64('tampered')}
        with self.assertRaisesRegex(ValueError, 'protected'):
            broker.audit_probe_result(spec, {'tree': guard_tree, 'status': 0, 'output': ''})

        ro_spec = dict(spec, readOnly=True)
        with self.assertRaisesRegex(ValueError, 'read-only check changed workspace'):
            broker.audit_probe_result(ro_spec, {'tree': unowned_tree, 'status': 0, 'output': ''})

    def test_executable_text_is_inert_and_not_deliverable(self):
        import vm_broker as broker
        import vm_dispatch as vm
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tool = root / 'tool'
            tool.write_text('echo hello')
            tool.chmod(0o755)
            for args in [['init', '-q'], ['add', 'tool'], ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']]:
                subprocess.run(['git', *args], cwd=root, check=True)
            revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip()
            protected = []
            source = vm.snapshot(root, revision, clean=True, protected=protected)
            self.assertEqual(protected, ['tool'])
            tool.chmod(0o644)
            with self.assertRaises(ValueError):
                vm.snapshot(root, revision, clean=True, protected=[])
            spec = {'attempt': 'one', 'revision': revision, 'policy': vm.POLICY, 'images': 'unused', 'source': source,
                    'owned': ['tool'], 'readOnly': False, 'protected': protected}
            tree = {'tool': 'bmV3'}
            with self.assertRaisesRegex(ValueError, 'protected'):
                broker.audit_check(spec, {'tree': tree, 'status': 0, 'output': ''})
            path = root / 'vm.json'
            request = dict(spec, kind='execute', command='fixture')
            path.write_text(json.dumps(spec))
            path.with_suffix('.execution').write_text(json.dumps(request))
            vm.recover(path.with_suffix('.db'), request, lambda: tree, None)
            with self.assertRaisesRegex(ValueError, 'protected'):
                vm.collect({'vm_request': str(path), 'acpx_attempt_key': 'one', 'base_revision': revision, 'read_only': False})

    def test_frozen_inputs(self):
        from vm_dispatch import validate_inputs
        self.assertEqual(validate_inputs({'sample': 'YWJj'}, False), {'sample': 'YWJj'})
        for inputs in [{'../path': ''}, {'name': 'not base64'}, {'name': 'AAAA' * 90000}, []]:
            with self.assertRaises(ValueError):
                validate_inputs(inputs, False)
        with self.assertRaises(ValueError):
            validate_inputs({'sample': 'YWJj'}, True)

    def test_clean_edit_needs_no_verifier_or_model(self):
        import vm_dispatch as vm
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            spec = {'attempt': 'one', 'policy': vm.POLICY, 'revision': 'base', 'source': {'screen.py': 'old'},
                    'owned': ['screen.py'], 'readOnly': False, 'images': 'not-needed'}
            resource = {'vm_request': str(path), 'acpx_attempt_key': 'one', 'base_revision': 'base', 'read_only': False}
            request = dict(spec, kind='execute', command='fixture', checks=[{'program': 'print(42)', 'status': 0, 'output': '42'}])
            path.write_text(json.dumps(spec))
            path.with_suffix('.execution').write_text(json.dumps(request))
            vm.recover(path.with_suffix('.db'), request, lambda: {'screen.py': 'bmV3'}, None)
            with patch.object(vm, 'prepare', side_effect=AssertionError('unexpected boot')):
                excluded, delta = vm.collect(resource)
                self.assertEqual(excluded, [])
                import hashlib
                self.assertEqual(resource['vm_checks'], [{'status': 0, 'programSha256': hashlib.sha256(b'print(42)').hexdigest(),
                                                           'outputSha256': hashlib.sha256(b'42').hexdigest()}])
                self.assertEqual(delta['edits'], {'screen.py': 'new'})
                self.assertEqual(vm.collect(resource), (excluded, delta))
                resource['base_revision'] = 'another'
                with self.assertRaisesRegex(ValueError, 'binding'):
                    vm.collect(resource)


@unittest.skipUnless(os.environ.get('WAVE_TEST_IMAGE_DIR'), 'requires verified images')
class Dispatch(unittest.TestCase):
    @unittest.skipUnless(os.environ.get('WAVE_TEST_RUNTIME_DIR'), 'requires pinned Linux Node')
    def test_compile_only_guest(self):
        import vm_broker as broker
        images = Path(os.environ['WAVE_TEST_IMAGE_DIR'])
        # Executing even the prefix would terminate the guest instead of returning a frame.
        prefix = "import os; os._exit(37)"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            broker.prepare(root, images, None)
            for source, expected in ((prefix, 'valid'), (prefix + r'\npass', 'syntax'),
                                     ('return 1', 'syntax'), ('if True:\npass', 'syntax'),
                                     ('if True:', 'syntax'), (r'''x = '{"data":"a\\\\nb"}'; pattern = r'\\w+' ''', 'valid')):
                with self.subTest(expected=expected):
                    result = broker.boot(root, kind='validate', text=source, field='program', attempt='fixture')
                    self.assertEqual(result[0], expected)

    def test_checker_setup_real_generation(self):
        import argparse
        import checker_setup as setup
        from source_checks import inspect_delta
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()
            project = home / 'project'
            project.mkdir()
            images = home / 'images'
            images.mkdir()
            for name in ('Image', 'noble-server-cloudimg-arm64-root.tar.xz', 'node', 'node-v24.21.0-linux-arm64.tar.xz', 'pip.whl'):
                origin = 'WAVE_TEST_RUNTIME_DIR' if name == 'node' else 'WAVE_TEST_IMAGE_DIR'
                (images / name).symlink_to(Path(os.environ[origin]) / name)
            with patch.dict(os.environ, PI_WAVE_VM_IMAGES=str(images)), patch.object(Path, 'home', return_value=home), \
                    patch.object(sys, 'stdin'), patch.object(sys, 'stdout'), \
                    patch('builtins.input', side_effect=['project', 'wave', 'yes'] * 2):
                pins = []
                for _ in range(2):
                    setup.install(argparse.Namespace(), project, 'node', [project / 'example.ts'])
                    receipt = setup.discover(project, 'node', images)
                    self.assertEqual(receipt['wave'], 'verified-generation')
                    pins.append(receipt['pin'])
                self.assertEqual(pins[0], pins[1])
                self.assertEqual(setup.discover(home, 'node', images)['wave'], 'missing')
                spec = dict(images=str(images), generation=pins[0], revision='base', attempt='fixture')
                self.assertEqual(inspect_delta(home, spec, {'example.ts': 'const x: number = 1;'})[0]['status'], 'valid')
                setup.Store(project, 'project', 'node').remove('wave')
                self.assertEqual(setup.discover(project, 'node', images)['wave'], 'missing')
                self.assertTrue((images / 'generations' / pins[0]).exists())

    def test_manual_commands_in_disposable_linux(self):
        import checker_setup as setup
        from vm import transfer
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            images = Path(os.environ['WAVE_TEST_IMAGE_DIR'])
            transfer.prepare(root, images, transfer.node_runtime(Path(os.environ['WAVE_TEST_RUNTIME_DIR'])))
            ram = root / 'ram'
            (ram / 'usr/bin/env').symlink_to('/bin/busybox')
            busybox = setup.Store(root, 'global', 'busybox').cli.name
            (ram / 'usr/bin' / busybox).symlink_to('/busybox')
            cases = [('python312', '/usr/bin/python3.12', 'raise Exception()', 'return 1'),
                     ('module', '/usr/bin/node', 'export const x = 1; throw Error()', 'const x: number = 1;'),
                     ('module-typescript', '/usr/bin/node', 'const x: number = 1;', 'const x: = 1;'),
                     ('ash', '/usr/bin/' + busybox, 'exit 9', 'if true; then')]
            commands = []
            for dialect, tool, good, bad in cases:
                for text, valid in ((good, True), (bad, False)):
                    path = Path("-space ' $(exit 4)")
                    commands.append((setup.manual(tool, path, dialect), text, valid))
            script = '''import subprocess, pathlib
for index, (cmd, text, valid) in enumerate(%r):
    pathlib.Path(%r).write_text(text)
    p = subprocess.run(['/busybox','sh','-c',cmd], capture_output=True)
    assert (p.returncode == 0) == valid and p.returncode not in (125,126,127), (index, p.returncode, p.stderr[:300])
''' % (commands, str(path))
            result = transfer.boot(root, kind='check', command=script, inputs={}, source={}, owned=[])
            self.assertEqual(result['status'], 0, result['output'])

    def test_generated_sources(self):
        import vm_broker as broker
        from source_checks import inspect_delta
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixtures = {'a.py': 'x = 1', 'b.mjs': 'export const x = 1;', 'c.ts': 'const x: number = 1;',
                        'd.sh': 'echo "$(echo ok)"', 'e.cjs': 'module.exports = 1'}
            invalid = {'a.py': 'return', 'b.mjs': 'const x: number = 1;', 'c.ts': 'const x: = 1;',
                       'd.sh': 'if true; then', 'e.cjs': 'export const x = 1;'}
            spec = dict(images=os.environ['WAVE_TEST_IMAGE_DIR'], revision='fixture', attempt='fixture')
            with patch.object(broker, 'boot', wraps=broker.boot):
                for files, expected in [(invalid, 'invalid'), (fixtures, 'valid')]:
                    reports = inspect_delta(root, spec, files)
                    self.assertEqual({r['path']: r['status'] for r in reports}, dict.fromkeys(files, expected))

    def test_source_roundtrip_and_correction(self):
        import vm_broker as broker
        import time
        for native in (True, False):
            with self.subTest(native=native), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                path = root / 'vm.json'
                spec = dict(source={}, owned=['example.py'], readOnly=False, attempt='fixture', inputs={},
                            images=os.environ['WAVE_TEST_IMAGE_DIR'])
                bad = r'print(1)\nprint(2)'
                check = "s = r'庭\\n'\r\nassert len(s) == 3"
                program = check + "\nopen('example.py','w').write('x = 1\\n')"
                calls = iter([('run_check', dict(check=bad)), ('run_check', dict(check=check)),
                              ('submit_changes', dict(answer='edited', program=program))])
                def ask(spec, request, instructions, deadline, policy):
                    name, args = next(calls)
                    call = dict(name=name, arguments=args)
                    block = (dict(type='toolCall', rawArguments=json.dumps(args), **call) if native else
                             dict(type='text', text=json.dumps(call)))
                    message = dict(content=[block], stopReason='toolUse' if native else 'stop')
                    decoded = broker.decode(spec, time.monotonic() + 30, policy, message, native)
                    self.assertEqual(decoded, args)
                    return decoded
                with patch.object(broker, 'ask', ask), patch.object(broker, 'boot', wraps=broker.boot) as boot:
                    self.assertEqual(broker.session(path, spec, ['task'], root), 'edited')
                self.assertEqual([(c.kwargs['kind'], c.kwargs.get('command', c.kwargs.get('text')))
                                  for c in boot.call_args_list], [('validate', bad), ('validate', check),
                                  ('check', check), ('validate', program), ('execute', program)])
                self.assertEqual(json.loads(path.with_suffix('.execution').read_bytes())['command'], program)
                self.assertFalse((root / 'example.py').exists())

    def test_failed_execution_trace_and_patch(self):
        import vm_broker as broker
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / 'vm.json'
            spec = dict(source={}, owned=['example.py'], readOnly=False, attempt='test', inputs={},
                        images=os.environ['WAVE_TEST_IMAGE_DIR'])
            program = "open('example.py','w').write('a = 1\\n')\nraise TypeError('expected text; password=secret-canary')"
            with patch.object(broker, 'ask', return_value=dict(program=program, answer='probe')):
                with self.assertRaisesRegex(ValueError, 'guest program failed'):
                    broker.session(path, spec, [], root)
            raw = path.with_suffix('.debug').read_text()
            self.assertNotIn('secret-canary', raw)
            evidence = json.loads(raw)['execution']
            self.assertIn('Traceback', evidence['output'])
            self.assertIn('TypeError: expected text', evidence['output'])
            self.assertIn('+a = 1', evidence['patch'])
            self.assertFalse((root / 'example.py').exists())
            import sqlite3
            with closing(sqlite3.connect(path.with_suffix('.db'))) as db:
                self.assertEqual(db.execute('select phase, tree, result from fixture').fetchone(), ('claimed', None, None))

    def test_collection(self):
        self.run_attempt(False, generation=os.environ.get('WAVE_TEST_GENERATION'))

    @unittest.skipUnless(os.environ.get('WAVE_TEST_RUNTIME_DIR'), 'requires pinned Linux Node')
    def test_offline_generation_inventory_diagnostic(self):
        prepare = [sys.executable, '-I', '-B', str(SCRIPTS.parent / 'lib/vm/prepared.py')]
        with tempfile.TemporaryDirectory() as tmp:
            images = Path(tmp).resolve()
            for name in ('Image', 'noble-server-cloudimg-arm64-root.tar.xz'):
                (images / name).symlink_to(Path(os.environ['WAVE_TEST_IMAGE_DIR']) / name)
            for name in ('node', 'node-v24.21.0-linux-arm64.tar.xz', 'pip.whl'):
                (images / name).symlink_to(Path(os.environ['WAVE_TEST_RUNTIME_DIR']) / name)
            with patch.dict(os.environ, WAVE_TEST_IMAGE_DIR=str(images), PI_WAVE_VM_IMAGES=str(images)):
                pin = subprocess.check_output(prepare, text=True).strip()
                self.assertEqual(subprocess.check_output([*prepare, '--reuse', pin], text=True).strip(), pin)
                with chdir(SCRIPTS.parent):
                    self.run_attempt(False, generation=pin)
                self.run_attempt(False, model='offline/rejected-inventory', generation=pin)

    def assert_inventory_rejection(self, private, resource, command):
        with self.assertRaises(core.DelegateError):
            core.settle_runtime_attempt(private, resource)
        self.assertFalse((private / 'runtime-settlement-fixture.json').exists())
        bundle = private / 'failure-fixture.json'
        data = json.loads(bundle.read_bytes())
        self.assertEqual(data['vmFailure'], 'verification.guest-rejected')
        diagnostic = data['vmDiagnostic']
        self.assertEqual(diagnostic['secondary'], 'journal.ambiguous-launch')
        self.assertEqual(set(diagnostic), {'version', 'guest', 'secondary'})
        guest = diagnostic['guest']
        self.assertEqual(set(guest), {'kind', 'phase', 'reason', 'exception', 'elapsedMs', 'programBytes',
                                      'timeoutMs', 'entriesVisited', 'observedBytes', 'limitBytes'})
        self.assertEqual((guest['kind'], guest['phase'], guest['reason']),
                         ('execute', 'inventory', 'inventory.metadata'))
        self.assertEqual(guest['programBytes'], len(command.encode()))
        self.assertGreater(guest['entriesVisited'], 0)
        summary = self.retained_summary(bundle, resource)
        public = ('verification.guest-rejected: workspace inventory rejected file metadata; '
                  'secondary: recovery refused an ambiguous launch')
        self.assertEqual(summary, f"{public}; private evidence: {resource['run_id']}/fixture attempt {resource['acpx_attempt_key']}")

    def retained_summary(self, bundle, resource):
        display = '''
import { GraphStore } from './store.ts';
import { failureDiagnostic } from './lib/failure-diagnostic.ts';
import { readFileSync } from 'node:fs';
const [path, runId, operationId, attemptKey] = process.argv.slice(1);
const store = new GraphStore({ dbPath: process.env.DELEGATE_GRAPH_DB });
try {
    store.retainRunEvidence(runId, `failure-${operationId}.json`, readFileSync(path));
    console.log(failureDiagnostic(store.dbPath, { runId, operationId, attemptKey }));
} finally { store.close(); }
'''
        summary = subprocess.check_output([core.NODE, '--experimental-strip-types', '--input-type=module',
                                           '-e', display, str(bundle), resource['run_id'], resource['operation_id'],
                                           resource['acpx_attempt_key']], cwd=SCRIPTS.parent, text=True).strip()
        return summary

    def test_review(self):
        self.run_attempt(True)

    @unittest.skipUnless(os.environ.get('WAVE_TEST_RUNTIME_DIR'), 'requires pinned Linux Node')
    def test_interactive_node(self):
        import vm_broker as broker
        from vm.transfer import NODE
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ('Image', 'noble-server-cloudimg-arm64-root.tar.xz'):
                (root / name).symlink_to(Path(os.environ['WAVE_TEST_IMAGE_DIR']) / name)
            (root / 'node').symlink_to(Path(os.environ['WAVE_TEST_RUNTIME_DIR']) / 'node')
            spec = {'source': {'script.js': 'console.log("node-check")'}, 'owned': [], 'readOnly': True,
                    'images': str(root), 'node': NODE, 'inputs': {'sample': 'YWJj'}, 'attempt': 'trial'}
            import base64, zipfile
            wheel = root / 'sample-1-py3-none-any.whl'
            with zipfile.ZipFile(wheel, 'w', zipfile.ZIP_DEFLATED) as archive:
                archive.writestr('sample/__init__.py', 'value = 42')
                archive.writestr('sample-1.dist-info/WHEEL', 'Root-Is-Purelib: true\nTag: py3-none-any\n')
            spec['inputs'][wheel.name] = base64.b64encode(wheel.read_bytes()).decode()
            spec['source']['asset'] = '\0' + base64.b64encode(b'\xff\0' * 150000).decode()
            program = '''import subprocess, os, sample
assert sample.value == 42 and not os.access(sample.__file__, os.W_OK)
assert open('asset','rb').read() == bytes([255,0]) * 150000
assert not os.access('/inputs/sample', os.W_OK)
assert open('/inputs/sample').read() == 'abc'
subprocess.run(['/busybox', 'echo', 'shell-check'], check=True)
subprocess.run(['/usr/bin/node', 'script.js'], check=True)
print('WAVE_ERROR:' + 'x' * 100000)
raise SystemExit(7)'''
            with patch.object(broker, 'ask', side_effect=[{'check': program}, {'answer': 'checked', 'program': ''}]) as ask:
                self.assertEqual(broker.execute(root / 'vm.json', spec, 'test'), 'checked')
            payload = json.loads(ask.call_args_list[1].args[1])
            self.assertEqual(payload['binaryAssets'], ['asset'])
            self.assertNotIn('asset', payload['source'])
            check = payload['checks'][0]
            self.assertEqual(check['status'], 7)
            self.assertEqual(len(check['output']), 4096)
            self.assertIn('node-check', check['output'])
            self.assertIn('shell-check', check['output'])
            self.assertIn('checks', json.loads((root / 'vm.execution').read_bytes()))
            wait_for_finished_progress(root)

    def test_applied_review(self):
        self.run_attempt(True, applied=True)

    def test_home_create(self):
        self.run_attempt(False, mode='home')

    def test_operations_checkpoint(self):
        self.run_attempt(False, mode='operations')

    def test_claude_session(self):
        self.run_attempt(True, model='claude-code/claude-opus-5-5')

    def test_codex_session(self):
        self.run_attempt(True, model='openai-codex/gpt-5.6-luna')

    def test_exited_invalid_proposal_closes_real_session(self):
        self.run_attempt(True, model='openai-codex/invalid-reply')

    def test_cancel_during_acpx_startup(self):
        self.run_attempt(True, model='openai-codex/cancel-startup')

    def test_operator_catalog_session(self):
        self.run_attempt(True, model='openai-codex/fixture-model')

    @unittest.skipUnless(os.environ.get('WAVE_TEST_ONLINE_IMAGES'), 'requires explicit network opt-in')
    def test_online_service_and_binary(self):
        self.run_attempt(False, online=True)

    def test_collect_retains_verified_snapshot_identity(self):
        import vm_dispatch as vm
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'vm.json'
            identity = vm.build_identity('a' * 40, {}, None)
            spec = dict(policy=vm.POLICY, attempt='fixture', revision='a' * 40, readOnly=True,
                        buildInput=identity, source={})
            path.write_text(json.dumps(spec))
            path.with_suffix('.execution').write_text(json.dumps(dict(spec, kind='execute', command='pass')))
            resource = dict(vm_request=str(path), acpx_attempt_key='fixture', base_revision=spec['revision'], read_only=True)
            with patch.object(vm, 'recover', side_effect=lambda db, request, token, verify: verify({})):
                self.assertEqual(vm.collect(resource), ([], None))
            self.assertEqual(resource['vm_snapshot_sha256'], identity['snapshotSha256'])

    def test_workflow_transport_validation(self):
        import vm_dispatch as vm
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            resource = dict(attempt_dir=tmp, base_dir=tmp, owned_paths=[], read_only=True,
                            base_revision='vm-create-only', acpx_attempt_key='fixture')
            workflow = dict(version=1, graph='research', inputBudget=50000)
            config = dict(node='search', selectedModel='offline/model', noTerminal=False)
            for extra, data, error in [({'inputBudget': True}, {}, 'invalid VM workflow'),
                                       ({'pagesDigest': 'wrong'}, {'workflowPages': b'{}'}, 'workflow_pages_integrity'),
                                       ({'skillsDigest': 'wrong'}, {'workflowSkills': b'[]'}, 'skill_integrity')]:
                with self.assertRaisesRegex(ValueError, error):
                    vm.configure(resource, dict(config, workflow={**workflow, **extra}, **data),
                                 os.environ['WAVE_TEST_IMAGE_DIR'], None, 'node')
            self.assertEqual(list(root.iterdir()), [])

    def test_detached_invalid_output(self):
        self.run_attempt(False, detached=True, model='offline/invalid-output')

    def test_detached_edited_rename(self):
        self.run_attempt(False, detached=True, model='offline/rename')

    def test_detached_invalid_rename(self):
        self.run_attempt(False, detached=True, model='offline/rename-invalid')

    def test_detached_invalid_typescript(self):
        self.run_attempt(False, detached=True, model='offline/invalid-typescript')

    def test_detached_source_correction(self):
        self.run_attempt(False, detached=True, model='offline/source-correction')

    def test_detached_build(self):
        self.run_attempt(False, detached=True)

    def test_corrected_proposal_stages_only_valid_owned_bytes(self):
        self.run_attempt(False, model='offline/correction')

    def run_attempt(self, review, applied=False, mode='repository', model='offline/fixture', online=False, generation=None, detached=False):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ):
            root = Path(tmp).resolve()
            self.addCleanup(os.chdir, Path.cwd())
            repo, private = root / 'repo', root / 'private'
            repo.mkdir()
            private.mkdir(mode=0o700)
            os.chdir(repo)
            (repo / 'screen.py').write_text('before')
            (repo / 'module.py').write_text('x=1\n')
            if not review:
                for i in range(150):
                    (repo / f'data{i}').write_text('x' * 1024)
                (repo / 'large').write_text('y' * 262144)
            for args in [['init', '-q'], ['add', '.'], ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']]:
                subprocess.run(['git', *args], check=True)
            os.environ.update(HOME=str(root), DELEGATE_GRAPH_DB=str(root / 'graph.db'),
                              PI_WAVE_VM_IMAGES=os.environ['WAVE_TEST_IMAGE_DIR'])
            if mode == 'home':
                workflow = dict(version=1, graph='build', inputBudget=1000000)
                (private / 'vm-workflow.json').write_text(json.dumps(workflow))
            if detached:
                import hashlib
                workflow = dict(version=1, graph='build', inputBudget=1000000)
                for name, raw in [('pages', b'{"@wave/history":"test"}'), ('skills', b'[]')]:
                    (private / f'workflow-{name}.json').write_bytes(raw)
                    workflow[name + 'Digest'] = hashlib.sha256(raw).hexdigest()
                (private / 'vm-workflow.json').write_text(json.dumps(workflow))
                source = repo
                repo = root / 'build-worktrees' / 'run_fixture'
                repo.parent.mkdir(mode=0o700)
                subprocess.run(['git', 'worktree', 'add', '--detach', '--quiet', str(repo), 'HEAD'], check=True)
                os.chdir(repo)
            task = private / 'task'
            task.write_text('edit fixture')
            source_correction = model == 'offline/source-correction'
            corrected = source_correction or model == 'offline/correction'
            owned = ['screen.py', 'strings.json'] if corrected else ['screen.py']
            move = model in ('offline/rename', 'offline/rename-invalid')
            if move or model == 'offline/invalid-typescript':
                owned.append('new.ts')
            if mode == 'repository' and (not review or applied):
                revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
                build = dict(revision=revision, owned=[] if applied else owned)
                if move:
                    build['renames'] = [{'from': 'screen.py', 'to': 'new.ts'}]
                (private / 'vm-build.json').write_text(json.dumps(build))
                (repo / 'module.py').write_text('private-staged')
                subprocess.run(['git', 'add', 'module.py'], check=True)
                (repo / 'module.py').write_text('private-unstaged')
                (repo / 'journeys').write_text('private-untracked')
            provider_id, model_id = model.split('/', 1)
            args = core.build_parser().parse_args(['start', str(private), 'implementer', '--node', 'implement', '--model', model,
                                                   '--access-mode', 'owned-write', '--owned-paths-json', json.dumps(owned)])
            command = 'import sys; sys.dont_write_bytecode=False; import module, os; assert os.getuid()==65534 and len(open("large").read())==262144; open("screen.py","w").write("after")'
            if not review or applied:
                (private / 'vm-inputs.json').write_text(json.dumps({'sample': 'YWJj'}))
                command = "assert open('/inputs/sample').read() == 'abc'; " + command
            node, role = 'implement', 'implementer'
            answer = 'edited'
            if applied:
                node, role = 'review', 'reviewer'
                revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
                files = [{'revision': revision, 'path': 'screen.py', 'text': 'after'},
                         {'revision': revision, 'path': 'new.py', 'text': 'added'}]
                for item in files:
                    (repo / item['path']).write_text(item['text'])
                (private / 'vm-applied.json').write_text(json.dumps(files))
                args = core.build_parser().parse_args(['start', str(private), role, '--node', node, '--model', model,
                    '--access-mode', 'read-only', '--owned-paths-json', '[]'])
                command = ''
                answer = 'Static inspection only\nVERDICT: PASS'
            elif review:
                node, role = 'review', 'reviewer'
                revision = 'a' * 64
                task.write_text(f'screen.py frozen evidence\nREVISION: {revision}\n')
                args = core.build_parser().parse_args(['start', str(private), role, '--node', node, '--model', model,
                    '--access-mode', 'read-only', '--owned-paths-json', '[]', '--no-terminal', '--vm-review-revision', revision])
                command = ''
                answer = f'Static inspection only\nREVISION: {revision}\nVERDICT: PASS'
                os.chdir(private)
            if mode != 'repository':
                task.write_text('create report without reading screen.py')
                command = "import os; assert not os.listdir('.'); open('report','w').write('{\"jobsSaved\":3}')"
                options = ['--workspace-mode', 'home']
                if mode == 'operations':
                    node, role = 'source_search', 'searcher'
                    producer = "import http.server, pathlib, sys; pathlib.Path('snapshot').write_bytes(b'data'); http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), http.server.SimpleHTTPRequestHandler).serve_forever()"
                    service = dict(name='feed', description='Synthetic snapshot', executable=sys.executable,
                                   args=['-I', '-c', producer, '{port}'], readyTimeoutSeconds=5,
                                   env={'WAVE_SNAPSHOT_URL': 'http://127.0.0.1:{port}/snapshot'})
                    command = "assert open('/inputs/service-feed').read() == 'data'; " + command
                    options = ['--vm-operations', '--host-services-json', json.dumps([service]), '--command-json',
                               json.dumps(dict(executable='python3', args=['-c', command], cwd=str(repo), checkpoint='report'))]
                    command = ''
                    answer = 'Observed report.\nVERDICT: DONE'
                args = core.build_parser().parse_args(['start', str(private), role, '--node', node, '--model', model,
                    '--access-mode', 'owned-write', '--owned-paths-json', '["report"]', *options])
            if online:
                server = '''import http.server,sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        assert self.path == '/exchange'
        assert self.rfile.read(int(self.headers['Content-Length'])) == b'question'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'fixture-response')
http.server.HTTPServer(('127.0.0.1',int(sys.argv[1])),Handler).serve_forever()'''
                service = dict(name='talk', description='Synthetic interactive service', executable=sys.executable,
                               args=['-I', '-c', server, '{port}'], readyTimeoutSeconds=5,
                               env={'WAVE_RPC_URL': 'http://127.0.0.1:{port}/exchange'})
                args.host_services_json = json.dumps([service])
                args.vm_nat = True
                args.vm_dns = '1.1.1.1'
                command = 'import socket; assert socket.getaddrinfo("pypi.org",443); open("screen.py","wb").write(bytes([255,0]))'
            if corrected:
                labels = (json.dumps({'label': 'Caffè "A"\\B'}, ensure_ascii=False) + '\n').encode()
                command += f"; open('strings.json','xb').write({labels!r})"
            if move:
                command += "; os.rename('screen.py','new.ts')"
                text = 'const n: number = 1;' if model_id == 'rename' else 'const n: = 1;'
                command += f"; open('new.ts', 'w').write({text!r})"
            if model_id == 'invalid-typescript':
                command += "; open('new.ts', 'x').write('const private_sentinel: = 1;')"
            if model_id == 'invalid-output':
                command += "; open('screen.py','w').write('private_sentinel =')"
            if model_id == 'rejected-inventory':
                command += "; os.chmod('screen.py', 0o600)"
            if command:
                call = dict(name='submit_changes', arguments=dict(answer=answer, program=command))
            else:
                findings, verdict = answer.split('\nVERDICT: ')
                call = dict(name='submit_review', arguments=dict(findings=findings, verdict=verdict))
            text = json.dumps(call)
            if model_id == 'invalid-reply':
                text = 'malformed synthetic reply'
            event = {'type': 'message_end', 'message': {'role': 'assistant', 'provider': provider_id, 'model': model_id,
                     'stopReason': 'stop', 'content': [{'type': 'text', 'text': text}]}}
            if provider_id != 'offline' and model_id != 'invalid-reply':
                event['message'].update(stopReason='toolUse', content=[dict(type='toolCall', id='one', rawArguments=json.dumps(call['arguments']), **call)])
            trap = root / 'agentfs'
            trap.write_text('#!/bin/sh\ntouch "$HOME/agentfs-invoked"\nexit 88\n')
            trap.chmod(0o700)
            fake = root / 'pi'
            provider = '#!/bin/sh\nset -eu\ncase " $* " in *" --no-tools "*) :;; *) exit 1;; esac\n'
            if source_correction:
                rejected = json.loads(json.dumps(event))
                rejected['message']['content'][0]['text'] = json.dumps(dict(name='submit_changes', arguments={
                    'answer': answer, 'program': r'x = 1\ny = 2'}))
                provider += ('grep -q screen.py\ncase "$*" in *"Not executed. Replace the complete program"*) :;;\n'
                             '*) cat <<\'EOF\'\n' + json.dumps(rejected) + '\nEOF\nexit 0;;\nesac\n')
            elif corrected:
                rejected = json.loads(json.dumps(event))
                rejected['message']['content'][0]['text'] = json.dumps(dict(name='submit_changes', arguments={
                    'program': "open('screen.py','w').write('rejected'); raise RuntimeError('must not execute')"}))
                provider += ('grep -q screen.py\ncase "$*" in *"previous reply was invalid (schema-policy: missing-field)"*) :;;\n'
                             '*) cat <<\'EOF\'\n' + json.dumps(rejected) + '\nEOF\nexit 0;;\nesac\n')
            elif online:
                query = json.loads(json.dumps(event))
                query['message']['content'][0]['text'] = json.dumps(dict(name='call_service', arguments=dict(service='talk', message='question')))
                provider += ('if ! grep -q fixture-response; then\ncat <<\'EOF\'\n' + json.dumps(query) + '\nEOF\nexit 0\nfi\n')
            elif applied:
                program = ("assert open('/inputs/sample').read() == 'abc'; "
                           "assert open('screen.py').read() == 'after'; print('observed-working-copy')")
                probe = json.loads(json.dumps(event))
                probe['message']['content'][0]['text'] = json.dumps(dict(name='run_check', arguments=dict(check=program)))
                provider += ('case "$*" in *"previous reply was invalid"*|*"batch rejected"*) exit 2;; esac\n'
                             'payload=$(cat)\nprintf "%s" "$payload" | grep -Fq \'"runtimeOnlyInputs": ["sample"]\'\n'
                             'if ! printf "%s" "$payload" | grep -q \'"output": "observed-working-copy\'; then\ncat <<\'EOF\'\n'
                             + json.dumps(probe) + '\nEOF\nexit 0\nfi\n')
            else:
                provider += 'grep -q screen.py\n'
            fake.write_text(provider + 'cat <<\'EOF\'\n' + json.dumps(event) + '\nEOF\n')
            fake.chmod(0o700)
            os.environ['PATH'] = str(root) + os.pathsep + os.environ['PATH']
            credentials = {}
            if provider_id != 'offline':
                credentials = {'CODEX_HOME': str(root)}
                required = 'CLAUDE_CODE_OAUTH_TOKEN' if provider_id == 'claude-code' else 'CODEX_HOME'
                fake.write_text('#!/bin/sh\nset -eu\ntest -n "$' + required + '"\ntest "$3" = "' + model + '"\ncat <<\'EOF\'\n' + json.dumps(event) + '\nEOF\n')
            if provider_id == 'claude-code':
                os.environ['PI_CODING_AGENT_DIR'] = str(root)
                (root / 'claude-code-headers.json').write_text(json.dumps(dict(schemaVersion=1, claudeCodeVersion='2.1.332')))
                fake.write_text(fake.read_text().replace('set -eu\n', 'set -eu\ngrep -Fq 2.1.332 "$PI_CODING_AGENT_DIR/claude-code-headers.json"\n'))
                store = root / 'auth.json'
                store.write_text(json.dumps({'claude-code': dict(type='oauth', access='sk-ant-oat' + 'x' * 40, expires=9000000000000)}))
                store.chmod(0o600)
            if provider_id == 'openai-codex':
                os.environ['CODEX_HOME'] = str(root)
                (root / 'auth.json').write_text(json.dumps({'tokens': {'access_token': 'synthetic'}}))
                catalog = root / 'custom.json'
                os.environ['PI_MODEL_CATALOG'] = str(catalog)
                entry = dict(id=model_id, contextWindow=42000, maxTokens=3000, apiKey='private')
                catalog.write_text(json.dumps({'providers': {provider_id: {'models': [entry]}}}))
                if model_id == 'fixture-model':
                    fake.write_text(fake.read_text().replace('set -eu\n', 'set -eu\ngrep -Fq fixture-model "$PI_CODING_AGENT_DIR/models.json"\n! grep -Fq private "$PI_CODING_AGENT_DIR/models.json"\n'))
            provider_env = nullcontext() if provider_id != 'offline' else patch.object(core, 'provider_runtime_environment', return_value=(credentials, []))
            if generation is not None:
                args.vm_generation = generation
            with patch.object(core, 'ACTIVE_TRANSPORT', 'headless'), provider_env:
                resource, environment = core.prepare_acpx_attempt(private, args, {'run_label': uuid.uuid4().hex}, 'fixture', model, task, node)
                if (private / 'vm-build.json').exists():
                    frozen = json.loads((Path(resource['attempt_dir']) / 'vm.json').read_text())
                    if detached:
                        self.assertEqual(frozen['workflow'], workflow)
                        self.assertIn('buildInput', frozen)
                        for name in ('pages', 'skills'):
                            copy = Path(resource['attempt_dir']) / f'workflow-{name}.json'
                            self.assertEqual(copy.stat().st_mode & 0o777, 0o600)
                            self.assertEqual(copy.read_bytes(), (private / copy.name).read_bytes())
                    self.assertEqual(frozen.get('generation'), generation)
                    self.assertEqual(frozen['source']['module.py'], 'x=1\n')
                    self.assertNotIn('journeys', frozen['source'])
            if provider_id != 'offline':
                request = Path(resource['vm_request'])
                request.write_text(json.dumps(dict(json.loads(request.read_bytes()), providerNode=str(fake))))
            if model_id == 'cancel-startup':
                finished = root / 'provider-finished'
                fake.write_text(f'#!/bin/sh\nsleep 8\ntouch "{finished}"\n')
                with subprocess.Popen([core.first_launcher(resource)], env=environment) as worker:
                    result = subprocess.run([resource['acpx_cancel_script']], capture_output=True, timeout=45)
                    worker.wait(timeout=30)
                    self.assertFalse(finished.exists(), 'cancelled provider continued to completion')
                    self.assertEqual(result.returncode, 0, result.stdout)
                    proof = json.loads(result.stdout)
                    self.assertTrue(all(proof[k] is True for k in ('cancelled', 'structuredCancelled', 'closed', 'noSession')))
                return
            if applied:
                self.assertEqual(json.loads(Path(resource['vm_request']).read_bytes())['source'],
                                 {'screen.py': 'after', 'new.py': 'added', 'module.py': 'x=1\n'})
            elif review:
                self.assertEqual(json.loads(Path(resource['vm_request']).read_bytes())['source'], {})
                self.assertTrue(json.loads(Path(resource['worker_config']).read_bytes())['noTerminal'])
            core.ACTIVE_TRANSPORT = 'headless'
            resource.update(model=model, run_dir=str(private), agent='fixture', role=role, node=node, tab=None, pane=None, worker_pid=None)
            self.assertEqual(resource['execution'], 'acpx-vm')
            self.assertEqual(Path(resource['agentfs_db_path']), Path(resource['vm_request']).with_suffix('.db'))
            self.assertNotIn('agentfs run', Path(core.first_launcher(resource)).read_text())
            if model_id == 'invalid-reply':
                with subprocess.Popen([core.first_launcher(resource)], env=environment) as worker:
                    resource['worker_pid'] = worker.pid
                    worker.wait(timeout=160)
                with self.assertRaises(core.DelegateError) as failure:
                    core.settle_runtime_attempt(private, resource)
                self.assertEqual(str(failure.exception), 'VM provider invalid proposal (syntax then syntax)')
                self.assertEqual(resource['session_closure'], 'close-proved')
                return
            result = subprocess.run([core.first_launcher(resource)], env=environment, timeout=160, check=False)
            debug = Path(resource['vm_request']).with_suffix('.debug')
            if model_id == 'rejected-inventory':
                self.assert_inventory_rejection(private, resource, command)
                self.assertEqual((repo / 'screen.py').read_text(), 'before')
                return
            if result.returncode and debug.is_file():
                self.fail(json.loads(debug.read_bytes()).get('broker', 'VM worker failed'))
            self.assertEqual(result.returncode, 0)
            if model_id in ('invalid-output', 'invalid-typescript', 'rename-invalid'):
                with self.assertRaises(core.DelegateError):
                    core.settle_runtime_attempt(private, resource)
                self.assertFalse((private / 'runtime-settlement-fixture.json').exists())
                self.assertFalse(Path(resource['vm_request']).with_suffix('.correction').exists())
                self.assertEqual((repo / 'screen.py').read_text(), 'before')
                bundle = private / 'failure-fixture.json'
                data = json.loads(bundle.read_bytes())
                self.assertEqual(data['vmFailure'], 'source.invalid')
                typescript = move or model_id == 'invalid-typescript'
                self.assertEqual(data['sourceReports'][0]['path'], 'new.ts' if typescript else 'screen.py')
                self.assertEqual(data['sourceReports'][0]['status'], 'invalid')
                self.assertFalse((repo / 'new.ts').exists())
                summary = self.retained_summary(bundle, resource)
                self.assertNotIn('private_sentinel', summary)
                self.assertNotIn('screen.py', summary)
                self.assertNotIn('new.ts', summary)
                self.assertIn('source report #1' if typescript else 'source report #1, line 1', summary)
                return
            if corrected and not source_correction:
                self.assertEqual([{k: v for k, v in r.items() if k in ('call', 'reason', 'detail', 'namespace', 'shape')} for r in json.loads(debug.read_bytes())['proposalRejections']], [dict(call=1, reason='schema-policy', detail='missing-field')])
            # Start collection in a fresh interpreter, without the proposal provider.
            fake.write_text('#!/bin/sh\nexit 99\n')
            output = private / 'collected.json'
            subprocess.run([sys.executable, '-I', '-B', str(Path(__file__).resolve()), '--collect', str(output)],
                           input=json.dumps(resource).encode(), timeout=180, check=True)
            evidence = json.loads(output.read_bytes())
            record = json.loads(Path(evidence['settlementEvidencePath']).read_bytes())
            self.assertEqual(evidence['postSettlementFailures'], [])
            if mode != 'repository':
                self.assertEqual(record['stagedFiles'], 1)
                self.assertEqual(record['candidate']['kind'], 'coding' if mode == 'home' else 'operational')
                if mode == 'operations':
                    self.assertEqual(record['candidate']['checkpoint']['jobsSaved'], 3)
                self.assertFalse((repo / 'report').exists())
            elif review:
                self.assertEqual(record['candidate']['kind'], 'research')
                self.assertEqual(record['stagedFiles'], 0)
                self.assertEqual([c['status'] for c in json.loads(record['vmProof'])['checks']], [0] if applied else [])
            else:
                if online:
                    self.assertFalse((Path(resource['host_services_root']) / 'running.json').exists())
                    self.assertEqual(json.loads(record['vmProof'])['excluded'], [])
                else:
                    self.assertEqual(json.loads(record['vmProof'])['excluded'][0]['source'], 'module.py')
                self.assertEqual(record['stagedFiles'], len(owned) - int(move))
                if move:
                    content = root / 'runtime-content'
                    manifest = json.loads((content / record['observation']['manifest']['sha256']).read_bytes())
                    changes = {item['path']: item['after'] for item in manifest['changes']}
                    self.assertIsNone(changes['screen.py'])
                    self.assertEqual((content / changes['new.ts']['sha256']).read_text(), 'const n: number = 1;')
                    report, = json.loads(record['vmProof'])['sourceReports']
                    self.assertEqual((report['path'], report['status']), ('new.ts', 'valid'))
                self.assertEqual(record['candidate']['kind'], 'coding')
                if corrected:
                    content = root / 'runtime-content'
                    manifest = json.loads((content / record['observation']['manifest']['sha256']).read_bytes())
                    changes = {item['path']: (content / item['after']['sha256']).read_bytes() for item in manifest['changes']}
                    self.assertEqual(changes, {'screen.py': b'after', 'strings.json': labels})
                    if source_correction:
                        proof = json.loads(record['vmProof'])
                        self.assertEqual(proof['sourceHistory'], 'preflight.syntax')
                        rows = proof['sourceReports']
                        self.assertEqual([(r['path'], r['status']) for r in rows],
                                         [('screen.py', 'valid'), ('strings.json', 'unchecked')])
                        for row in rows:
                            self.assertEqual(row['revision'], revision)
                            self.assertEqual(row['sha256'], hashlib.sha256(changes[row['path']]).hexdigest())
                    self.assertFalse((repo / 'strings.json').exists())
            self.assertEqual((repo / 'screen.py').read_text(), 'after' if applied else 'before')
            if detached:
                self.assertEqual((source / 'screen.py').read_text(), 'before')
                self.assertEqual(subprocess.check_output(['git', 'status', '--porcelain'], cwd=source), b'')
            self.assertFalse((repo / '__pycache__').exists())
            self.assertFalse((root / 'agentfs-invoked').exists())


if __name__ == '__main__':
    if sys.argv[1:2] == ['--transcript']:
        transcript_boundary(Path(sys.argv[2]), sys.argv[3])
    elif sys.argv[1:2] == ['--collect']:
        core.ACTIVE_TRANSPORT = 'headless'
        destination = Path(sys.argv[2])
        destination.write_text(json.dumps(core.settle_runtime_attempt(destination.parent, json.load(sys.stdin))))
    else:
        unittest.main()
