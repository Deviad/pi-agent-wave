"""Focused unit and coverage tests for parallel VM test runner (no VM boot needed)."""
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

VM_TEST_DIR = Path(__file__).resolve().parent
if str(VM_TEST_DIR) not in sys.path:
    sys.path.insert(0, str(VM_TEST_DIR))

import parallel_runner  # noqa: E402
import run_parallel  # noqa: E402

PKG = Path(__file__).resolve().parents[3]


class ParallelRunnerUnit(unittest.TestCase):
    def test_jobs_validation(self):
        self.assertEqual(parallel_runner.parse_jobs(None), 4)
        self.assertEqual(parallel_runner.parse_jobs(' 6 '), 6)
        self.assertEqual(parallel_runner.parse_jobs('1'), 1)
        for bad in ('', '0', '-2', '1.5', 'abc'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                parallel_runner.parse_jobs(bad)

    def test_runs_concurrently_in_isolated_processes_and_serial_when_one_job(self):
        with tempfile.TemporaryDirectory(prefix='parallel-runner-unit-') as tmp:
            base = Path(tmp)
            child_dir = base / 'child'
            child_dir.mkdir()
            script = base / 'unit.py'
            # Each unit writes its start monotonic time, chdir's to child_dir, and sleeps.
            script.write_text(
                'import os, sys, time\n'
                f'open(sys.argv[1], "w").write(str(time.monotonic()))\n'
                f'os.chdir({str(child_dir)!r})\n'
                'time.sleep(float(sys.argv[3]))\n'
                'open(sys.argv[2], "w").write("done")\n'
            )
            units = []
            for i in range(4):
                start_f = base / f'start-{i}'
                done_f = base / f'done-{i}'
                units.append((f'u{i}', [sys.executable, '-I', '-B', str(script), str(start_f), str(done_f), '0.6']))
            t0 = time.monotonic()
            results = parallel_runner.run_units(units, jobs=4, cwd=base, env=dict(os.environ), timeout=30)
            concurrent_elapsed = time.monotonic() - t0
            self.assertTrue(all(r['ok'] for r in results), [r for r in results if not r['ok']])
            self.assertEqual(len(results), 4)
            self.assertTrue(all((base / f'done-{i}').exists() for i in range(4)))
            self.assertLess(concurrent_elapsed, 2.2, f'4x0.6s units should overlap (took {concurrent_elapsed:.2f}s)')
            # Runner process cwd unaffected by child os.chdir
            self.assertNotEqual(Path.cwd(), child_dir)

            order_log = base / 'order.log'
            order_script = base / 'order.py'
            order_script.write_text('import sys, time\nopen(sys.argv[1], "a").write(sys.argv[2] + "\\n")\ntime.sleep(0.05)\n')
            serial_units = [(f's{i}', [sys.executable, '-I', '-B', str(order_script), str(order_log), str(i)]) for i in range(3)]
            t1 = time.monotonic()
            serial = parallel_runner.run_units(serial_units, jobs=1, cwd=base, env=dict(os.environ), timeout=30)
            serial_elapsed = time.monotonic() - t1
            self.assertTrue(all(r['ok'] for r in serial))
            self.assertEqual(order_log.read_text().splitlines(), ['0', '1', '2'])
            self.assertGreaterEqual(serial_elapsed, 0.15)

    def test_failure_reported_other_units_finish(self):
        with tempfile.TemporaryDirectory(prefix='parallel-runner-fail-') as tmp:
            base = Path(tmp)
            ok_script = base / 'ok.py'
            ok_script.write_text('import sys; open(sys.argv[1], "w").write("ran")')
            bad_script = base / 'bad.py'
            bad_script.write_text('import sys; sys.stderr.write("BOOM-UNIQUE-MARKER\\n"); sys.exit(3)')
            a_done = base / 'a.txt'
            b_done = base / 'b.txt'
            units = [
                ('good-a', [sys.executable, '-I', '-B', str(ok_script), str(a_done)]),
                ('bad-middle', [sys.executable, '-I', '-B', str(bad_script)]),
                ('good-b', [sys.executable, '-I', '-B', str(ok_script), str(b_done)]),
            ]
            results = parallel_runner.run_units(units, jobs=2, cwd=base, env=dict(os.environ), timeout=30, log_dir=base / 'logs')
            by_id = {r['unit_id']: r for r in results}
            self.assertTrue(by_id['good-a']['ok'])
            self.assertFalse(by_id['bad-middle']['ok'])
            self.assertEqual(by_id['bad-middle']['returncode'], 3)
            self.assertIn('BOOM-UNIQUE-MARKER', by_id['bad-middle']['tail'])
            self.assertTrue(by_id['good-b']['ok'])
            self.assertTrue(a_done.exists() and b_done.exists())

    def test_timeout_kills_entire_process_group(self):
        with tempfile.TemporaryDirectory(prefix='parallel-runner-timeout-') as tmp:
            base = Path(tmp)
            pid_file = base / 'grandchild.pid'
            script = base / 'hang.py'
            script.write_text(
                'import subprocess, sys, time\n'
                'p = subprocess.Popen(["sleep", "60"])\n'
                'open(sys.argv[1], "w").write(str(p.pid))\n'
                'time.sleep(60)\n'
            )
            units = [('hanger', [sys.executable, '-I', '-B', str(script), str(pid_file)])]
            t0 = time.monotonic()
            results = parallel_runner.run_units(units, jobs=1, cwd=base, env=dict(os.environ), timeout=2.0)
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 10.0, f'timeout did not fire promptly: {elapsed}')
            self.assertFalse(results[0]['ok'])
            self.assertTrue(results[0]['timed_out'])
            deadline = time.monotonic() + 5
            child_pid = None
            while time.monotonic() < deadline:
                if pid_file.exists():
                    child_pid = int(pid_file.read_text().strip())
                    break
                time.sleep(0.05)
            self.assertIsNotNone(child_pid)
            time.sleep(0.2)
            with self.assertRaises(ProcessLookupError, msg=f'grandchild {child_pid} survived process group kill'):
                os.kill(child_pid, 0)


