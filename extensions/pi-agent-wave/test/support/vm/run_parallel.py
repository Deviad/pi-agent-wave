"""Parallel unit manifest for scripts/test-vm.sh (mirrors serial coverage 1:1).

Usage: python3 -I -B test/support/vm/run_parallel.py [--dry-run]
"""
import json
import os
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

VM_TEST_DIR = Path(__file__).resolve().parent
PKG = VM_TEST_DIR.parents[2]
sys.path.insert(0, str(VM_TEST_DIR))

import parallel_runner  # noqa: E402

_WHOLE_FILES = (
    'test_prepared',
    'test_tools_probe',
    'test_language_profiles',
    'test_replay',
    'test_transfer',
    'test_workspace_boot',
    'test_bootcache',
    'test_submission_verification',
    'test_read_budget',
    'test_diagnostics',
    'test_diagnostics_replay',
    'test_diag_live_emit',
    'test_diag_audit_fixes',
    'test_diag_us004_gaps',
    'test_diag_report_trace', 'test_diag_final_boxes', 'test_diag_gap_closures',
)

# Coverage specs are JSON-serializable so a single child process can compute all
# expected test IDs without running any test:
#   ["names", script_name, [selector, ...]]  ([] selectors = whole module)
#   ["discover", pattern]                    (unittest discover in VM_TEST_DIR)


def _discover_dispatch_selectors():
    script = VM_TEST_DIR / 'test_dispatch.py'
    code = (
        'import importlib.util, json, sys\n'
        'from pathlib import Path\n'
        'from unittest import TestLoader, TestSuite\n'
        'p = Path(sys.argv[1])\n'
        'sys.path.insert(0, str(p.parent))\n'
        'spec = importlib.util.spec_from_file_location("test_dispatch", p)\n'
        'mod = importlib.util.module_from_spec(spec)\n'
        'sys.modules["test_dispatch"] = mod\n'
        'spec.loader.exec_module(mod)\n'
        'def leaves(s):\n'
        '    out = []\n'
        '    for t in s:\n'
        '        if isinstance(t, TestSuite):\n'
        '            out.extend(leaves(t))\n'
        '        else:\n'
        '            out.append(t.id())\n'
        '    return out\n'
        'print(json.dumps(sorted(leaves(TestLoader().loadTestsFromModule(mod)))))\n'
    )
    proc = subprocess.run([sys.executable, '-I', '-B', '-c', code, str(script)],
                          cwd=PKG, capture_output=True, text=True, check=True, timeout=120)
    ids = json.loads(proc.stdout)
    dispatch_methods = sorted(part.split('.', 2)[2] for part in ids if part.split('.', 2)[1] == 'Dispatch')
    other_classes = sorted({part.split('.', 2)[1] for part in ids if part.split('.', 2)[1] != 'Dispatch'})
    return dispatch_methods, other_classes


def _units_with_specs():
    py = sys.executable
    units = []

    def add(unit_id, script_or_args, cov):
        if isinstance(script_or_args, list):
            argv = [py, '-I', '-B'] + script_or_args
        else:
            argv = [py, '-I', '-B', f'test/support/vm/{script_or_args}']
        units.append((unit_id, argv, cov))

    # Heavy single-class cold-compile groups first so parallel workers start them immediately.
    add('journey-replay-repair',
        ['test/support/vm/test_automatic_journey.py', 'Journey.test_replay_and_repair', '-v'],
        ['names', 'test_automatic_journey.py', ['Journey.test_replay_and_repair']])
    add('automatic-boot',
        ['test/support/vm/test_automatic_controls.py', 'AutomaticBoot', '-v'],
        ['names', 'test_automatic_controls.py', ['AutomaticBoot']])
    dispatch_methods, other_classes = _discover_dispatch_selectors()
    add('test_bootcache.py', 'test_bootcache.py', ['names', 'test_bootcache.py', []])
    # Dispatch methods sharded one per subprocess so os.chdir in run_attempt cannot collide.
    dispatch_units = []
    for method in dispatch_methods:
        dispatch_units.append((
            f'dispatch-{method}',
            [py, '-I', '-B', 'test/support/vm/test_dispatch.py', f'Dispatch.{method}', '-v'],
            ['names', 'test_dispatch.py', [f'Dispatch.{method}']],
        ))
    units.extend(dispatch_units)
    for suite in _WHOLE_FILES:
        if suite == 'test_bootcache':
            continue  # already placed early as a long cold-compile unit
        add(f'{suite}.py', f'{suite}.py', ['names', f'{suite}.py', []])
    add('dispatch-non-dispatch',
        ['test/support/vm/test_dispatch.py'] + other_classes + ['-v'],
        ['names', 'test_dispatch.py', list(other_classes)])
    add('service',
        ['-m', 'unittest', 'discover', '-s', 'test/support/vm', '-p', 'test_service.py', '-v'],
        ['discover', 'test_service.py'])
    return units


def build_units():
    return [(unit_id, argv) for unit_id, argv, _ in _units_with_specs()]


