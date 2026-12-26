"""M5: synthetic subprocesses, no network or credentials."""
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from adaptive.budget_controller import BudgetController
from adaptive.provider_runner import ProviderRunner


class Provider(unittest.TestCase):
    def run_child(self, code, cancel=False, wall=300):
        policy = dict(thresholds=[70, 85, 95, 100], stepWallMs=wall, reserveMs=1000)
        controller = BudgetController(policy, time.monotonic_ns, lambda: None)
        controller.begin('timer', dict(deadline_ns=time.monotonic_ns() + 5_000_000_000))
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'pid'
            argv = [sys.executable, '-I', '-B', '-c',
                    'import sys,os,time,signal\n'
                    'with open(sys.argv[1]+".tmp","w") as f: f.write(str(os.getpid()))\n'
                    'os.replace(sys.argv[1]+".tmp",sys.argv[1])\n' + code, str(path)]
            events = []
            result = ProviderRunner().run(argv, 'fixture', {}, (), controller,
                                          lambda: cancel and path.exists(), events.extend)
            with self.assertRaises(ProcessLookupError):
                os.kill(int(path.read_text()), 0)
            return result, events

    def test_silence_late_reply_and_stream(self):
        for code in ('time.sleep(5)', 'time.sleep(.6); print("late")',
                     'signal.signal(signal.SIGTERM,signal.SIG_IGN)\nwhile True: print("partial",flush=True);time.sleep(.001)'):
            with self.subTest(code=code):
                result, events = self.run_child(code)
                self.assertEqual(result, 'step_time')
                self.assertEqual(events, ['warning', 'checkpoint_requested', 'handoff_requested', 'budget_exhausted'])

    def test_cancel_during_output(self):
        result, _ = self.run_child('while True: print("partial",flush=True);time.sleep(.001)', cancel=True)
        self.assertEqual(result, 'cancelled')

    def test_nonzero_and_reply_are_not_timeout(self):
        failed, _ = self.run_child('print("VM provider HTTP 401", file=sys.stderr);sys.exit(1)')
        self.assertEqual(failed.returncode, 1)
        self.assertEqual(failed.stderr.strip(), 'VM provider HTTP 401')
        reply, _ = self.run_child('print(sys.stdin.read())')
        self.assertEqual(reply.stdout, 'fixture\n')


if __name__ == '__main__':
    unittest.main()
