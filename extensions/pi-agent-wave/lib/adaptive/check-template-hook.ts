import type { TemplateProof } from './automatic-contract.ts';

const testPath = 'tests/architecture/test_hook_command_timer.py';
const script = 'scripts/time-hook-command.py';
const sample = `import subprocess
import sys
from pathlib import Path


def test_hook_command_timer(tmp_path: Path) -> None:
    script = Path(__file__).resolve().parents[2] / '${script}'
    for code in (0, 37):
        result = subprocess.run([sys.executable, str(script), '--output', str(tmp_path / str(code)),
                                 '--lane', 'base', '--', sys.executable, '-c', f'raise SystemExit({code})'],
                                check=False, timeout=3)
        assert result.returncode == code
`;
const reference = `import json, os, subprocess, sys, time
from pathlib import Path
root = Path(__file__).resolve().parents[1]
dest = Path(sys.argv[2]).resolve()
if dest.is_relative_to(root):
    sys.exit(2)
try:
    fd = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
except OSError:
    sys.exit(2)
with os.fdopen(fd, 'w') as stream:
    start = time.monotonic_ns()
    status = subprocess.run(sys.argv[6:]).returncode
    json.dump(dict(lane=sys.argv[4], elapsed_ns=time.monotonic_ns() - start, exit_code=status), stream)
sys.exit(status)
`;
const mutant = reference.replace('sys.exit(status)', 'sys.exit(0)');

// Canonical RED sample and GREEN reference embedded by catalog obligation facts.
export const hookTestSource = sample;
export const hookReferenceSource = reference;

// Exercise the submitted test only in a guest scratch tree. Never import project code into the verifier.
const common = `import sys
sys.path = [p for p in sys.path if p.startswith('/usr/')]
import json, os, stat, subprocess, time
from pathlib import Path

def require(ok, reason):
    if not ok:
        print(json.dumps({'failure': reason}))
        sys.exit(2)

script = '${script}'
test = '${testPath}'
source = Path(test).read_bytes()
python = [sys.executable, '-I', '-B', '-S']
def setup(name, target):
    work = Path('/scratch') / name
    repo = work / 'repo'
    (repo / script).parent.mkdir(parents=True)
    (repo / test).parent.mkdir(parents=True)
    (repo / test).write_bytes(source)
    if target is not None:
        (repo / script).write_bytes(target)
    (work / 'tmp').mkdir()
    return work, repo

driver = '''import runpy, sys
from pathlib import Path
seen = []
def audit(event, args):
    if event == 'subprocess.Popen' and any(str(a).endswith('time-hook-command.py') for a in args[1]):
        seen.append(True)
sys.addaudithook(audit)
fn = runpy.run_path(sys.argv[1])['test_hook_command_timer']
try:
    fn(Path(sys.argv[2]))
except AssertionError:
    sys.exit(42 if seen else 43)
sys.exit(0 if seen else 43)
'''
def exercise(name, target):
    work, repo = setup(name, target)
    return subprocess.run(python + ['-c', driver, str(repo / test), str(work / 'tmp')],
                          cwd=repo, capture_output=True, timeout=6).returncode

# Confirm both statuses were exercised independently of the submitted assertions.
tracked = ${JSON.stringify(reference.replace('sys.exit(status)', `with open(Path(__file__).with_name('observed'), 'a') as log:
    print(status, file=log)
sys.exit(status)`))}
require(exercise('reference', tracked.encode()) == 0, 'reference')
observed = Path('/scratch/reference/repo/scripts/observed')
require(observed.is_file() and {'0', '37'} <= set(observed.read_text().splitlines()), 'coverage')
require(exercise('mutant', ${JSON.stringify(mutant)}.encode()) == 42, 'mutation')
`;
const red = `require(not os.path.lexists(script), 'target-present')
require(exercise('missing', None) == 42, 'missing')
print(json.dumps({'setup':'ok', 'missing-target':script}))
sys.exit(1)
`;
const green = `timer = Path(script).read_bytes()
require(exercise('actual', timer) == 0, 'status-test')
child = '''import json, os, sys, time
from pathlib import Path
start = time.monotonic_ns()
time.sleep(float(sys.argv[2]))
with open('ran', 'x') as witness:
    json.dump([sys.argv[3:], os.getcwd(), os.getenv('HOOK_PROBE'), sys.stdin.buffer.read().hex(), time.monotonic_ns()-start], witness)
print('out')
print('err', file=sys.stderr)
sys.exit(int(sys.argv[1]))
'''
for name, code, delay in [('success', 0, 0.03), ('failure', 37, 0.15), ('existing', 0, 0), ('internal', 0, 0)]:
    work, repo = setup(name, timer)
    output = (repo if name == 'internal' else work) / 'private report'
    if name == 'existing':
        output.write_bytes(b'keep')
        output.chmod(0o640)
    args = ['', 'a b', '$HOME', '*', '--', 'postgres://private:canary@invalid/db']
    command = python + [str(repo / script), '--output', str(output), '--lane', 'base', '--']
    start = time.monotonic_ns()
    result = subprocess.run(command + python + ['-c', child, str(code), str(delay)] + args,
                            cwd=work, input=b'abc', capture_output=True, timeout=5, umask=0,
                            env=dict(os.environ, HOOK_PROBE='private-canary'))
    elapsed = time.monotonic_ns() - start
    witness = work / 'ran'
    if name in ('internal', 'existing'):
        require(result.returncode > 0 and not witness.exists(), 'refusal')
        require(not result.stdout and not any(s in result.stderr for s in (b'private', b'canary', b'Traceback')), 'diagnostics')
        if name == 'internal':
            require(not os.path.lexists(output), 'internal')
        else:
            require(output.read_bytes() == b'keep' and stat.S_IMODE(output.stat().st_mode) == 0o640, 'overwrite')
        continue
    require(result.returncode == code and witness.is_file(), 'status')
    require(result.stdout == b'out\\n' and result.stderr == b'err\\n', 'stdio')
    facts = json.loads(witness.read_bytes())
    require(facts[:-1] == [args, str(work), 'private-canary', '616263'], 'child')
    require(output.is_file() and not output.is_symlink() and stat.S_IMODE(output.stat().st_mode) == 0o600, 'private')
    require(output.stat().st_size <= 512, 'size')
    def unique(pairs):
        require(len(pairs) == len(dict(pairs)), 'duplicates')
        return dict(pairs)
    report = json.loads(output.read_bytes(), object_pairs_hook=unique)
    require(type(report) is dict and set(report) == {'lane', 'elapsed_ns', 'exit_code'}, 'fields')
    require(report['lane'] == 'base' and type(report['exit_code']) is int and report['exit_code'] == code, 'sample')
    duration = report['elapsed_ns']
    require(type(duration) is int and facts[-1] <= duration <= elapsed, 'duration')
print(json.dumps({'setup':'ok', 'status':'preserved', 'timing':'private'}))
`;

export function hookProof(templateId: 'hook-red' | 'hook-green'): TemplateProof {
	const transitional = templateId === 'hook-red';
	const test = { [testPath]: sample };
	const working = { ...test, [script]: reference };
	return {
		templateId, version: '1', parameters: {}, paths: [transitional ? testPath : script],
		kind: transitional ? 'transitional' : 'lasting', expectedExit: transitional ? 1 : 0,
		fixture: common + (transitional ? red : green),
		assertions: transitional ? [{ key: 'missing-target', equals: script }]
			: [{ key: 'status', equals: 'preserved' }, { key: 'timing', equals: 'private' }],
		controls: transitional ? { good: test, bad: working } : { good: working, bad: { ...test, [script]: mutant } },
	};
}
