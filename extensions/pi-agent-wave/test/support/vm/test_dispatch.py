"""Run with WAVE_TEST_IMAGE_DIR. Real ACPX, VM, collector; no live provider."""
from contextlib import nullcontext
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


class MandatoryVM(unittest.TestCase):
    def test_provider_diagnostic_only_accepts_a_fixed_category_or_http_status(self):
        import time
        from vm_broker import ask, ProviderFailure
        spec = {'model': 'claude-code/fixture', 'providerNode': 'node', 'pi': 'pi', 'thinking': None}
        with patch.dict(os.environ, {'CLAUDE_CODE_OAUTH_TOKEN': 'synthetic'}, clear=True):
            for stderr, expected in [('VM provider HTTP 401\n', 'HTTP 401'),
                                     ('VM provider HTTP 429 rate limited\n', 'HTTP 429 rate limited'),
                                     ('VM provider stream failed\n', 'stream failed'),
                                     ('VM provider HTTP 401\nsecret\n', 'request failed'),
                                     ('secret', 'request failed')]:
                failure = subprocess.CompletedProcess([], 1, '', stderr)
                with patch('vm_broker.subprocess.run', return_value=failure), self.assertRaises(ProviderFailure) as caught:
                    ask(spec, '{}', 'system', time.monotonic() + 10)
                self.assertEqual(str(caught.exception), 'VM provider ' + expected)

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
        with patch.object(broker.subprocess, 'run', return_value=repeat) as run:
            with self.assertRaisesRegex(broker.ProviderFailure, 'schema-policy then schema-policy'):
                broker.proposal(spec, 'task')
            self.assertEqual(run.call_count, 10)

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

    def test_only_terminal_broker_failure_explains_missing_vm_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'worker.stdout.ndjson'
            resource = {'attempt_dir': tmp}
            for message in ('VM provider HTTP 429 rate limited', 'VM provider HTTP 400 unsupported model', 'VM provider stream failed',
                            'VM provider invalid event stream', 'VM provider invalid proposal JSON',
                            'VM provider invalid proposal JSON (empty then object)', 'VM provider invalid proposal JSON (object then object)',
                            'VM provider invalid proposal (argument-integrity then blocks)', 'VM execution invalid JSON'):
                event = {'jsonrpc': '2.0', 'id': 2, 'error': {'code': -32603, 'message': message}}
                path.write_text(json.dumps(event) + '\n')
                self.assertEqual(core.vm_provider_failure(resource), message)
                path.write_text(json.dumps(event) + '\n{}\n')
                self.assertIsNone(core.vm_provider_failure(resource))
                event['error']['message'] += ' secret'
                path.write_text(json.dumps(event))
                self.assertIsNone(core.vm_provider_failure(resource))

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

    def test_codex_minimal_credentials(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            root = Path(tmp)
            (root / '.codex').mkdir()
            source = root / '.codex/auth.json'
            source.write_text(json.dumps({'tokens': {'access_token': 'synthetic', 'refresh_token': 'private'}}))
            env, links = core.provider_runtime_environment(root / 'attempt', root / 'home', root, 'openai-codex/gpt-5.4')
            copy = Path(env['CODEX_HOME']) / 'auth.json'
            self.assertEqual(json.loads(copy.read_bytes()), {'tokens': {'access_token': 'synthetic'}})
            self.assertEqual(copy.stat().st_mode & 0o777, 0o600)
            self.assertNotIn('INITIAL_AGENT_MODE', env)
            self.assertEqual(len(links), 1)

    def test_vm_never_inspects_host_mounts_or_downgrades_settlement(self):
        resource = {'execution': 'acpx-vm', 'agentfs_home': 'unused'}
        with patch.object(core, 'run', side_effect=AssertionError('unexpected host operation')):
            self.assertEqual(core.release_agentfs_session(resource), [])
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
        for replies in [[read], [[{'read': __file__, 'offset': 0}]], [[{'read': 'large', 'offset': -1}]],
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
    def test_collection(self):
        self.run_attempt(False)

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

    def test_applied_review(self):
        self.run_attempt(True, applied=True)

    def test_home_create(self):
        self.run_attempt(False, mode='home')

    def test_operations_checkpoint(self):
        self.run_attempt(False, mode='operations')

    def test_claude_session(self):
        self.run_attempt(True, model='claude-code/claude-opus-5-5')

    def test_codex_session(self):
        self.run_attempt(True, model='openai-codex/gpt-5.4')

    def test_exited_invalid_proposal_closes_real_session(self):
        self.run_attempt(True, model='openai-codex/invalid-reply')

    def test_operator_catalog_session(self):
        self.run_attempt(True, model='openai-codex/fixture-model')

    @unittest.skipUnless(os.environ.get('WAVE_TEST_ONLINE_IMAGES'), 'requires explicit network opt-in')
    def test_online_service_and_binary(self):
        self.run_attempt(False, online=True)

    def run_attempt(self, review, applied=False, mode='repository', model='offline/fixture', online=False):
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
            task = private / 'task'
            task.write_text('edit fixture')
            provider_id, model_id = model.split('/', 1)
            args = core.build_parser().parse_args(['start', str(private), 'implementer', '--node', 'implement', '--model', model,
                                                   '--access-mode', 'owned-write', '--owned-paths-json', '["screen.py"]'])
            command = 'import sys; sys.dont_write_bytecode=False; import module, os; assert os.getuid()==65534 and len(open("large").read())==262144; open("screen.py","w").write("after")'
            if not review:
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
            if online:
                query = json.loads(json.dumps(event))
                query['message']['content'][0]['text'] = json.dumps(dict(name='call_service', arguments=dict(service='talk', message='question')))
                provider += ('if ! grep -q fixture-response; then\ncat <<\'EOF\'\n' + json.dumps(query) + '\nEOF\nexit 0\nfi\n')
            elif applied:
                program = "assert open('screen.py').read() == 'after'; print('observed-working-copy')"
                probe = json.loads(json.dumps(event))
                probe['message']['content'][0]['text'] = json.dumps(dict(name='run_check', arguments=dict(check=program)))
                provider += ('if ! grep -q \'"output": "observed-working-copy\'; then\ncat <<\'EOF\'\n'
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
            with patch.object(core, 'ACTIVE_TRANSPORT', 'headless'), provider_env:
                resource, environment = core.prepare_acpx_attempt(private, args, {'run_label': uuid.uuid4().hex}, 'fixture', model, task, node)
            if provider_id != 'offline':
                request = Path(resource['vm_request'])
                request.write_text(json.dumps(dict(json.loads(request.read_bytes()), providerNode=str(fake))))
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
            self.assertEqual(result.returncode, 0, Path(resource['worker_config']).read_text())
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
                self.assertEqual(record['stagedFiles'], 1)
                self.assertEqual(record['candidate']['kind'], 'coding')
            self.assertEqual((repo / 'screen.py').read_text(), 'after' if applied else 'before')
            self.assertFalse((repo / '__pycache__').exists())
            self.assertFalse((root / 'agentfs-invoked').exists())


if __name__ == '__main__':
    if sys.argv[1:2] == ['--collect']:
        core.ACTIVE_TRANSPORT = 'headless'
        destination = Path(sys.argv[2])
        destination.write_text(json.dumps(core.settle_runtime_attempt(destination.parent, json.load(sys.stdin))))
    else:
        unittest.main()
