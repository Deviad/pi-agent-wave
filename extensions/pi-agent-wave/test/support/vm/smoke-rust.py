import os
from pathlib import Path
import subprocess

os.chdir('/scratch')
Path('Cargo.toml').write_text('[package]\nname="demo"\nversion="0.1.0"\nedition="2021"\n')
Path('src').mkdir()
Path('src/main.rs').write_text('fn main(){println!("42");}\n#[test] fn check(){assert_eq!(6*7,42);}')
for command in ['build', 'test', 'run']:
    proc = subprocess.run(['cargo', command, '--offline', '--quiet'], capture_output=True)
    if proc.returncode:
        raise ValueError(proc.stderr[-1000:])
    result = proc.stdout
    if command == 'run' and result.strip() != b'42':
        raise ValueError('wrong cargo output')
