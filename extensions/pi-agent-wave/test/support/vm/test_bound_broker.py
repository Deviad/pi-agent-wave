import errno
import hashlib
import json
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
import vm_broker as broker


def remove_temp_tree(path):
    # macOS APFS can transiently report ENOTEMPTY on rmdir right after unlink under heavy
    # concurrent suite load. Retry bounded; never ignore errors so real leaked files still fail.
    deadline = time.monotonic() + 5.0
    while True:
        try:
            shutil.rmtree(path, ignore_errors=False)
            return
        except FileNotFoundError:
            return
        except OSError as exc:
            if exc.errno not in (errno.ENOTEMPTY, errno.EBUSY) or time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


class BoundBroker(unittest.TestCase):
    def setUp(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(remove_temp_tree, root)
        self.path = root / 'vm.json'
        self.spec = dict(attempt='fixture', images=root.name, model='test', source={}, owned=[], readOnly=True,
                         graphNode='review', workflow=dict(version=1, graph='build', inputBudget=100000),
                         inputs={'doc': 'YQ=='}, readableInputs={'doc': dict(bytes=1, sha256=hashlib.sha256(b'a').hexdigest())})
        self.path.write_text(json.dumps(self.spec))
        self.event = json.dumps(dict(id=1, method='session/prompt', params=dict(sessionId='fixture', prompt=[])))

    def test_dispatch_pin_reaches_real_prompt_child(self):
        import vm_dispatch
        from capabilities.attempt_binding import authorize, revoke
        root = self.path.parent
        attempt = 'run:op:review:0:0:offline/test:pi'
        resource = dict(run_id='run', operation_id='op', acpx_attempt_key=attempt, attempt_dir=str(root),
                        base_dir=str(root), base_revision='vm-create-only', read_only=True, owned_paths=[],
                        worker_config=root / 'config', worker_launcher=root / 'launcher')
        config = dict(agent='pi', selectedModel='offline/test', node='review', noTerminal=False,
                      workflow=self.spec['workflow'], acpxExecutable='unused')
        (root / 'cancel-config.json').write_text('{}')
        with patch.object(vm_dispatch, 'checked'), patch.object(vm_dispatch.shutil, 'which', return_value='unused'):
            vm_dispatch.configure(resource, config, str(root), 'low', 'unused', inputs=self.spec['inputs'],
                                  readable_inputs=self.spec['readableInputs'])
        proxy = shlex.split((root / 'acpx-vm').read_text().splitlines()[-1])
        command = shlex.split(proxy[proxy.index('unused') + 1])
        self.assertEqual(command[-2], '--binding')
        authorize(self.path, json.loads(self.path.read_bytes()), command[-1], 'readInput')
        revoke(self.path)
        child = subprocess.run([*command, '--prompt'], input=self.event.replace('fixture', attempt) + '\n',
                               capture_output=True, text=True, timeout=5, check=True)
        self.assertIn('error', json.loads(child.stdout))
        self.assertFalse(self.path.with_suffix('.claim').exists())

    def test_unpinned_launch_never_executes(self):
        with patch.object(sys, 'stdin', [self.event]), patch.object(broker, 'execute', return_value='unexpected') as execute, patch.object(broker, 'send'):
            with self.assertRaises(ValueError):
                broker.serve(self.path)
            execute.assert_not_called()

    def test_idle_cancellation_blocks_later_prompt(self):
        from capabilities.attempt_binding import issue
        pin = issue(self.path, dict(run_id='run', operation_id='op', acpx_attempt_key='fixture'))
        cancel = json.dumps(dict(method='session/cancel', params=dict(sessionId='fixture')))
        with patch.object(sys, 'stdin', [cancel, self.event]), patch.object(broker, 'send'), \
                patch.object(broker, 'execute', return_value='unexpected') as execute:
            broker.serve(self.path, pin=pin)
            execute.assert_not_called()
        self.assertFalse(self.path.with_name('attempt.epoch').exists())

    def test_active_cancellation_revokes_binding(self):
        from capabilities.attempt_binding import issue
        pin = issue(self.path, dict(run_id='run', operation_id='op', acpx_attempt_key='fixture'))
        inbox = broker.queue.Queue()
        inbox.put(dict(method='session/cancel', params=dict(sessionId='fixture')))
        with patch.object(subprocess, 'Popen') as launch, patch.object(broker.os, 'killpg') as kill, patch.object(broker, 'send'):
            child = launch.return_value.__enter__.return_value
            child.communicate.side_effect = subprocess.TimeoutExpired('fixture', 0.1)
            child.returncode = None
            broker.run_prompt(self.path, json.loads(self.event), inbox, pin)
            kill.assert_called_once_with(child.pid, broker.signal.SIGKILL)
            child.wait.assert_called_once()
        self.assertFalse(self.path.with_name('attempt.epoch').exists())

    def test_revoke_after_provider_before_check(self):
        from capabilities.attempt_binding import issue, revoke
        with self.assertRaises(ValueError):
            issue(self.path, dict(run_id='run', operation_id='op'))
        pin = issue(self.path, dict(run_id='run', operation_id='op', acpx_attempt_key='fixture'))

        def provider(*args):
            revoke(self.path)
            return dict(runCheck=dict(version=2, id='probe', check='pass'))

        with patch.object(sys, 'stdin', [self.event]), patch.object(broker, 'ask', side_effect=provider) as ask, \
                patch.object(broker, 'send') as send, patch.object(broker, 'audit_check') as check, \
                patch.object(broker, 'schema', return_value=[]), patch.object(broker, 'boot') as boot:
            broker.serve(self.path, pin=pin)
            ask.assert_called_once()
            check.assert_not_called()
            boot.assert_not_called()
            self.assertIn('error', send.call_args.kwargs)


    def test_capacity_correction_hint_ordinary_envelope_and_immutable_paths(self):
        draft = {
            'version': 1, 'mode': 'ordinary',
            'unaffectedCanonical': {'r:0': '{}', 'r:2': '{}'},
            'affectedUnitIds': ['r:1'], 'recipeCount': 3,
            'slicesCanonical': 's', 'spansCanonical': 'p',
        }
        issues = [{
            'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'string_bytes', 'unitId': 'errors',
            'field': 'design.recipes[1].steps[0].detail', 'limit': 1024, 'actual': 1646,
            'measure': 'utf8_bytes', 'correctable': True,
        }]
        text = broker.capacity_correction_hint(issues, 3, {}, draft)
        self.assertIn('ONLY top-level keys "slices" and "design"', text)
        self.assertIn('"spans" and "recipes"', text)
        self.assertIn('Do NOT include top-level "units" or "sourceDigest"', text)
        self.assertIn('design.spans', text)
        self.assertIn('design.recipes[0]', text)
        self.assertIn('design.recipes[2]', text)
        self.assertIn('design.recipes[1]', text)
        self.assertIn('byte-identical', text)
        self.assertNotIn('r:', text)
        self.assertNotIn('parentId', text)
        self.assertIn('measured 1646 utf8_bytes, limit 1024 utf8_bytes', text)
        byte_target = max(64, int(1024 * 0.32))
        recipe_target = max(byte_target, int(8192 * 0.7))
        self.assertIn(str(byte_target), text)
        self.assertIn(str(recipe_target), text)
        self.assertIn('3 additional size violations omitted', text)
        self.assertIn('item counts unchanged', text)

    def test_capacity_correction_hint_v1_envelope_and_immutable_paths(self):
        draft = {
            'version': 1, 'mode': 'v1',
            'unaffectedCanonical': {'r:1': '{}'},
            'affectedUnitIds': ['r:0'], 'recipeCount': 2,
            'slicesCanonical': 's',
        }
        issues = [{
            'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'string_bytes', 'unitId': 'ok',
            'field': 'recipes[0].steps[0].detail', 'limit': 1024, 'actual': 1767,
            'measure': 'utf8_bytes', 'correctable': True,
        }]
        text = broker.capacity_correction_hint(issues, 0, {}, draft)
        head = text.split('Do NOT include')[0]
        self.assertIn('ONLY top-level keys "slices" and "recipes"', head)
        self.assertNotIn('"design"', head)
        self.assertNotIn('"units"', head)
        self.assertIn('"design"', text.split('Do NOT include', 1)[1])
        self.assertIn('slices', text)
        self.assertIn('recipes[1]', text)
        self.assertIn('recipes[0]', text)
        self.assertIn('byte-identical', text)
        self.assertNotIn('r:', text)
        self.assertNotIn('parentId', text)
        self.assertIn('measured 1767 utf8_bytes, limit 1024 utf8_bytes', text)

    def test_capacity_correction_hint_adaptive_preserves_goal_and_unit_identity(self):
        draft = {
            'version': 1, 'mode': 'adaptive',
            'sourceDigest': 'd' * 64,
            'unaffectedCanonical': {'unit-b': '{}'},
            'affectedUnitIds': ['unit-a'],
        }
        issues = [{
            'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'string_bytes', 'unitId': 'unit-a',
            'field': 'units[0].recipe.steps[0].detail', 'limit': 1024, 'actual': 1646,
            'measure': 'utf8_bytes', 'correctable': True,
        }]
        text = broker.capacity_correction_hint(issues, 0, {}, draft)
        head = text.split('Do NOT include')[0]
        self.assertIn('ONLY top-level keys "sourceDigest" and "units"', head)
        self.assertNotIn('"slices"', head)
        self.assertNotIn('"design"', head)
        self.assertNotIn('"recipes"', head)
        self.assertIn('Do NOT include "slices"', text)
        self.assertIn('unit-b', text)
        self.assertIn('unit-a', text)
        self.assertIn('sourceDigest', text)
        self.assertIn('goal', text)
        self.assertIn('id, paths, after and checks', text)
        self.assertIn('original array position', text)
        self.assertIn('byte-identical', text)
        self.assertNotIn('r:', text)
        self.assertNotIn('parentId', text)

    def test_capacity_correction_hint_list_count_issue_allows_only_listed_reduction(self):
        draft = {
            'version': 1, 'mode': 'v1',
            'unaffectedCanonical': {},
            'affectedUnitIds': ['r:0'], 'recipeCount': 1,
            'slicesCanonical': 's',
        }
        issues = [{
            'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'list_count', 'unitId': 'ok',
            'field': 'recipes[0].steps', 'limit': 32, 'actual': 41,
            'measure': 'count', 'correctable': True,
        }]
        text = broker.capacity_correction_hint(issues, 0, {}, draft)
        self.assertIn('listed count overflow', text)
        self.assertIn('measured 41 count, limit 32 count', text)
        self.assertNotIn('item counts unchanged', text)
        self.assertNotIn('r:', text)

    def test_capacity_correction_hint_cancels_prior_length_and_uses_tight_byte_margin(self):
        draft = {
            'version': 1, 'mode': 'adaptive', 'sourceDigest': 'd' * 64,
            'unaffectedCanonical': {}, 'affectedUnitIds': ['u1'],
        }
        issues = [{
            'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'string_bytes', 'unitId': 'u1',
            'field': 'units[0].recipe.steps[0].detail', 'limit': 1024, 'actual': 1491,
            'measure': 'utf8_bytes', 'correctable': True,
        }]
        text = broker.capacity_correction_hint(issues, 0, {}, draft)
        self.assertIn('CANCELLED', text)
        self.assertIn('brand-new', text)
        byte_target = max(64, int(1024 * 0.32))
        word_target = max(5, byte_target // 8)
        self.assertIn(f'{byte_target} UTF-8 bytes', text)
        self.assertIn(f'{word_target} English words', text)

    def test_capacity_edit_hint_cancels_prior_length_and_gives_slot_targets(self):
        detail0 = 'A' * 1703
        detail1 = 'B' * 1667
        draft = {
            'version': 1, 'mode': 'ordinary', 'editMode': 'capacity-edits',
            'allowedEdits': [
                {'id': 0, 'recipeIndex': 1, 'stepIndex': 0, 'field': 'detail', 'currentBytes': 1703, 'maxBytes': 1024},
                {'id': 1, 'recipeIndex': 1, 'stepIndex': 1, 'field': 'detail', 'currentBytes': 1667, 'maxBytes': 400},
            ],
            'affectedCanonical': {
                'r:1': __import__('json').dumps({'steps': [{'detail': detail0}, {'detail': detail1}]}, separators=(',', ':')),
            },
        }
        text = broker.capacity_edit_hint(draft)
        self.assertIn('{"edits":[{"id":<integer>,"text":"<single-line detail>"}]}', text)
        self.assertIn('no newlines', text)
        self.assertIn('CANCELLED', text)
        self.assertIn('brand-new', text)
        for slot in draft['allowedEdits']:
            mb = slot['maxBytes']
            tb = max(16, int(mb * 0.32))
            tw = max(4, tb // 8)
            self.assertIn(f'maxBytes={mb} targetUtf8Bytes={tb} targetWords={tw}', text)


    def test_capacity_correction_hint_supplies_bounded_validated_reference(self):
        canon = lambda o: json.dumps(o, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
        rec0 = {
            'version': 1, 'unitId': 'labels', 'kind': 'configuration', 'obligations': ['labels'],
            'artifacts': [{'path': 'labels.txt', 'action': 'modify', 'symbol': 'label'}],
            'collaborators': [], 'decisions': [{'choice': 'Simple labels', 'basis': 'convention', 'strength': 'suggested'}],
            'steps': [{'op': 'configure', 'target': 0, 'detail': 'Set label text.'}],
            'cases': [{'id': 'c1', 'input': 'read labels.txt', 'expect': 'ok'}], 'exclusions': ['errors.txt'],
            'done': {'proofRefs': [], 'predicate': 'existing-review-and-test-gates'},
        }
        rec1 = {**rec0, 'unitId': 'errors', 'obligations': ['errors'], 'steps': [{'op': 'configure', 'target': 0, 'detail': 'O' * 1500}]}
        slices = [{'id': 'labels', 'name': 'Labels', 'task': 'Label text', 'ownedPaths': ['labels.txt']}]
        spans = [{'id': 'labels', 'start': 0, 'end': 20, 'shared': False}]
        marker = 'Validated canonical reference: '
        endmark = ' Reference placement:'

        def extract_ref(hint):
            self.assertIn(marker, hint)
            body = hint.split(marker, 1)[1]
            self.assertIn(endmark, body)
            return json.loads(body.split(endmark, 1)[0])

        d_ord = {
            'version': 1, 'mode': 'ordinary', 'unaffectedCanonical': {'r:0': canon(rec0)},
            'affectedUnitIds': ['r:1'], 'recipeCount': 2,
            'slicesCanonical': canon(slices), 'spansCanonical': canon(spans),
        }
        i_ord = [{'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'string_bytes', 'unitId': 'errors',
                  'field': 'design.recipes[1].steps[0].detail', 'limit': 1024, 'actual': 1600,
                  'measure': 'utf8_bytes', 'correctable': True}]
        t_ord = broker.capacity_correction_hint(i_ord, 0, {}, d_ord)
        self.assertEqual(extract_ref(t_ord), {'slices': slices, 'designSpans': spans, 'unaffectedRecipes': {'0': rec0}})
        self.assertNotIn('r:', t_ord)
        self.assertNotIn('O' * 1500, t_ord)

        d_v1 = {
            'version': 1, 'mode': 'v1', 'unaffectedCanonical': {'r:0': canon(rec0)},
            'affectedUnitIds': ['r:1'], 'recipeCount': 2, 'slicesCanonical': canon(slices),
        }
        t_v1 = broker.capacity_correction_hint(i_ord, 0, {}, d_v1)
        self.assertEqual(extract_ref(t_v1), {'slices': slices, 'unaffectedRecipes': {'0': rec0}})

        unit_b = {
            'id': 'unit-b', 'goal': 'Create timer module', 'paths': ['timer.py'], 'after': [],
            'checks': ['timer-proof'],
            'recipe': {
                'version': 1, 'unitId': 'unit-b', 'kind': 'implementation', 'obligations': ['timer-b'],
                'artifacts': [{'path': 'timer.py', 'action': 'create', 'symbol': 'main'}],
                'collaborators': [], 'decisions': [{'choice': 'Pure functions', 'basis': 'design', 'strength': 'suggested'}],
                'steps': [{'op': 'define', 'target': 0, 'detail': 'Define timer entry.'}],
                'cases': [{'id': 'ok', 'input': 'run', 'expect': '0'}], 'exclusions': ['tests'],
                'done': {'proofRefs': ['timer-proof'], 'predicate': 'all-authorized-proofs-match'},
            },
        }
        sd = 'b' * 64
        d_ad = {
            'version': 1, 'mode': 'adaptive', 'sourceDigest': sd,
            'unaffectedCanonical': {'unit-b': canon(unit_b)}, 'affectedUnitIds': ['unit-a'],
        }
        i_ad = [{'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'string_bytes', 'unitId': 'unit-a',
                 'field': 'units[0].recipe.steps[0].detail', 'limit': 1024, 'actual': 1600,
                 'measure': 'utf8_bytes', 'correctable': True}]
        t_ad = broker.capacity_correction_hint(i_ad, 0, {}, d_ad)
        self.assertEqual(extract_ref(t_ad), {'sourceDigest': sd, 'unaffectedUnits': {'unit-b': unit_b}})
        self.assertNotIn('r:', t_ad)

    def test_capacity_correction_hint_skips_reference_above_48kib_or_bad_canonical(self):
        canon = lambda o: json.dumps(o, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
        big_rec = {
            'version': 1, 'unitId': 'u', 'kind': 'implementation', 'obligations': ['o'],
            'artifacts': [{'path': 'a.py', 'action': 'create', 'symbol': 'f'}],
            'collaborators': [], 'decisions': [{'choice': 'Plain', 'basis': 'design', 'strength': 'suggested'}],
            'steps': [{'op': 'define', 'target': 0, 'detail': 'z' * 1000} for _ in range(30)],
            'cases': [{'id': 'c', 'input': 'i', 'expect': 'e'}], 'exclusions': ['x'],
            'done': {'proofRefs': ['p'], 'predicate': 'all-authorized-proofs-match'},
        }
        issues = [{'version': 1, 'code': 'SPEC_CAPACITY', 'kind': 'string_bytes', 'unitId': 'u20',
                   'field': 'design.recipes[20].steps[0].detail', 'limit': 1024, 'actual': 1600,
                   'measure': 'utf8_bytes', 'correctable': True}]
        small_d = {
            'version': 1, 'mode': 'ordinary', 'unaffectedCanonical': {'r:0': canon(big_rec)},
            'affectedUnitIds': ['r:1'], 'recipeCount': 2,
            'slicesCanonical': canon([{'id': 's', 'name': 'S', 'task': 't', 'ownedPaths': ['a.py']}]),
            'spansCanonical': canon([{'id': 's', 'start': 0, 'end': 5, 'shared': False}]),
        }
        small_t = broker.capacity_correction_hint(issues, 0, {}, small_d)
        self.assertIn('Validated canonical reference:', small_t)
        unaff = {f'r:{i}': canon({**big_rec, 'unitId': f'u{i}'}) for i in range(20)}
        d_big = {
            'version': 1, 'mode': 'ordinary', 'unaffectedCanonical': unaff,
            'affectedUnitIds': ['r:20'], 'recipeCount': 21,
            'slicesCanonical': canon([{'id': f's{i}', 'name': f'S{i}', 'task': 't', 'ownedPaths': ['a.py']} for i in range(21)]),
            'spansCanonical': '[]',
        }
        t_big = broker.capacity_correction_hint(issues, 0, {}, d_big)
        self.assertNotIn('Validated canonical reference:', t_big)
        self.assertIn('ONLY top-level keys "slices" and "design"', t_big)
        self.assertIn('Byte safety target:', t_big)

        d_bad = {
            'version': 1, 'mode': 'ordinary', 'unaffectedCanonical': {'r:0': '{broken'},
            'affectedUnitIds': ['r:1'], 'recipeCount': 2,
            'slicesCanonical': 'not-json', 'spansCanonical': 'p',
        }
        t_bad = broker.capacity_correction_hint(issues, 0, {}, d_bad)
        self.assertNotIn('Validated canonical reference:', t_bad)
        self.assertIn('Byte safety target:', t_bad)


if __name__ == '__main__':
    unittest.main()
