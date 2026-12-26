"""Drive only the synthetic extension in an installed interactive Pi, never a provider."""
import json
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import sys
import tempfile
import termios
import time


def drive(home, modes):
    env = dict(PATH=os.environ['PATH'], HOME=home, TMPDIR=home, TERM='xterm-256color',
               LANG='en_US.UTF-8', PI_CODING_AGENT_DIR=str(home / 'agent'),
               PI_OFFLINE='1', npm_config_offline='true', CASES=json.dumps(modes))
    command = ['pi', '--offline', '--no-session', '--no-tools', '--no-mcp', '--no-context-files',
               '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes',
               '-e', str(Path(__file__).with_name('fixture.ts'))]
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (48, 180))
    transcript = bytearray()

    def until(marker, after=''):
        start = len(transcript)
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                transcript.extend(os.read(master, 65536))
                text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\].*?\x07', '',
                              transcript[start:].decode(errors='replace'))
                if after in text and marker in text[text.index(after):]:
                    return text
            if proc.poll() is not None:
                break
        clean = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\].*?\x07|─+| +', ' ', transcript.decode(errors='replace'))
        raise RuntimeError(f'missing {marker}: {clean[-1600:]!r}')

    with subprocess.Popen(command, cwd=home, env=env, stdin=slave, stdout=slave, stderr=slave) as proc:
        try:
            until('Fixture ready')
            os.write(master, b'/approval-fixture\r')
            screens = []
            for mode in modes:
                screens.append(until('escape/ctrl+c', f'Fixture {mode}'))
                if mode not in ('deny', 'cancel'):
                    os.write(master, b'\x1b[B')
                    until('Submit once')
                os.write(master, b'\x1b' if mode == 'cancel' else b'\r')
                until('Continue')
                os.write(master, b'\r')
            until('Fixture complete')
            for line, screen in zip((home / 'results').read_text().splitlines(), screens, strict=True):
                print(json.dumps(dict(json.loads(line), screen=screen)))
        finally:
            proc.kill()
            os.close(slave)
            os.close(master)


with tempfile.TemporaryDirectory(prefix='approval-') as root:
    drive(Path(root).resolve(), sys.argv[1:])
