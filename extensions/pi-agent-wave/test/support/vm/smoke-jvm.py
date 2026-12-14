import os
from pathlib import Path
import subprocess

os.chdir('/scratch')
Path('Main.java').write_text('class Main { public static void main(String[] args) { System.out.println(42); } }')
Path('Main.kt').write_text('fun main() = println(42)')
for command in ['javac Main.java', 'java Main', 'gradle --version', 'mvn --version', 'kotlinc Main.kt -include-runtime -d demo.jar', 'java -jar demo.jar']:
    result = subprocess.check_output(command.split())
    if command.startswith('java ') and result.strip() != b'42':
        raise ValueError('wrong JVM output')
