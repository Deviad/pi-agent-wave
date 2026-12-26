"""Exercise the packaged command through the installed Pi terminal, without a model turn."""
import json
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import tempfile
import termios
import time


PACKAGE = Path(__file__).resolve().parents[2]
ANSI = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\].*?\x07')


def drive(home):
    (home / 'agent').mkdir(mode=0o700)
    env = dict(PATH=os.environ['PATH'], HOME=home, TMPDIR=home, TERM='xterm-256color',
               LANG='en_US.UTF-8', PI_CODING_AGENT_DIR=home / 'agent',
               DELEGATE_GRAPH_DB=home / 'graph.db', PI_OFFLINE='1', npm_config_offline='true')
    command = [PACKAGE / 'node_modules/.bin/pi', '--offline', '--no-session', '--no-tools',
               '--no-mcp', '--no-context-files', '--no-extensions', '--no-skills',
               '--no-prompt-templates', '--no-themes', '-e', PACKAGE / 'index.ts']
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (48, 220))

    def until(marker):
        output = bytearray()
        text = ''
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                output.extend(os.read(master, 65536))
                continue
            text = ANSI.sub('', output.decode(errors='replace'))
            if marker in text:
                return text
            if proc.poll() is not None:
                break
        raise RuntimeError(f'missing {marker}: {re.sub("─+| +", " ", text)[-1200:]!r}')

    with subprocess.Popen(command, cwd=home, env=env, stdin=slave, stdout=slave, stderr=slave) as proc:
        try:
            until('No models available')
            os.write(master, b'/wave-web status\r')
            before = until('compatible run profile')
            os.write(master, b'/wave-web rehearse\r')
            response = until('Gateway fixture')
            line = next(line.strip() for line in response.splitlines() if 'Gateway fixture' in line)
            os.write(master, b'/wave-web status\r')
            after = until('compatible run profile')
            print(json.dumps([before, line, after]))
        finally:
            proc.kill()
            os.close(slave)
            os.close(master)


with tempfile.TemporaryDirectory(prefix='gateway-') as root:
    drive(Path(root).resolve())
