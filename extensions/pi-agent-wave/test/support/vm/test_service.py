import base64
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from vm_dispatch import service_inputs


class Service(unittest.TestCase):
    def test_interactive_service_is_stateful_bounded_and_cleaned(self):
        from vm_dispatch import interactive_services
        server = '''import http.server, sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        assert self.path == '/exchange'
        self.server.count += 1
        self.send_response(200)
        self.end_headers()
        self.wfile.write(str(self.server.count).encode()+self.rfile.read(int(self.headers['Content-Length'])))
s = http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), Handler)
s.count = 0
s.serve_forever()'''
        service = dict(name='demo', executable=sys.executable, args=['-I', '-c', server, '{port}'],
                       env={'WAVE_RPC_URL': 'http://127.0.0.1:{port}/exchange'}, readyTimeoutSeconds=5)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with interactive_services(root, [service]) as exchange:
                self.assertEqual(exchange('demo', 'first'), '1first')
                self.assertEqual(exchange('demo', 'second'), '2second')
                for name, data in [('unknown', 'x'), ('demo', 'x' * 4097)]:
                    with self.assertRaises(ValueError):
                        exchange(name, data)
            self.assertFalse((root / 'running.json').exists())

    def test_fixed_snapshot_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            producer = "import http.server, pathlib, sys; pathlib.Path('snapshot').write_bytes(b'fixture'); http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), http.server.SimpleHTTPRequestHandler).serve_forever()"
            service = dict(name='demo', executable=sys.executable, args=['-I', '-c', producer, '{port}'],
                           env={'WAVE_SNAPSHOT_URL': 'http://127.0.0.1:{port}/snapshot'}, readyTimeoutSeconds=5)
            for invalid in [dict(service, name='../escape'), dict(service, env={'WAVE_SNAPSHOT_URL': 'http://example.org'})]:
                with self.assertRaises(ValueError):
                    service_inputs(root, [invalid], {})
            with self.assertRaises(ValueError):
                service_inputs(root, [service], {'service-demo': ''})
            result = service_inputs(root, [service], {})
            self.assertEqual(result, {'service-demo': base64.b64encode(b'fixture').decode()})
            self.assertFalse((root / 'running.json').exists())
