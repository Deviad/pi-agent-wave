import json
import stat
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from capabilities.budget_ledger import BudgetLedger
from capabilities.service_client import ServiceClient


class ServiceBudgetTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = Path(root.name) / 'usage.db'
        self.ledger = self.open(create=True)
        self.context = {'version': 2, 'run': 'r', 'operation': 'op', 'attempt': 'r:op:a', 'graph': 'research',
                        'node': 'search', 'epoch': 'a' * 32, 'expires': int(time.time()) + 600,
                        'service': 'fixture', 'methods': ['read_page']}
        self.calls = []
        self.active = self.context.copy()
        self.send = self.adapter

    def open(self, attempt='r:op:a', create=False):
        return BudgetLedger(self.path, 'r', attempt, {'bytes': 10, 'service': 2},
                            {'bytes': 8, 'service': 1}, create=create)

    def adapter(self, name, message):
        self.calls.append((name, json.loads(message)))
        return json.dumps({'version': 2, 'id': 'i', 'kind': 'ok', 'data': {'page': 'text'}, 'remaining': {}})

    def client(self):
        return ServiceClient(self.open(), self.context, {'read_page': {'ref'}},
                             lambda: (self.active, self.send))

    def session(self, *, create=False, replaces=None, limits=(2, 1), **changes):
        from capabilities.service_session import open_session
        assignment = dict(run_id='r', operation_id='op', acpx_attempt_key=self.context['attempt'],
                          graph='research', node='search', service_v2=True) | changes
        return open_session(self.path.parent, assignment, self.context, {'read_page': {'ref'}},
                            lambda: (self.active, self.send), run_limit=limits[0], attempt_limit=limits[1],
                            create=create, replaces=replaces)

    def test_replacement_retains_run_and_freezes_attempt_limit(self):
        first = self.session(create=True)
        self.assertEqual(first.exchange('read_page', {'ref': 'A'}, 'i')['kind'], 'ok')
        self.assertEqual(self.session().exchange('read_page', {'ref': 'A'}, 'j')['code'], 'budget_exhausted')
        original = self.context
        self.active = self.context = dict(original, attempt='r:op:b', epoch='b' * 32)
        for options in [dict(create=True), {}, dict(replaces='r:op:x'),
                        dict(replaces='r:op:a', limits=(3, 1)), dict(replaces='r:op:a', limits=(2, 2))]:
            with self.assertRaises((ValueError, FileExistsError)):
                self.session(**options)
        retry = self.session(replaces='r:op:a')
        self.assertEqual(retry.exchange('read_page', {'ref': 'A'}, 'i')['kind'], 'ok')
        self.active = self.context = original
        with self.assertRaises(ValueError):
            first.exchange('read_page', {'ref': 'A'}, 'i')
        with self.assertRaises(ValueError):
            self.session(replaces='r:op:b')
        self.active = self.context = dict(original, attempt='r:op:c', epoch='c' * 32)
        last = self.session(replaces='r:op:b')
        self.assertEqual(last.exchange('read_page', {'ref': 'A'}, 'i')['code'], 'budget_exhausted')
        self.assertEqual(len(self.calls), 2)

    def test_inflight_replacement_blocks_delivery_and_keeps_charge(self):
        def replace(name, message):
            previous = self.context
            self.active = self.context = dict(previous, attempt='r:op:b', epoch='b' * 32)
            self.session(replaces=previous['attempt'], limits=(1, 1))
            self.active = self.context = previous  # Even a stale callback cannot restore authority.
            return self.adapter(name, message)
        self.send = replace
        with self.assertRaisesRegex(ValueError, 'retired'):
            self.session(create=True, limits=(1, 1)).exchange('read_page', {'ref': 'A'}, 'i')
        self.active = self.context = dict(self.context, attempt='r:op:b', epoch='b' * 32)
        result = self.session(limits=(1, 1)).exchange('read_page', {'ref': 'A'}, 'i')
        self.assertEqual(result['code'], 'budget_exhausted')
        self.assertEqual(len(self.calls), 1)

    def retiring_client(self):
        checks = 0
        schemas = {'read_page': {'ref'}}

        def attached():
            nonlocal checks
            checks += 1
            # Construction, request entry, then authorization before send or cached delivery.
            if checks == 3:
                replacement = dict(self.context, attempt='r:op:b', epoch='b' * 32)
                ServiceClient(self.open('r:op:b'), replacement, schemas, lambda: (replacement, self.send),
                              replaces=self.context['attempt'])
            return self.active, self.send

        return ServiceClient(self.open(), self.context, schemas, attached)

    def test_retirement_in_attachment_blocks_cached_delivery(self):
        self.assertEqual(self.client().exchange('read_page', {'ref': 'A'}, 'i')['kind'], 'ok')
        client = self.retiring_client()
        with self.assertRaisesRegex(ValueError, 'retired service attempt'):
            client.exchange('read_page', {'ref': 'A'}, 'i')
        self.assertEqual(len(self.calls), 1)

    def test_retirement_in_attachment_blocks_send(self):
        client = self.retiring_client()
        with self.assertRaisesRegex(ValueError, 'retired service attempt'):
            client.exchange('read_page', {'ref': 'A'}, 'i')
        self.assertFalse(self.calls)

    def test_missing_run_storage_and_unbound_attempt_fail_closed(self):
        with self.assertRaisesRegex(ValueError, 'missing budget storage'):
            self.session()
        self.active = self.context = dict(self.context, attempt='opaque')
        with self.assertRaisesRegex(ValueError, 'identity mismatch'):
            self.session(create=True)
        self.assertFalse(self.calls)

    def test_trusted_assignment_and_epoch_required(self):
        for change in [dict(run_id='other'), dict(operation_id='other'), dict(acpx_attempt_key='r:op:b'),
                       dict(graph='build'), dict(node='review'), dict(service_v2=False), dict(service_v2=1),
                       dict(evidenceOnly=True), dict(offlineOnly=True)]:
            with self.assertRaises(ValueError):
                self.session(create=True, **change)
        self.session(create=True)
        self.active = self.context = dict(self.context, attempt='r:op:b')
        with self.assertRaises(ValueError):
            self.session(replaces='r:op:a')
        self.active = self.context = dict(self.context, attempt='r:op:a', epoch='b' * 32)
        with self.assertRaises(ValueError):
            self.session()
        self.assertFalse(self.calls)

    def test_ledger_coordinates_not_reassignable(self):
        for field in ('run', 'attempt'):
            with self.assertRaises(AttributeError):
                setattr(self.ledger, field, 'other')

    def test_run_attempt_and_unfinished_across_reopen(self):
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        token = self.ledger.reserve('x', 'bytes', 8)
        self.assertEqual(self.open().remaining()['bytes'], 0)
        for invalid in (-1, True, 9, 0.1):
            with self.assertRaises(ValueError):
                self.ledger.finish(token, invalid)
        self.open().finish(token, 3)
        self.open().finish(token, 3)
        with self.assertRaisesRegex(ValueError, 'request_conflict'):
            self.open().finish(token, 1)
        self.assertEqual(self.open().remaining()['bytes'], 5)
        retry = self.open('r:op:b')
        self.assertEqual(retry.remaining()['bytes'], 7)
        retry.reserve('x', 'bytes', 7)
        self.assertEqual(self.open().remaining()['bytes'], 0)
        with self.assertRaisesRegex(ValueError, 'budget_exhausted'):
            self.open('r:op:c').reserve('z', 'bytes', 1)

    def test_race_last_units(self):
        def take(n):
            try:
                self.open(f'r:op:{n}').reserve('id', 'bytes', 6)
                return True
            except ValueError as exc:
                self.assertIn('budget_exhausted', str(exc))
                return False
        with ThreadPoolExecutor(4) as pool:
            self.assertEqual(sum(pool.map(take, range(8))), 1)
        self.assertEqual(self.open().remaining()['bytes'], 4)

    def test_private_identity_and_limits(self):
        for run, limits in [('other', {'bytes': 10, 'service': 2}), ('r', {'bytes': 11, 'service': 2})]:
            with self.assertRaises(ValueError):
                BudgetLedger(self.path, run, 'r:op:a', limits, {'bytes': 8, 'service': 1})
        self.path.chmod(0o644)
        with self.assertRaises(ValueError):
            self.open()
        self.path.unlink()
        with self.assertRaises(ValueError):
            self.open()

    def test_replay_conflict_revocation_and_wire(self):
        first = self.client().exchange('read_page', {'ref': 'A'}, 'i')
        self.assertEqual(first['data']['page'], 'text')
        self.assertEqual(self.client().exchange('read_page', {'ref': 'A'}, 'i'), first)
        self.assertEqual(self.calls, [('fixture', {'version': 2, 'id': 'i', 'method': 'read_page',
                                                  'params': {'ref': 'A'}})])
        for ref, key, code in [('B', 'i', 'request_conflict'), ('A', 'j', 'budget_exhausted')]:
            self.assertEqual(self.client().exchange('read_page', {'ref': ref}, key)['code'], code)
        client = self.client()
        for field in self.context:
            self.active = {**self.context, field: None}
            with self.assertRaises(ValueError):
                client.exchange('read_page', {'ref': 'A'}, 'i')
        self.assertEqual(len(self.calls), 1)

    def test_reject_before_io(self):
        client = self.client()
        for method, params in [('send', {'ref': 'A'}), ('read_page', {'ref': 'https://example.org'}),
                               ('read_page', {'ref': 'A', 'method': 'send'}), ('read_page', {'ref': 'x' * 4096})]:
            with self.assertRaises(ValueError):
                client.exchange(method, params, 'i')
        client_context = self.context.copy()
        for field, value in [('attempt', 'r:op:b'), ('version', 1), ('expires', 0), ('methods', ['other']),
                             ('graph', 'review'), ('service', ''), ('epoch', 'bad'), ('extra', 1)]:
            self.context[field] = value
            self.active = self.context.copy()
            with self.assertRaises(ValueError):
                self.client().exchange('read_page', {'ref': 'A'}, 'i')
            self.context.pop(field)
            if field != 'extra':
                self.context[field] = client_context[field]
        self.assertFalse(self.calls)
        self.assertEqual(self.open().remaining()['service'], 1)

    def test_interruption_never_reissues(self):
        def interrupt(*args):
            self.calls.append(args)
            raise KeyboardInterrupt
        self.send = interrupt
        with self.assertRaises(KeyboardInterrupt):
            self.client().exchange('read_page', {'ref': 'A'}, 'i')
        self.assertEqual(self.open().remaining()['service'], 0)
        self.assertEqual(self.client().exchange('read_page', {'ref': 'A'}, 'i')['code'], 'outcome_unknown')
        self.assertEqual(len(self.calls), 1)

    def test_duplicate_in_flight_and_revoke_at_delivery(self):
        def revoke(name, message):
            duplicate = self.client().exchange('read_page', {'ref': 'A'}, 'i')
            self.assertEqual(duplicate['code'], 'outcome_unknown')
            self.active['epoch'] = 'b' * 32
            return self.adapter(name, message)
        self.send = revoke
        with self.assertRaisesRegex(ValueError, 'inactive'):
            self.client().exchange('read_page', {'ref': 'A'}, 'i')
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.open().remaining()['service'], 0)

    def test_service_ceiling_and_frozen_attempt(self):
        path = self.path.with_name('other.db')
        ledger = BudgetLedger(path, 'r', 'a', {'service': 100}, {'service': 90}, create=True)
        self.assertEqual(ledger.remaining(), {'service': 32})
        with self.assertRaises(ValueError):
            BudgetLedger(path, 'r', 'a', {'service': 100}, {'service': 91})
        with self.assertRaises(ValueError):
            ledger.reserve('x' * 65, 'service', 1)
        for maximum in (0, True, -1, 0.5):
            with self.assertRaises(ValueError):
                ledger.reserve('x', 'service', maximum)
        with self.assertRaises(ValueError):
            ledger.reserve('x', 'unknown', 1)

    def test_no_reserved_payload_fields_or_oversized_envelope(self):
        for params in ({'method': 'send'}, {'secret': 'x'}, {f'key{i}': 'x' * 128 for i in range(40)}):
            with self.assertRaises(ValueError):
                client = ServiceClient(self.open(), self.context, {'read_page': set(params)},
                                       lambda: (self.active, self.send))
                client.exchange('read_page', params, 'i')
        self.assertFalse(self.calls)

    def test_malformed_envelopes(self):
        from capabilities.service_client import _reply
        base = {'version': 2, 'id': 'i', 'kind': 'ok', 'data': {}, 'remaining': {}}
        for fields in [{'id': 'j'}, {'version': 1}, {'extra': 1}, {'remaining': {'checks': True}},
                       {'data': {'text': 'é' * 4096}}, {'data': {'number': float('nan')}},
                       {'version': 2.0}, {'kind': 'unknown'}]:
            with self.assertRaises(ValueError):
                _reply(json.dumps(base | fields, ensure_ascii=False), 'i')
        for raw in ('{"version":2,"id":"i","kind":"failed","code":"x","retryable":1}',
                    '{"version":2,"id":"i","kind":"failed","code":1,"retryable":false}'):
            with self.assertRaises(ValueError):
                _reply(raw, 'i')

    def test_bad_reply_retains_charge(self):
        self.send = lambda *_: '{"id":"i","id":"i","version":2,"kind":"ok","data":{},"remaining":{}}'
        self.assertEqual(self.client().exchange('read_page', {'ref': 'A'}, 'i')['code'], 'outcome_unknown')
        self.assertEqual(self.open().remaining()['service'], 0)


if __name__ == '__main__':
    unittest.main()
