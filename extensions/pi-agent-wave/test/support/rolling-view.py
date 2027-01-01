"""Synthetic, disposable PTY only. stdout contains sanitized, asserted frames."""
import hashlib
import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import termios
import time
from pathlib import Path
from unittest.mock import patch

scripts = Path(__file__).resolve().parents[2] / 'scripts'
sys.path.insert(0, str(scripts))
import vm_draft
from vm_progress import _write

node, database, key, directory = sys.argv[1:]
folder = Path(directory)
attempt = hashlib.sha256(key.encode()).hexdigest()
master, slave = pty.openpty()
termios.tcsetwinsize(slave, (22, 160))
viewer = subprocess.Popen(
    [node, '--experimental-strip-types', '--import=data:text/javascript,Date.now=()=>20000', scripts / 'worker-view.ts'],
    stdin=slave, stdout=slave, stderr=subprocess.DEVNULL, start_new_session=True,
    env={'WAVE_VIEW_DB': database, 'WAVE_VIEW_KEY': key, 'WAVE_VIEW_POLL_MS': '60'})
os.close(slave)


def capture(label, *markers, width=None):
    deadline = time.monotonic() + 5
    buf = b''
    while time.monotonic() < deadline:
        if not select.select([master], [], [], 0.2)[0]:
            continue
        raw_buf = os.read(master, 65536)
        buf = (buf + raw_buf).split(b'\x1b[H')[-1]
        if not buf.endswith(b'\x1b[J'):
            continue
        clean = buf.replace(b'\x1b[K', b'').replace(b'\x1b[J', b'')
        if b'\x1b' in clean:
            continue
        text = clean.decode().replace('\r', '')
        assert not re.search(r'[\x00-\x09\x0b-\x1f\x7f-\x9f]|stuck|retry|cancellation', text, re.I)
        if width and any(len(line) > width for line in text.splitlines()):
            continue
        if all(marker in text for marker in markers):
            sanitized = re.sub(r'attempt=.*?\nInvestigate', 'attempt=[synthetic]\nInvestigate', text, flags=re.S)
            print(f'--- {label} ---\n{sanitized}', flush=True)
            return text
    raise AssertionError(f'timeout: {label} {markers}')


def lines(prefix, count):
    body = ''.join(f'{prefix}-{i:04d} synthetic line\n' for i in range(count))
    for start in range(0, len(body), 64):
        yield json.dumps([1, 'text', body[start:start + 64]])


def progress(call):
    _write(folder / 'vm-progress.json', dict(attempt=attempt, sequence=call, calls=call, at=1000,
           phase='provider', snapshot='inline', reads=0, repeats=0, correction=False, reason=None))


def event(at):
    _write(folder / 'vm-activity.json', dict(attempt=attempt, call=1, lastEventAt=at))


class Batches:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass

    def __iter__(self):
        progress(1)
        event(3000)
        yield json.dumps([1, 'native', ''])
        yield json.dumps([1, 'text', 'FIRST\n'])
        clocks = ['milestone 19s ago', 'live text 15s ago', 'FIRST']
        capture('before provider event', 'stream event 17s ago', *clocks)
        event(18000)
        capture('provider only', 'stream event 2s ago', *clocks)
        yield from lines('BASE', 32)
        capture('live before overflow', 'BASE-0031', 'LIVE ·')
        yield from lines('ROLL', 500)
        capture('live after overflow', 'older output omitted', 'ROLL-0499', 'LIVE ·')
        os.write(master, b'\x1b[A')
        paused = capture('paused before turnover', 'PAUSED · G latest', 'ROLL-0498')
        assert 'ROLL-0499' not in paused and 'advancing' not in paused
        event(19000)
        with patch('vm_draft.time.time', return_value=19):
            yield from lines('NEW', 500)
        changed = capture('paused after turnover', 'live buffer advancing', 'live text 1s ago', 'stream event 1s ago')
        assert changed.split('│')[1:] == paused.split('│')[1:]
        retained = (folder / 'vm-draft.json').read_text()
        assert 'ROLL-' not in retained and 'NEW-0499' in retained
        os.write(master, b'g')
        oldest = capture('oldest frozen', 'PAUSED', '· text', 'ROLL-')
        termios.tcsetwinsize(master, (24, 38))
        viewer.send_signal(signal.SIGWINCH)  # isolated session has no controlling terminal
        narrow = capture('narrow frozen', 'PAUSED', oldest.split('│')[1].strip(), width=38)
        assert 'NEW-' not in narrow and len(narrow.splitlines()) < 24
        os.write(master, b'G')
        latest = capture('idle G', 'LIVE ·', 'NEW-0499')
        assert 'ROLL-' not in latest and all(len(line) <= 38 for line in latest.splitlines())
        os.write(master, b'k')
        capture('paused again', 'PAUSED', 'NEW-0498')
        yield from lines('END', 500)
        capture('second turnover', 'advancing', 'NEW-0498')
        os.write(master, b'\x1b[F')
        capture('idle End', 'LIVE ·', 'END-0499')
        os.write(master, b'j')
        capture('paused at tail', 'PAUSED', 'END-0499')
        progress(2)
        yield json.dumps([2, 'cli', ''])
        cleared = capture('next call empty', 'no live text yet', 'LIVE ·', 'No activity yet')
        assert 'END-' not in cleared and 'omitted' not in cleared
        yield json.dumps([1, 'text', 'STALE\n'])
        yield json.dumps([2, 'text', 'NEXT-CALL\n'])
        reset = capture('next call', 'NEXT-CALL', 'LIVE ·')
        assert 'STALE' not in reset
        os.write(master, b'g')
        capture('pause before failure', 'PAUSED', 'NEXT-CALL')
        subprocess.run([node, '--experimental-strip-types', '--input-type=module', '-e', '''
            import { GraphStore } from './store.ts';
            const store = new GraphStore({ dbPath: process.argv[1] });
            store.settleRuntimeAttempt({ attemptKey: process.argv[2], outcome: { kind: 'failed', error: 'synthetic', exitCode: 1 } });
            store.close();
        ''', database, key], cwd=scripts.parent, timeout=5, check=True)
        failed = capture('terminal failure', 'Failed', 'incomplete', 'Closing in')
        assert 'PAUSED' not in failed
        yield json.dumps([2, 'text', 'LATE\n'])
        assert 'LATE' not in capture('ignore late write', 'Closing in')
        os.write(master, b'q')
        assert viewer.wait(timeout=3) == 0


try:
    with patch('vm_draft.time.time', return_value=5):
        vm_draft._listen(Batches(), folder / 'vm-draft.json', attempt)
    assert viewer.returncode == 0
finally:
    if viewer.poll() is None:
        viewer.kill()
        viewer.wait(timeout=3)
    os.close(master)
