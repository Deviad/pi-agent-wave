import concurrent.futures
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.inspection import Inspection


class InspectionTest(unittest.TestCase):
    def setUp(self):
        self.executions = []
        self.session = Inspection({'doc': '🌊' * 32768}, self.executions.append, time.monotonic()+30)

    def read(self, i):
        return self.session.invoke('readFiles', dict(version=2, id=str(i), reads=[dict(read='doc', offset=0)]))

    def test_serial_last_bytes(self):
        for i in range(15):
            self.assertEqual(self.read(i)['data'][0]['text'], '🌊' * 2048)
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            replies = list(pool.map(self.read, [15, 16, 17, 18]))
        self.assertEqual(sum(r['kind']=='ok' for r in replies), 1)
        self.assertEqual(self.session.repository, 0)
        self.assertEqual(self.read(20)['code'], 'budget_exhausted')

    def test_replay_and_conflict(self):
        first = self.read(1)
        self.read(2)
        self.assertEqual(self.read(1), first)
        other = self.session.invoke('runCheck', dict(version=2, id='1', check='pass'))
        self.assertEqual(other['code'], 'request_conflict')
        self.assertEqual(self.executions, [])

    def test_check_reserved_and_replayed(self):
        def check(i):
            return self.session.invoke('runCheck', dict(version=2, id=str(i), check='pass'))
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            replies = list(pool.map(check, [0,0,1,2,3,4,5]))
        self.assertEqual(len(self.executions), 5)
        self.assertEqual(replies[0], replies[1])
        self.assertEqual(check(7)['code'], 'budget_exhausted')


if __name__ == '__main__':
    unittest.main()
