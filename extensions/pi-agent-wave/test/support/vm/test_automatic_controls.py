"""Exercise the shipped catalog with StepExecutor's proof reader; generated code runs only in boot()."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

PACKAGE = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(PACKAGE / 'scripts'), str(PACKAGE / 'lib')]
from adaptive.step_executor import _inventory, _proof
from vm.transfer import boot, prepare


def catalog():
    return json.loads(subprocess.check_output(
        ['node', '--experimental-strip-types', 'test/support/automatic-controls.ts'], cwd=PACKAGE, timeout=15))


def manifest(proof):
    return dict(expectedExit=proof['expectedExit'], assertions=proof['assertions'], fixture='check.py',
                digest=hashlib.sha256(proof['fixture'].encode()).hexdigest())


class AutomaticResults(unittest.TestCase):
    def test_only_exact_status_and_structured_assertions_count(self):
        proofs = catalog()
        self.assertEqual([p['templateId'] for p in proofs],
                         ['timer-red', 'timer-green', 'default-locale', 'default-locale', 'hook-red', 'hook-green'] + ['json-property'] * 4)
        for proof in proofs[6:]:
            path, = proof['paths']
            good, bad = (json.loads(proof['controls'][case][path]) for case in ('good', 'bad'))
            key = proof['parameters']['property']
            self.assertEqual(good, {key: json.loads(proof['parameters']['equals'])})
            self.assertNotEqual(good, bad)
        for proof in proofs:
            check = manifest(proof)
            source = proof['controls']['good']
            facts = {a['key']: a['equals'] for a in check['assertions']}
            output = json.dumps(dict(facts, setup='ok'))
            result = dict(status=check['expectedExit'], output=output, tree=_inventory(source))
            self.assertEqual(_proof(check, result, source)['programSha256'], check['digest'])
            for invalid in ['', '{}', 'true', '[]', '{"setup":"ok"}', json.dumps(facts),
                            output + output, 'Traceback\n' + output, '{"setup":"ok",' + output[1:]]:
                with self.assertRaises(ValueError):
                    _proof(check, dict(result, output=invalid), source)
            for change in (dict(status=1 - result['status']), dict(status=True), dict(tree={})):
                with self.assertRaises(ValueError):
                    _proof(check, {**result, **change}, source)


@unittest.skipUnless(os.environ.get('WAVE_TEST_IMAGE_DIR'), 'requires verified local image files')
class AutomaticBoot(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = Path(tmp.name)
        src = Path(os.environ['WAVE_TEST_IMAGE_DIR'])
        if not src.is_absolute():
            raise ValueError('absolute test image directory required')
        images = cls.root / 'images'
        images.mkdir()
        for name in ('Image', 'noble-server-cloudimg-arm64-root.tar.xz'):
            shutil.copyfile(src / name, images / name)
        with patch.dict(os.environ, PI_WAVE_VM_BOOT_CACHE=str(cls.root / 'boot-cache')):
            prepare(cls.root, images)
        cls.proofs = catalog()

    def probe(self, proof, source):
        program = proof['fixture']
        inputs = {'check.py': base64.b64encode(program.encode()).decode()}
        result = boot(self.root, kind='check', readOnly=True, source=source, owned=[], inputs=inputs, command=program)
        self.assertEqual(result['tree'], _inventory(source))
        return result

    def reject(self, proof, source, reason=None):
        result = self.probe(proof, source)
        with self.assertRaises(ValueError):
            _proof(manifest(proof), result, source)
        if reason:
            self.assertEqual(result['status'], 2, result)
            self.assertEqual(json.loads(result['output']), {'failure': reason})

    def test_every_variant_and_intended_failure(self):
        for proof in self.proofs:
            with self.subTest(template=proof['templateId'], parameters=proof['parameters']):
                source = proof['controls']['good']
                _proof(manifest(proof), self.probe(proof, source), source)
                reason = {'timer-red': 'target-present', 'timer-green': 'status-test', 'default-locale': 'locale',
                          'hook-red': 'target-present', 'hook-green': 'status-test', 'json-property': 'property'}
                self.reject(proof, proof['controls']['bad'], reason[proof['templateId']])

    def test_hook_timer(self):
        red, green = self.proofs[4:6]
        for proof in (red, green):
            good = proof['controls']['good']
            _proof(manifest(proof), self.probe(proof, good), good)
            self.reject(proof, proof['controls']['bad'])
        self.reject(red, {red['paths'][0]: 'def test_hook_command_timer(tmp_path): pass'})
        path, = green['paths']
        for before, after in [('0o600', '0o644'), ('time.monotonic_ns() - start', '1'),
                              ('dict(lane=', 'dict(leak="secret",lane='), ('if dest.is_relative_to(root):', 'if False:')]:
            self.assertIn(before, good[path])
            self.reject(green, {**good, path: good[path].replace(before, after)})

    def test_missing_target_alone_and_fabricated_output_never_prove_red(self):
        red = self.proofs[0]
        self.reject(red, {})
        fake = '''print('{"setup":"ok","missing-target":"timer.py"}')
raise SystemExit(1)'''
        for text in ['', 'def test_status(): pass', 'assert False', 'import unrelated_missing', fake]:
            with self.subTest(text=text):
                self.reject(red, {'tests/test_timer.py': text}, 'collection')
        self.reject(red, {'tests/test_timer.py': 'def broken('})
        for target in ['raise ImportError()', fake]:
            self.reject(red, {**red['controls']['good'], 'timer.py': target}, 'target-present')
        # A non-discriminating internal mutation must not silently certify the submitted test.
        fixture = red['fixture'].replace('SystemExit(0)', 'SystemExit(status)')
        self.assertNotEqual(fixture, red['fixture'])
        self.reject(dict(red, fixture=fixture), red['controls']['good'], 'mutation')

    def test_green_rechecks_collection_status_privacy_and_timing(self):
        green = self.proofs[1]
        good = green['controls']['good']
        working = good['timer.py']
        self.reject(green, {'timer.py': working})
        fake = '''print('{"setup":"ok","status":"preserved","timing":"private"}')
raise SystemExit(7)'''
        for target, reason in [('', 'status-test'), ('raise ImportError()', 'status-test'), (fake, 'status-test'),
                               (working.replace('0o600', '0o644'), 'private'),
                               (working.replace('time.monotonic() - start', '0'), 'elapsed'),
                               (working.replace('time.monotonic() - start', 'sys.argv'), 'report'),
                               (working.replace('SystemExit(status)', 'SystemExit(7)'), 'command-status')]:
            with self.subTest(reason=reason):
                self.reject(green, {**good, 'timer.py': target}, reason)

    def test_novel_properties_require_exact_types_and_unambiguous_json(self):
        string, boolean, integer, null = self.proofs[6:]
        for proof in (string, boolean, integer, null):
            self.reject(proof, {})
            self.reject(proof, {'format.json': '{}'}, 'property')
        for text in ['', '{"format":"bad","format":"pdf"}', '{"format":"pdf","other":NaN}',
                     '{"format":"pdf"}' + ' ' * 65536]:
            self.reject(string, {'format.json': text})
        self.reject(boolean, {'format.json': '{"format":1}'}, 'property')
        self.reject(integer, {'format.json': '{"format":true}'}, 'property')
        self.reject(string, {**string['controls']['bad'], 'json.py': 'raise RuntimeError()'}, 'property')

    def test_settings_are_data_not_executable_modules(self):
        proof = self.proofs[2]
        for text in ['', '{"locale":"other","locale":"en-GB"}', '{"locale":"en-GB","extra":NaN}']:
            self.reject(proof, {'settings.json': text})
        spoof = '''print('{"setup":"ok","locale":"en-GB"}')
raise SystemExit(0)'''
        self.reject(proof, {**proof['controls']['bad'], 'json.py': spoof}, 'locale')


if __name__ == '__main__':
    unittest.main()
