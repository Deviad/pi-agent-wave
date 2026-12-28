import type { TemplateProof } from './automatic-contract.ts';

const testPath = 'tests/test_timer.py';
const submitted = `import subprocess
import sys

def test_status():
    assert subprocess.run([sys.executable, '-I', '-B', '-S', 'timer.py', 'report', sys.executable, '-c', 'raise SystemExit(7)']).returncode == 7
`;
const working = `import os, subprocess, sys, time
start = time.monotonic()
status = subprocess.run(sys.argv[2:]).returncode
with open(os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
    print(time.monotonic() - start, file=stream)
raise SystemExit(status)
`;
const broken = working.replace('SystemExit(status)', 'SystemExit(0)');

// Exact canonical RED test body; the timer-red proof requires AST equivalence with it.
export const timerTestSource = submitted;

// The guest starts Python with -c. Drop cwd before importing anything from the standard library.
const collect = `import sys
sys.path = [p for p in sys.path if p.startswith('/usr/')]
import ast, json, os, subprocess, time
from pathlib import Path

def require(condition, reason):
    if not condition:
        print(json.dumps({'failure': reason}))
        sys.exit(2)

source = Path('${testPath}').read_bytes().decode('utf-8')
expected = ${JSON.stringify(submitted)}
require(ast.dump(ast.parse(source)) == ast.dump(ast.parse(expected)), 'collection')
# Compile the same decoded text, never an encoding-cookie reinterpretation of it.
driver = source + '\\n' + '''
try:
    test_status()
except AssertionError:
    sys.exit(42)
'''
python = [sys.executable, '-I', '-B', '-S']
def exercise(name, target):
    folder = Path('/scratch') / name
    folder.mkdir()
    if target is not None:
        (folder / 'timer.py').write_bytes(target)
    return subprocess.run(python + ['-c', driver], cwd=folder, capture_output=True, timeout=5)

reference = exercise('reference', ${JSON.stringify(working)}.encode())
require(reference.returncode == 0 and not reference.stdout and not reference.stderr, 'reference')
mutant = exercise('mutant', ${JSON.stringify(broken)}.encode())
require(mutant.returncode == 42 and not mutant.stdout and not mutant.stderr, 'mutation')
`;
const red = `require(not os.path.lexists('timer.py'), 'target-present')
missing = exercise('missing', None)
require(missing.returncode == 42 and not missing.stdout and b'timer.py' in missing.stderr and b'[Errno 2]' in missing.stderr, 'missing')
print(json.dumps({'setup':'ok', 'missing-target':'timer.py'}))
sys.exit(1)
`;
const green = `timer = Path('timer.py').read_bytes()
actual = exercise('actual', timer)
require(actual.returncode == 0 and not actual.stdout and not actual.stderr, 'status-test')
for status, delay in [(0, 0.03), (23, 0.15)]:
    folder = Path('/scratch') / str(status)
    folder.mkdir()
    (folder / 'timer.py').write_bytes(timer)
    command = f'import time; time.sleep({delay}); open("ran", "x").close(); raise SystemExit({status})'
    start = time.monotonic()
    result = subprocess.run(python + ['timer.py', 'report'] + python + ['-c', command, 'private-canary'],
                            cwd=folder, capture_output=True, timeout=5)
    duration = time.monotonic() - start
    require(result.returncode == status and (folder / 'ran').is_file(), 'command-status')
    require(not result.stdout and not result.stderr, 'command-output')
    report = folder / 'report'
    require(report.is_file() and not report.is_symlink() and report.stat().st_mode & 0o7777 == 0o600, 'private')
    raw = report.read_bytes()
    require(0 < len(raw) <= 64 and not raw.strip().strip(b'0123456789.eE+-'), 'report')
    require(delay <= float(raw) <= duration, 'elapsed')
print(json.dumps({'setup':'ok', 'status':'preserved', 'timing':'private'}))
`;

export function timerProof(templateId: 'timer-red' | 'timer-green'): TemplateProof {
	const transitional = templateId === 'timer-red';
	const test = { [testPath]: submitted };
	return {
		templateId, version: '1', parameters: {}, paths: [transitional ? testPath : 'timer.py'],
		kind: transitional ? 'transitional' : 'lasting', expectedExit: transitional ? 1 : 0,
		fixture: collect + (transitional ? red : green),
		assertions: transitional ? [{ key: 'missing-target', equals: 'timer.py' }]
			: [{ key: 'status', equals: 'preserved' }, { key: 'timing', equals: 'private' }],
		controls: transitional ? { good: test, bad: { ...test, 'timer.py': working } }
			: { good: { ...test, 'timer.py': working }, bad: { ...test, 'timer.py': broken } },
	};
}
