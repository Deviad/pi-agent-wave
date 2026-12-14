import os
import subprocess
from pathlib import Path

os.chdir('/scratch')
Path('main.c').write_text('#include <stdio.h>\nint main(void){puts("42");}')
Path('main.cpp').write_text('#include <iostream>\nint main(){std::cout << 42;}')
for cmd in ['gcc', 'g++', 'clang', 'clang++']:
    subprocess.run([cmd, 'main.cpp' if cmd.endswith('++') else 'main.c', '-o', 'demo'], check=True)
    if subprocess.check_output(['./demo']).strip() != b'42':
        raise ValueError('bad output')
Path('CMakeLists.txt').write_text('cmake_minimum_required(VERSION 3.15)\nproject(example C)\nadd_executable(example main.c)\n')
subprocess.check_output(['cmake', '-S', '.', '-B', 'build'])
subprocess.check_output(['make', '-C', 'build'])
subprocess.run(['build/example'], check=True)
