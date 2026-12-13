"""Runs only as an unprivileged child of the synthetic guest supervisor."""
import json
import os
from pathlib import Path
import subprocess

if os.getuid() != 65534 or Path.cwd() != Path('/workspace'):
    raise SystemExit(1)

home = Path('/scratch')
(home / '.acpx').mkdir()
(home / '.acpx/config.json').write_text(json.dumps({'agents': {'pi': {'argv': ['/usr/bin/node', '/responder.mjs']}}}))
(home / 'prompt').write_text('edit fixture')
config = dict(schemaVersion=1, resultContract='runtime-v1', attemptKey='synthetic-attempt',
              acpxExecutable='/acpx', agent='pi', selectedModel='offline/fixture', sessionName='offline',
              workspaceRelative='.', node='implement', acpxHome=str(home), promptFile='/scratch/prompt',
              resultPath='/scratch/result', stdoutPath='/scratch/out', stderrPath='/scratch/err',
              timeoutSeconds=10, hostReadOnly=False, discardAllChanges=False, noTerminal=False)
(home / 'config').write_text(json.dumps(config))
result = subprocess.run(['/usr/bin/node', '/wave/scripts/acpx-worker.ts'], env={
    'PATH': '/usr/bin:/bin', 'HOME': str(home), 'TMPDIR': str(home), 'PI_ACPX_CONFIG': '/scratch/config',
}, capture_output=True, timeout=16)
if result.returncode:
    detail = (home / 'result').read_bytes() if (home / 'result').exists() else result.stderr
    (home / 'diagnostic').write_bytes((detail + result.stdout)[:800])
    raise SystemExit(2)
record = json.loads((home / 'result').read_bytes())
if record['attemptKey'] != config['attemptKey'] or record['output']['outcome']['kind'] != 'exited':
    raise SystemExit(3)
