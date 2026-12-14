"""Local-only smoke for the general utilities profile."""
import os
from pathlib import Path
import subprocess

os.chdir('/scratch')
Path('fixture.json').write_text('{"probe":42}\n')
for command, expected in [
    (['git', 'hash-object', 'fixture.json'], None),
    (['bash', '-c', 'echo $((6*7))'], b'42'),
    (['curl', '-fsS', 'file:///scratch/fixture.json'], b'{"probe":42}'),
    (['jq', '.probe', 'fixture.json'], b'42'),
    (['rg', '-o', '42', 'fixture.json'], b'42'),
]:
    output = subprocess.check_output(command).strip()
    if not output or (expected is not None and output != expected):
        raise ValueError('unexpected local tool result: ' + command[0])