class ParallelManifestCoverage(unittest.TestCase):
    def test_manifest_covers_exact_serial_selection_without_duplicates(self):
        serial_ids = run_parallel.serial_expected_test_ids(PKG)
        units = run_parallel.build_units()
        ids = [u[0] for u in units]
        self.assertEqual(len(ids), len(set(ids)), 'duplicate unit ids')
        manifest_ids = run_parallel.manifest_expected_test_ids(units, PKG)
        self.assertEqual(len(manifest_ids), len(serial_ids), 'manifest duplicates or drops tests')
        self.assertEqual(set(manifest_ids), set(serial_ids))
        self.assertIn('test_dispatch.Dispatch.test_review', set(serial_ids))

    def test_invalid_wave_test_vm_jobs_exits_two(self):
        import subprocess
        script = VM_TEST_DIR / 'run_parallel.py'
        for bad in ('0', 'not-a-number'):
            proc = subprocess.run([sys.executable, '-I', '-B', str(script), '--dry-run'],
                                  env={**os.environ, 'WAVE_TEST_VM_JOBS': bad},
                                  capture_output=True, text=True, timeout=60)
            self.assertEqual(proc.returncode, 2, (bad, proc.returncode, proc.stderr[-500:]))

    def test_dry_run_lists_units_without_running_vms(self):
        import subprocess
        script = VM_TEST_DIR / 'run_parallel.py'
        proc = subprocess.run([sys.executable, '-I', '-B', str(script), '--dry-run'],
                              env={**os.environ, 'WAVE_TEST_VM_JOBS': '1'},
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr[-500:])
        self.assertIn('Dispatch.test_review', proc.stdout)
        self.assertIn('AutomaticBoot', proc.stdout)


if __name__ == '__main__':
    unittest.main()
