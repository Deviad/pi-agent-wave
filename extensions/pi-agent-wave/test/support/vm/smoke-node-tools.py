import os
import subprocess
from pathlib import Path

os.chdir('/scratch')
for cmd in [['nvm', 'use', '24.21.0'], ['pnpm', '--version']]:
    subprocess.run(cmd, check=True)
Path('test.ts').write_text('const n: number = 42; console.log(n)')
if subprocess.check_output(['tsx', 'test.ts']).strip() != b'42':
    raise ValueError('tsx output')
