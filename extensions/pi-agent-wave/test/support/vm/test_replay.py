import multiprocessing
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'lib'))
from vm.replay import recover


def interrupted(db, phase):
    def launch():
        if phase == 'launch':
            raise InterruptedError()
        return {'file': 'edit'}

    def verify(tree):
        if phase == 'snapshot':
            raise InterruptedError()
        return tree

    try:
        recover(db, 'fixture', launch, verify)
    except InterruptedError:
        return
    raise AssertionError('interruption not exercised')


def resume(db):
    def forbidden():
        raise AssertionError('duplicate worker')

    def verify(tree):
        with db.with_suffix('.count').open('x') as out:
            out.write('one verification')
        return tree

    if recover(db, 'fixture', forbidden, verify) != {'file': 'edit'}:
        raise AssertionError('lost edit')


class Recovery(unittest.TestCase):
    def test_interruption_and_race(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'attempt.db'
            ctx = multiprocessing.get_context('spawn')
            child = ctx.Process(target=interrupted, args=(db, 'snapshot'))
            child.start()
            child.join(10)
            self.assertEqual(child.exitcode, 0)
            collectors = [ctx.Process(target=resume, args=(db,)) for _ in range(2)]
            for process in collectors:
                process.start()
            for process in collectors:
                process.join(10)
                self.assertEqual(process.exitcode, 0)
            resume(db)
            with self.assertRaisesRegex(ValueError, 'binding'):
                recover(db, 'other', self.fail, self.fail)

    def test_refuse_pre_authentication_journal(self):
        import json
        import sqlite3
        from contextlib import closing

        from vm.replay import digest
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'attempt.db'
            interrupted(db, 'snapshot')
            binding = digest('offline-v1', json.dumps('fixture'))
            with closing(sqlite3.connect(db)) as conn, conn:
                tree, = conn.execute('SELECT tree FROM fixture').fetchone()
                conn.execute('UPDATE fixture SET binding=?,checksum=?', (binding, digest(binding, tree)))
            with self.assertRaisesRegex(ValueError, 'binding'):
                recover(db, 'fixture', self.fail, self.fail)

    def test_uncertain_launch(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'attempt.db'
            interrupted(db, 'launch')
            with self.assertRaisesRegex(ValueError, 'ambiguous'):
                recover(db, 'fixture', self.fail, self.fail)

    def test_resolution_survives_late_cancellation_and_tampering_is_refused(self):
        import sqlite3
        from contextlib import closing
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'attempt.db'
            self.assertEqual(recover(db, 'fixture', dict, lambda _: 'ok'), 'ok')
            with self.assertRaisesRegex(ValueError, 'cancel'):
                recover(db, 'fixture', self.fail, self.fail, cancelled=lambda: True)
            self.assertEqual(recover(db, 'fixture', self.fail, self.fail), 'ok')
            with closing(sqlite3.connect(db)) as conn, conn:
                conn.execute("UPDATE fixture SET result='null'")
            with self.assertRaisesRegex(ValueError, 'digest'):
                recover(db, 'fixture', self.fail, self.fail)

    def test_retry_resumes_without_launch(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []
            def transient(tree):
                calls.append(tree)
                if len(calls) == 1:
                    raise TimeoutError()
                return 'saved'
            self.assertEqual(recover(Path(tmp) / 'attempt.db', 'fixture', dict, transient), 'saved')
            self.assertEqual(calls, [{}, {}])

    def test_budget_and_cancel(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / 'attempt.db'
            calls = []
            def unavailable(tree):
                calls.append(tree)
                raise TimeoutError()
            with self.assertRaisesRegex(ValueError, 'exhausted'):
                recover(db, 'fixture', dict, unavailable)
            self.assertEqual(len(calls), 2)
            with self.assertRaisesRegex(ValueError, 'exhausted'):
                recover(db, 'fixture', self.fail, self.fail)
            with self.assertRaisesRegex(ValueError, 'cancel'):
                recover(Path(tmp) / 'cancel.db', 'fixture', self.fail, self.fail, cancelled=lambda: True)


if __name__ == '__main__':
    unittest.main()