# Serial commands exactly as test-vm.sh ran them before parallelism (used by the
# coverage test to cross-check build_units independently).
def _serial_units_with_specs():
    py = sys.executable
    serial = [
        ('serial-automatic-boot',
         [py, '-I', '-B', 'test/support/vm/test_automatic_controls.py', 'AutomaticBoot', '-v'],
         ['names', 'test_automatic_controls.py', ['AutomaticBoot']]),
        ('serial-journey',
         [py, '-I', '-B', 'test/support/vm/test_automatic_journey.py', 'Journey.test_replay_and_repair', '-v'],
         ['names', 'test_automatic_journey.py', ['Journey.test_replay_and_repair']]),
        ('serial-service',
         [py, '-I', '-B', '-m', 'unittest', 'discover', '-s', 'test/support/vm', '-p', 'test_service.py', '-v'],
         ['discover', 'test_service.py']),
    ]
    for suite in ('test_prepared', 'test_tools_probe', 'test_language_profiles', 'test_replay',
                  'test_transfer', 'test_workspace_boot', 'test_dispatch', 'test_bootcache', 'test_submission_verification', 'test_read_budget', 'test_diagnostics', 'test_diagnostics_replay', 'test_diag_live_emit', 'test_diag_audit_fixes', 'test_diag_us004_gaps', 'test_diag_report_trace', 'test_diag_final_boxes', 'test_diag_gap_closures'):
        serial.append((f'serial-{suite}', [py, '-I', '-B', f'test/support/vm/{suite}.py', '-v'],
                       ['names', f'{suite}.py', []]))
    return serial


_COUNT_SNIPPET = r'''
import importlib.util, json, sys
from pathlib import Path
from unittest import TestLoader, TestSuite

vm_dir = Path(sys.argv[1])
sys.path.insert(0, str(vm_dir))
specs = json.loads(sys.stdin.read())
cache = {}

def module_for(script_name):
    if script_name not in cache:
        path = vm_dir / script_name
        name = script_name[:-3]
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
        cache[script_name] = mod
    return cache[script_name]

def leaves(s):
    out = []
    for t in s:
        if isinstance(t, TestSuite):
            out.extend(leaves(t))
        else:
            out.append(t.id())
    return out

loader = TestLoader()
results = []
for cov in specs:
    if cov[0] == 'names':
        _, script_name, names = cov
        mod = module_for(script_name)
        if names:
            suite = TestSuite(loader.loadTestsFromName(n, mod) for n in names)
        else:
            suite = loader.loadTestsFromModule(mod)
        results.append(sorted(leaves(suite)))
    elif cov[0] == 'discover':
        suite = loader.discover(str(vm_dir), pattern=cov[1], top_level_dir=str(vm_dir))
        results.append(sorted(leaves(suite)))
    else:
        raise ValueError(f'unknown coverage spec: {cov}')
print(json.dumps(results))
'''


def _expected_ids_for(units_with_specs, pkg):
    specs = [cov for _, _, cov in units_with_specs]
    proc = subprocess.run([sys.executable, '-I', '-B', '-c', _COUNT_SNIPPET, str(Path(pkg) / 'test' / 'support' / 'vm')],
                          input=json.dumps(specs), cwd=pkg, capture_output=True, text=True,
                          check=True, timeout=180)
    return json.loads(proc.stdout)


def manifest_expected_test_ids(units, pkg):
    # Match unit ids back to their coverage specs so callers passing build_units()
    # exercise the exact manifest under test.
    specs_by_id = {uid: cov for uid, _, cov in _units_with_specs()}
    wrapped = [(uid, argv, specs_by_id[uid]) for uid, argv in units]
    per_unit = _expected_ids_for(wrapped, pkg)
    return [test_id for group in per_unit for test_id in group]


def serial_expected_test_ids(pkg):
    per_unit = _expected_ids_for(_serial_units_with_specs(), pkg)
    return [test_id for group in per_unit for test_id in group]


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if any(a not in ('--dry-run',) for a in args):
        print('Usage: run_parallel.py [--dry-run]', file=sys.stderr)
        return 2
    try:
        jobs = parallel_runner.parse_jobs(os.environ.get('WAVE_TEST_VM_JOBS'))
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    units = build_units()
    if '--dry-run' in args:
        print(f'{len(units)} units (jobs={jobs}):')
        for unit_id, cmd in units:
            print(f'{unit_id}: {shlex.join(cmd)}')
        return 0
    logs_root = Path(tempfile.mkdtemp(prefix='wave-test-vm-logs-'))
    results = parallel_runner.run_units(units, jobs=jobs, cwd=PKG, env=dict(os.environ),
                                        timeout=1800.0, log_dir=logs_root)
    failed = [r for r in results if not r['ok']]
    print(f'Python VM suites result: {len(results) - len(failed)}/{len(results)} units passed; logs in {logs_root}',
          flush=True)
    return 1 if failed else 0


if __name__ == '__main__':
    raise SystemExit(main())
