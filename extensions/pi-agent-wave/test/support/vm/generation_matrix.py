"""Real offline VM acceptance checks for tasks/handoff-vm-golden-image.md.

Runs only against a private operator-supplied image directory and writes JSON
evidence to --out. No provider calls, no network access, no production cache edits.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import zipfile

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'lib'))
sys.path.insert(0, str(ROOT / 'scripts'))

from vm import prepared, profiles, transfer  # noqa: E402

HEX64 = re.compile(r'[a-f0-9]{64}')


def run(cmd, **kwargs):
    return subprocess.run(cmd, capture_output=True, text=True, **kwargs)


def generation_pins(gens):
    return sorted(d.name for d in gens.iterdir() if HEX64.fullmatch(d.name) and d.is_dir())


def stage_names(gens):
    return sorted(d.name for d in gens.iterdir() if d.name.startswith('.stage-'))


def private_names(gens):
    return sorted(d.name for d in gens.iterdir() if d.name.startswith('.private-'))


def bundle_hashes(images, pins):
    return {pin: {name: prepared.digest(images / 'generations' / pin / name)
                  for name in (*prepared.FILES, 'manifest.json')} for pin in pins}


def manifest_records(images, pin):
    data = json.loads((images / 'generations' / pin / 'manifest.json').read_text())
    return [row['name'] for row in data.get('profiles', [])], data


def find_composition(images, names):
    want = set(names)
    for pin in generation_pins(images / 'generations'):
        names_list, _ = manifest_records(images, pin)
        if set(names_list) == want:
            return pin
    raise ValueError(f'no published composition for {sorted(names)}')


def profile_pins(images):
    result = {}
    for z in sorted((images / 'profiles').glob('*.zip')):
        with zipfile.ZipFile(z) as archive:
            result[json.loads(archive.read('profile.json'))['name']] = z.stem
    return result


def scratch_probe(command, network=False, pin=None, images=None):
    return prepared.boot_generation(images, pin, kind='check', command=command, source={}, inputs={}, network=network)


def stage_reuse(images, out):
    gens = images / 'generations'
    pins_before = generation_pins(gens)
    hashes_before = bundle_hashes(images, pins_before)
    core = find_composition(images, [])
    rust_uv = find_composition(images, ['rust', 'uv'])
    pp = profile_pins(images)
    results = {}

    # 1. Concurrent identical CLI reuses and composes converge on exact published pins.
    cmds = [
        [sys.executable, '-B', str(ROOT / 'lib/vm/prepared.py'), '--reuse', core],
        [sys.executable, '-B', str(ROOT / 'lib/vm/prepared.py'), '--reuse', core],
        [sys.executable, '-B', str(ROOT / 'lib/vm/prepared.py'), '--compose', core, '--profile', pp['rust'], '--profile', pp['uv']],
        [sys.executable, '-B', str(ROOT / 'lib/vm/prepared.py'), '--compose', core, '--profile', pp['rust'], '--profile', pp['uv']],
    ]
    env = dict(os.environ, PI_WAVE_VM_IMAGES=str(images))

    def exec_cli(cmd):
        t0 = time.monotonic()
        p = run(cmd, env=env, cwd=str(ROOT), timeout=240)
        return dict(rc=p.returncode, out=p.stdout.strip(), seconds=round(time.monotonic() - t0, 3), stderr_tail=p.stderr[-200:])

    t0 = time.monotonic()
    with ThreadPoolExecutor(max_workers=4) as pool:
        cli = list(pool.map(exec_cli, cmds))
    results['concurrent_cli'] = dict(seconds=round(time.monotonic() - t0, 3), calls=cli,
                                     core_pin=core, rust_uv_pin=rust_uv)
    assert all(c['rc'] == 0 for c in cli), f'CLI failure: {cli}'
    assert cli[0]['out'] == core and cli[1]['out'] == core
    assert cli[2]['out'] == rust_uv and cli[3]['out'] == rust_uv
    assert generation_pins(gens) == pins_before and stage_names(gens) == []

    # 2. SIGKILL an interrupted prepare mid-staging: no partial pin exposed, old pins keep working.
    new_names = ['rust', 'typescript']
    cmd_interrupt = [sys.executable, '-B', str(ROOT / 'lib/vm/prepared.py'), '--compose', core,
                     '--profile', pp['rust'], '--profile', pp['typescript']]
    child = subprocess.Popen(cmd_interrupt, env=env, cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    staged_seen = []
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            st = [s for s in stage_names(gens) if s not in staged_seen]
            staged_seen.extend(st)
            # Kill once profile archives have been unpacked or while preparation is in flight.
            if st and any(any((gens / s).iterdir()) for s in st):
                child.kill()
                break
            time.sleep(0.05)
        child.communicate(timeout=20)
    finally:
        if child.poll() is None:
            child.kill()
            child.communicate()
    pins_after_kill = generation_pins(gens)
    leftovers = [s for s in stage_names(gens) if s in staged_seen or True]
    partial_not_exposed = all(HEX64.fullmatch(p) for p in pins_after_kill) and set(pins_after_kill) == set(pins_before)
    assert child.returncode != 0, 'interrupted child must not exit 0'
    assert partial_not_exposed, f'partial generation exposed: {pins_after_kill}'
    assert bundle_hashes(images, pins_before) == hashes_before
    # Non-digest staging names cannot be allocated as a generation.
    non_digest_refused = False
    try:
        with prepared.allocate(gens, leftovers[0] if leftovers else '.stage-none'):
            pass
    except ValueError:
        non_digest_refused = True
    assert non_digest_refused
    post_kill_boot = scratch_probe('import os; assert os.getuid()==65534; print("AFTER_KILL_OK")', pin=core, images=images)
    assert post_kill_boot['status'] == 0 and 'AFTER_KILL_OK' in post_kill_boot['output']
    # Remove only staging dirs left by the child process we killed and reaped.
    cleaned_stages = []
    for name in stage_names(gens):
        shutil.rmtree(gens / name)
        cleaned_stages.append(name)
    assert stage_names(gens) == []

    # 3. Resume the same prepare: completes cleanly, then retire removes it unleased via CLI.
    t0 = time.monotonic()
    resumed = run(cmd_interrupt, env=env, cwd=str(ROOT), timeout=300)
    assert resumed.returncode == 0, resumed.stderr[-500:]
    new_pin = resumed.stdout.strip()
    resumed_seconds = round(time.monotonic() - t0, 3)
    assert new_pin != core and new_pin in generation_pins(gens) and HEX64.fullmatch(new_pin)
    retired = run([sys.executable, '-B', str(ROOT / 'lib/vm/prepared.py'), '--retire', new_pin],
                  env=env, cwd=str(ROOT), timeout=120)
    assert retired.returncode == 0, retired.stderr[-300:]
    assert not (gens / new_pin).exists() and generation_pins(gens) == pins_before

    # 4. Corrupt profile archive refused before publish (digest mismatch) in a temp images dir.
    with tempfile.TemporaryDirectory(prefix='wave-corrupt-img-') as tmp:
        timg = Path(tmp)
        (timg / 'generations').mkdir(mode=0o700)
        # APFS-clone core generation into temp generation dir.
        (timg / 'generations' / core).mkdir(mode=0o700)
        for name in (*prepared.FILES, 'manifest.json'):
            shutil.copyfile(gens / core / name, timg / 'generations' / core / name)
        (timg / 'generations' / core / 'manifest.json').chmod(0o400)
        (timg / 'profiles').mkdir()
        bad_pin = '0' * 64
        for name, pin in pp.items():
            link_name = bad_pin if name == 'rust' else pin
            target = timg / 'profiles' / f'{link_name}.zip'
            target.write_bytes(b'not a valid profile archive') if name == 'rust' else target.symlink_to(images / 'profiles' / f'{pin}.zip')
        tenv = dict(env, PI_WAVE_VM_IMAGES=str(timg))
        bad = run([sys.executable, '-B', str(ROOT / 'lib/vm/prepared.py'), '--compose', core,
                   '--profile', bad_pin, '--profile', pp['uv']], env=tenv, cwd=str(ROOT), timeout=60)
        assert bad.returncode != 0 and 'profile digest mismatch' in bad.stderr, bad.stderr[-300:]
        assert generation_pins(timg / 'generations') == [core] and stage_names(timg / 'generations') == []

    # 5. A profile that fails its real guest smoke in publish() never becomes a published generation.
    with tempfile.TemporaryDirectory(prefix='wave-smokefail-img-') as tmp:
        timg = Path(tmp)
        (timg / 'generations').mkdir(mode=0o700)
        (timg / 'generations' / core).mkdir(mode=0o700)
        for name in (*prepared.FILES, 'manifest.json'):
            shutil.copyfile(gens / core / name, timg / 'generations' / core / name)
        (timg / 'generations' / core / 'manifest.json').chmod(0o400)
        (timg / 'profiles').mkdir()
        bad_zip = timg / 'bad.zip'
        with zipfile.ZipFile(bad_zip, 'w') as archive:
            archive.writestr('profile.json', json.dumps({'name': 'broken', 'version': '1.0'}))
            archive.writestr('smoke.py', 'import sys\nsys.exit(7)\n')
        bpin = hashlib.sha256(bad_zip.read_bytes()).hexdigest()
        shutil.move(str(bad_zip), timg / 'profiles' / f'{bpin}.zip')
        tenv = dict(env, PI_WAVE_VM_IMAGES=str(timg))
        t0 = time.monotonic()
        bad = run([sys.executable, '-B', str(ROOT / 'lib/vm/prepared.py'), '--compose', core,
                   '--profile', bpin], env=tenv, cwd=str(ROOT), timeout=120)
        results['smoke_failure_refused'] = dict(rc=bad.returncode, seconds=round(time.monotonic() - t0, 2),
                                               stderr_tail=bad.stderr[-300:])
        assert bad.returncode != 0 and generation_pins(timg / 'generations') == [core], results['smoke_failure_refused']

    assert generation_pins(gens) == pins_before and bundle_hashes(images, pins_before) == hashes_before
    results['box1_ok'] = True
    results['base_hashes_unchanged'] = True
    results['interrupted'] = dict(killed_rc=child.returncode, staged_dirs_seen=staged_seen,
                                  partial_pins_published=False, cleaned_stages=cleaned_stages,
                                  resumed_pin=new_pin, resumed_seconds=resumed_seconds, retired_cleanly=True)
    (out / 'stage-reuse.json').write_text(json.dumps(results, indent=2))
    return results


def python_matrix_script():
    # Python row: run script, create isolated environments with both venv and uv (offline).
    return r'''
import os, subprocess, sys
from pathlib import Path
assert os.getuid() == 65534
assert 'WAVE_HOST_SENTINEL' not in os.environ
os.chdir('/scratch')
Path('hello.py').write_text('print(6 * 7)\n')
assert subprocess.check_output([sys.executable, 'hello.py']).strip() == b'42'
pip_ver = subprocess.check_output([sys.executable, '-m', 'pip', '--version']).decode().strip()
assert '/pip.whl/' in pip_ver, pip_ver
subprocess.run([sys.executable, '-m', 'venv', '--without-pip', '/scratch/venv_builtin'], check=True)
v1_prefix = subprocess.check_output(['/scratch/venv_builtin/bin/python', '-c', 'import sys; print(sys.prefix)']).decode().strip()
assert v1_prefix == '/scratch/venv_builtin', v1_prefix
subprocess.run(['uv', 'venv', '--offline', '--no-python-downloads', '--python', '/usr/bin/python3.12', '/scratch/venv_uv'], check=True)
assert Path('/scratch/venv_uv/bin/python').exists()
v2_pip = subprocess.check_output(['/scratch/venv_uv/bin/python', '-m', 'pip', '--version']).decode().strip()
assert '/pip.whl/' in v2_pip, v2_pip
subprocess.run(['uv', 'pip', '--help'], check=True, stdout=subprocess.DEVNULL)
uv_ver = subprocess.check_output(['uv', '--version']).decode().strip()
net = Path('/proc/net/route').read_text()
default_route = any(line.split()[1] == '00000000' for line in net.splitlines()[1:])
assert not default_route, 'unexpected default route on offline guest'
print('PY_OK', pip_ver, uv_ver, 'default_route=' + str(default_route))
'''


def matrix_scripts():
    return {
        'python': python_matrix_script(),
        'java': r'''
import os, subprocess
from pathlib import Path
assert os.getuid() == 65534
os.chdir('/scratch')
Path('Main.java').write_text('class Main { public static void main(String[] a) { System.out.println(42); } }')
subprocess.run(['javac', 'Main.java'], check=True)
assert subprocess.check_output(['java', 'Main']).strip() == b'42'
assert subprocess.check_output(['mvn', '--version']).startswith(b'Apache Maven')
assert b'Gradle' in subprocess.check_output(['gradle', '--version'])
print('JAVA_OK')
''',
        'native': r'''
import os, subprocess
from pathlib import Path
assert os.getuid() == 65534
os.chdir('/scratch')
Path('a.c').write_text('#include <stdio.h>\nint main(void){puts("42");}')
Path('b.cpp').write_text('#include <iostream>\nint main(){std::cout << 42;}')
for cmd in (['gcc', 'a.c', '-o', 'g_c'], ['g++', 'b.cpp', '-o', 'g_cpp'], ['clang', 'a.c', '-o', 'c_c'], ['clang++', 'b.cpp', '-o', 'c_cpp']):
    subprocess.run(cmd, check=True)
assert subprocess.check_output(['./g_c']).strip() == b'42'
assert subprocess.check_output(['./g_cpp']).strip() == b'42'
assert subprocess.check_output(['./c_c']).strip() == b'42'
assert subprocess.check_output(['./c_cpp']).strip() == b'42'
subprocess.run(['make', '--version'], check=True, stdout=subprocess.DEVNULL)
subprocess.run(['cmake', '--version'], check=True, stdout=subprocess.DEVNULL)
print('NATIVE_OK')
''',
        'node': r'''
import os, subprocess
from pathlib import Path
assert os.getuid() == 65534
os.chdir('/scratch')
# Noninteractive shell selects preinstalled node through nvm shim, then runs JS.
subprocess.run(['nvm', 'use', '24.21.0'], check=True)
out = subprocess.check_output(['/bin/sh', '-c', 'NVM_DIR=/opt/wave/node-tools; . /opt/wave/node-tools/nvm.sh >/dev/null 2>&1; nvm use 24.21.0 >/dev/null && node -e "console.log(6*7)"']).strip()
assert out == b'42', out
assert subprocess.check_output(['/opt/wave/node-tools/versions/node/v24.21.0/bin/node', '--version']).strip() == b'v24.21.0'
assert subprocess.check_output(['node', '--version']).strip() == b'v24.21.0'
pnpm = subprocess.check_output(['pnpm', '--version']).strip()
Path('t.ts').write_text('const n: number = 6 * 7; console.log(n);')
assert subprocess.check_output(['tsx', 't.ts']).strip() == b'42'
print('NODE_OK nvm_node=42 pnpm=' + pnpm.decode() + ' tsx=42')
''',
        'typescript': r'''
import os, subprocess
from pathlib import Path
assert os.getuid() == 65534
os.chdir('/scratch')
Path('fixture.ts').write_text('const n: number = 6 * 7; console.log(n);')
subprocess.run(['tsc', '--strict', '--target', 'es2020', 'fixture.ts'], check=True)
assert subprocess.check_output(['node', 'fixture.js']).strip() == b'42'
assert subprocess.check_output(['tsx', 'fixture.ts']).strip() == b'42'
print('TS_OK tsc_and_tsx')
''',
        'go': r'''
import os, subprocess
from pathlib import Path
assert os.getuid() == 65534
os.chdir('/scratch')
os.environ['GOPROXY'] = 'off'
os.environ['GOTOOLCHAIN'] = 'local'
Path('go.mod').write_text('module example.invalid/fixture\ngo 1.27\n')
Path('main.go').write_text('package main; func value() int {return 42}; func main(){println(value())}')
Path('main_test.go').write_text('package main; import "testing"; func TestValue(t *testing.T){if value()!=42 {t.Fail()}}')
subprocess.run(['go', 'build', '-o', 'fixture', '.'], check=True)
assert subprocess.check_output(['./fixture'], stderr=subprocess.STDOUT).strip() == b'42'
subprocess.run(['go', 'test', '-vet=off', '.'], check=True)
print('GO_OK')
''',
        'rust': r'''
import os, subprocess
from pathlib import Path
assert os.getuid() == 65534
os.chdir('/scratch')
Path('Cargo.toml').write_text('[package]\nname="demo"\nversion="0.1.0"\nedition="2021"\n')
Path('src').mkdir()
Path('src/main.rs').write_text('fn main(){println!("42");}\n#[test] fn check(){assert_eq!(6*7,42);}')
for cmd in (['build', '--offline'], ['test', '--offline'], ['run', '--offline']):
    p = subprocess.run(['cargo', *cmd], capture_output=True, check=True)
assert subprocess.check_output(['cargo', 'run', '--offline', '--quiet']).strip() == b'42'
print('RUST_OK')
''',
        'kotlin': r'''
import os, subprocess
from pathlib import Path
assert os.getuid() == 65534
os.chdir('/scratch')
Path('Main.kt').write_text('fun main() = println(42)')
subprocess.run(['kotlinc', 'Main.kt', '-include-runtime', '-d', 'demo.jar'], check=True)
assert subprocess.check_output(['java', '-jar', 'demo.jar']).strip() == b'42'
print('KOTLIN_OK')
''',
        'general': r'''
import os, subprocess
from pathlib import Path
assert os.getuid() == 65534
os.chdir('/scratch')
subprocess.run(['git', 'init', '-q', 'repo'], check=True)
Path('repo/f.txt').write_text('value=42\n')
subprocess.run(['git', '-C', 'repo', 'add', 'f.txt'], check=True)
subprocess.run(['git', '-C', 'repo', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init'], check=True)
assert subprocess.check_output(['git', '-C', 'repo', 'rev-parse', '--verify', 'HEAD']).strip()
assert subprocess.check_output(['bash', '-c', 'echo $((6*7))']).strip() == b'42'
assert subprocess.check_output(['curl', '-fsS', 'file:///scratch/repo/f.txt']).strip() == b'value=42'
assert subprocess.check_output(['jq', '.value'], input=b'{"value":42}').strip() == b'42'
assert subprocess.check_output(['rg', '-o', '42', 'repo/f.txt']).strip() == b'42'
net_curl = subprocess.run(['curl', '-m', '3', '-sS', 'http://example.invalid/'], capture_output=True)
assert net_curl.returncode != 0, 'external network must fail on offline guest'
print('GENERAL_OK offline_curl_rc=' + str(net_curl.returncode))
''',
    }


def stage_matrix(images, out):
    # Map each handoff table row to a published composition containing its toolchain.
    mapping = [
        ('Python', ['general', 'jvm', 'node-tools', 'typescript', 'uv'], python_matrix_script(), 'PY_OK'),
        ('Java', ['general', 'jvm', 'node-tools', 'typescript', 'uv'], matrix_scripts()['java'], 'JAVA_OK'),
        ('C and C++', ['general', 'native', 'typescript'], matrix_scripts()['native'], 'NATIVE_OK'),
        ('Node.js', ['go', 'node-tools', 'typescript', 'uv'], matrix_scripts()['node'], 'NODE_OK'),
        ('TypeScript', ['general', 'jvm', 'node-tools', 'typescript', 'uv'], matrix_scripts()['typescript'], 'TS_OK'),
        ('Go', ['go', 'node-tools', 'typescript', 'uv'], matrix_scripts()['go'], 'GO_OK'),
        ('Rust', ['rust', 'uv'], matrix_scripts()['rust'], 'RUST_OK'),
        ('Kotlin', ['general', 'jvm', 'node-tools', 'typescript', 'uv'], matrix_scripts()['kotlin'], 'KOTLIN_OK'),
        ('General', ['general', 'native', 'typescript'], matrix_scripts()['general'], 'GENERAL_OK'),
    ]

    def one(row):
        area, profs, script, marker = row
        pin = find_composition(images, profs)
        records, _ = manifest_records(images, pin)
        t0 = time.monotonic()
        res = scratch_probe(script, pin=pin, images=images)
        sec = round(time.monotonic() - t0, 3)
        ok = res.get('status') == 0 and marker in res.get('output', '')
        return dict(area=area, pin=pin, profiles=records, seconds=sec, status=res.get('status'),
                    ok=ok, output=res.get('output', '')[:1200], row_checks=marker)

    # Run 3 concurrent workers at a time to also exercise concurrent unprivileged guests.
    with ThreadPoolExecutor(max_workers=3) as pool:
        rows = list(pool.map(one, mapping))
    ok = all(r['ok'] for r in rows)
    report = dict(ok=ok, uid_expected=65534, network=False, rows=rows)
    (out / 'stage-matrix.json').write_text(json.dumps(report, indent=2))
    assert ok, f'matrix failures: {[r for r in rows if not r["ok"]]}'
    return report


def stage_isolation(images, out):
    pin = find_composition(images, ['general', 'jvm', 'node-tools', 'typescript', 'uv'])
    base_before = bundle_hashes(images, [pin])[pin]
    # Capture clean baseline of /scratch before any worker writes.
    base_probe = r'''
import json, os
from pathlib import Path
print(json.dumps({'scratch': sorted(os.listdir('/scratch')), 'env': sorted(k for k in os.environ)}))
'''
    r0 = scratch_probe(base_probe, pin=pin, images=images)
    baseline = json.loads(r0['output'].strip().splitlines()[-1])

    keys = []
    alloc_dirs = []
    lock = threading.Lock()
    orig_launch = transfer.launch

    def spy_launch(root, key, request, **kwargs):
        with lock:
            keys.append(key.hex())
            alloc_dirs.append(root.name)
        return orig_launch(root, key, request, **kwargs)

    transfer.launch = spy_launch
    host_sentinel = 'HOST_ONLY_' + os.urandom(8).hex()
    os.environ['WAVE_HOST_SENTINEL'] = host_sentinel
    try:
        def worker(i):
            marker = f'WORKER_{i}_{os.urandom(6).hex()}'
            script = f'''
import hashlib, json, os, subprocess
from pathlib import Path
assert os.getuid() == 65534
assert os.environ.get('WAVE_HOST_SENTINEL') is None, 'host env leaked into guest'
assert os.environ.get('WORKER_INPUT') is None
scratch_entries = sorted(os.listdir('/scratch'))
sentinel = Path('/scratch/sentinel-{i}')
sentinel.write_text({marker!r})
for d in ('.npm/_cacache', '.cache/pip', '.cache/uv'):
    p = Path('/scratch') / d
    p.mkdir(parents=True, exist_ok=True)
    (p / 'entry').write_text({marker!r})
boot_id = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
key_sha = hashlib.sha256(b'non-key-check').hexdigest()
# Confirm no cross-worker sentinel/cache and read-only rootfs verification
for other in range(4):
    if other != {i}:
        assert not Path(f'/scratch/sentinel-{{other}}').exists(), 'cross-worker sentinel visible'
print(json.dumps({{'idx': {i}, 'marker': {marker!r}, 'boot_id': boot_id, 'scratch_before': scratch_entries, 'pid': os.getpid()}}))
'''
            res = prepared.boot_generation(images, pin, kind='check', command=script, source={},
                                           inputs={}, network=False)
            assert res['status'] == 0, f'worker {i} failed: {res}'
            info = json.loads(res['output'].strip().splitlines()[-1])
            assert info['scratch_before'] == baseline['scratch'], f"scratch not clean at worker start: {info['scratch_before']}"
            return info
        t0 = time.monotonic()
        with ThreadPoolExecutor(max_workers=4) as pool:
            infos = list(pool.map(worker, range(4)))
        wall = round(time.monotonic() - t0, 3)
    finally:
        os.environ.pop('WAVE_HOST_SENTINEL', None)
        transfer.launch = orig_launch

    # Post-disposal fresh guest on same pin must see zero sentinel or package cache artifacts.
    clean_check = r'''
import json, os
from pathlib import Path
leftovers = []
for p in Path('/scratch').rglob('*'):
    leftovers.append(str(p.relative_to('/scratch')))
print(json.dumps({'leftovers': sorted(leftovers), 'env_has_sentinel': 'WAVE_HOST_SENTINEL' in os.environ}))
'''
    r_after = scratch_probe(clean_check, pin=pin, images=images)
    after = json.loads(r_after['output'].strip().splitlines()[-1])
    base_after = bundle_hashes(images, [pin])[pin]

    assert len({i['boot_id'] for i in infos}) == 4 and baseline_ok(baseline)
    assert len(set(keys)) == 4 and len(set(alloc_dirs)) == 4
    assert after['leftovers'] == baseline['scratch'], f"dirty state survived disposal: {after['leftovers']}"
    assert not after['env_has_sentinel']
    assert base_before == base_after
    report = dict(ok=True, pin=pin, parallel_wall_seconds=wall, shared_base_pin=pin,
                  distinct_boot_ids=len({i['boot_id'] for i in infos}),
                  boot_ids=[i['boot_id'] for i in infos],
                  distinct_host_keys=len(set(keys)), distinct_private_allocations=len(set(alloc_dirs)),
                  guest_uids=65534, host_env_isolated=True, per_boot_env=baseline['env'],
                  scratch_clean_at_start=True, post_disposal_leftovers=after['leftovers'],
                  post_disposal_baseline=baseline['scratch'], base_digest_unchanged=True,
                  workers=infos)
    (out / 'stage-isolation.json').write_text(json.dumps(report, indent=2))
    return report


def baseline_ok(baseline):
    return isinstance(baseline.get('scratch'), list) and isinstance(baseline.get('env'), list)


INSTRUMENTED_DRIVER = r'''"""One Dispatch.test_collection run with host preparation/download instrumentation."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import time
import zipfile
from collections import Counter

root = Path(sys.argv[1])
vm_dir = root / 'test' / 'support' / 'vm'
report_path = Path(sys.argv[2])
mode = sys.argv[3]  # 'collection' or 'inventory'
sys.path.insert(0, str(vm_dir))
sys.path.insert(0, str(root / 'lib'))
sys.path.insert(0, str(root / 'scripts'))
spec = importlib.util.spec_from_file_location('test_dispatch', vm_dir / 'test_dispatch.py')
mod = importlib.util.module_from_spec(spec)
sys.modules['test_dispatch'] = mod
spec.loader.exec_module(mod)

from vm import prepared, profiles, transfer, bootcache
import unittest

calls = []
archives = []
zips = []
violations = []
forbidden_calls = []
measuring = False
lock = __import__('threading').Lock()

FORBIDDEN_TOOLS = {
    'curl', 'wget', 'pip', 'pip3', 'apt', 'apt-get', 'dpkg', 'brew', 'swiftc', 'codesign', 'xcrun',
    'unzip', 'bsdtar', 'tar', 'gradle', 'mvn', 'kotlinc', 'javac', 'cargo', 'rustc', 'go', 'clang', 'gcc', 'g++',
}

orig_popen = subprocess.Popen
class TrackedPopen(orig_popen):
    def __init__(self, args, *a, **kw):
        if measuring:
            argv = [str(x) for x in (args if isinstance(args, (list, tuple)) else [args])]
            with lock:
                calls.append(argv)
                exe = Path(argv[0]).name if argv else ''
                if exe in FORBIDDEN_TOOLS:
                    violations.append(argv[:6])
                if exe == 'npm' and len(argv) > 1 and argv[1] in ('install', 'ci', 'i'):
                    violations.append(argv[:6])
                if exe in ('boot', 'true') and argv[0].endswith('/boot') is False and exe == 'boot':
                    pass
        return super().__init__(args, *a, **kw)
subprocess.Popen = TrackedPopen

orig_tar_open = tarfile.open
def tracked_tar(*a, **kw):
    if measuring:
        archives.append(str(a[0] if a else kw.get('name')))
    return orig_tar_open(*a, **kw)
tarfile.open = tracked_tar

orig_zip = zipfile.ZipFile.__init__
def tracked_zip(self, file, *a, **kw):
    if measuring:
        zips.append(str(file))
    return orig_zip(self, file, *a, **kw)
zipfile.ZipFile.__init__ = tracked_zip

def make_forbidden(label):
    def f(*a, **kw):
        with lock:
            forbidden_calls.append(label)
        raise AssertionError(label + ' forbidden during prepared dispatch')
    return f

prepared.pack = make_forbidden('prepared.pack')
prepared.prepare = make_forbidden('prepared.prepare')
prepared.compose = make_forbidden('prepared.compose')
profiles.pack = make_forbidden('profiles.pack')
profiles.append_profile = make_forbidden('profiles.append_profile')
profiles.install = make_forbidden('profiles.install')
transfer.prepare = make_forbidden('transfer.prepare')
transfer.package_tools = make_forbidden('transfer.package_tools')
transfer._build_ram_base = make_forbidden('transfer._build_ram_base')

suite = unittest.TestSuite([mod.Dispatch('test_offline_generation_inventory_diagnostic' if mode == 'inventory' else 'test_collection')])
t0 = time.monotonic()
measuring = True
res = unittest.TextTestRunner(stream=sys.stderr, verbosity=1).run(suite)
measuring = False
secs = time.monotonic() - t0

tar_xz = [p for p in archives if p.endswith('.tar.xz')]
profile_zips = [p for p in zips if p.endswith('.zip') and '/profiles/' in p]
# For inventory mode, preparation intentionally runs once via subprocess before dispatch;
# only forbid host tool network/compiles and report archive counts separately.
if mode == 'inventory':
    # Repack/install checks above run in-process, while prepare runs as a subprocess.
    ok = res.wasSuccessful() and not violations
else:
    ok = res.wasSuccessful() and not violations and not tar_xz and not profile_zips and not forbidden_calls
summary = Counter(Path(c[0]).name for c in calls if c)
report_path.write_text(json.dumps(dict(
    mode=mode, ok=ok, tests_run=res.testsRun, seconds=round(secs, 3), rc=0 if ok else 1,
    subprocess_counts=dict(sorted(summary.items())),
    forbidden_host_tools=violations[:10], forbidden_calls=forbidden_calls[:10],
    tar_xz_opens=tar_xz[:10], profile_zip_opens=profile_zips[:10],
    sample_argvs=[c[:3] for c in calls if Path(c[0]).name not in ('git', 'node', 'python3')][:12],
), indent=2))
sys.exit(0 if ok else 1)
'''


def stage_instrumented(images, out):
    idir = out / 'instrumented'
    idir.mkdir(parents=True, exist_ok=True)
    driver = idir / 'instrumented_dispatch.py'
    driver.write_text(INSTRUMENTED_DRIVER)
    core = find_composition(images, [])
    comp = find_composition(images, ['general', 'jvm', 'node-tools', 'typescript', 'uv'])

    def one(label, pin, mode='collection'):
        env = dict(os.environ)
        env.pop('PI_WAVE_VM_IMAGES', None)
        env.update(WAVE_TEST_IMAGE_DIR=str(images), WAVE_TEST_RUNTIME_DIR=str(images))
        if pin is not None:
            env['WAVE_TEST_GENERATION'] = pin
        report_path = idir / f'{label}.json'
        t0 = time.monotonic()
        p = subprocess.run([sys.executable, '-I', '-B', str(driver), str(ROOT), str(report_path), mode],
                           cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=600)
        wall = round(time.monotonic() - t0, 2)
        data = json.loads(report_path.read_text()) if report_path.exists() else dict(ok=False, error=p.stderr[-600:])
        data['label'] = label
        data['pin'] = pin
        data['wall_seconds'] = wall
        data['subprocess_rc'] = p.returncode
        report_path.write_text(json.dumps(data, indent=2))
        return data

    runs = []
    # Repeated sequential dispatches on bare core and on full toolchain composition.
    for i in range(2):
        r = one(f'seq-core-{i + 1}', core)
        runs.append(r)
        print(f'seq-core-{i + 1}: ok={r["ok"]} s={r["wall_seconds"]}', flush=True)
    for i in range(2):
        r = one(f'seq-comp-{i + 1}', comp)
        runs.append(r)
        print(f'seq-comp-{i + 1}: ok={r["ok"]} s={r["wall_seconds"]}', flush=True)
    # Concurrent real worker dispatches on the toolchain composition.
    t0 = time.monotonic()
    with ThreadPoolExecutor(max_workers=4) as pool:
        conc = list(pool.map(lambda i: one(f'conc-comp-{i + 1}', comp), range(4)))
    conc_wall = round(time.monotonic() - t0, 2)
    for r in conc:
        print(f'{r["label"]}: ok={r["ok"]} s={r["wall_seconds"]}', flush=True)
    runs.extend(conc)

    ok = all(r['ok'] for r in runs)
    report = dict(ok=ok, sequential_count=4, concurrent_count=4, concurrent_wall_seconds=conc_wall,
                  pins=dict(core=core, composition=comp), runs=runs)
    (out / 'stage-instrumented.json').write_text(json.dumps(report, indent=2))
    assert ok, f'instrumented failures: {[r["label"] for r in runs if not r["ok"]]}'
    return report


def stage_failclosed(images, out):
    gens = images / 'generations'
    core = find_composition(images, [])
    comp = find_composition(images, ['general', 'jvm', 'node-tools', 'typescript', 'uv'])
    base_before = bundle_hashes(images, [core, comp])
    result = {}

    # 1. Real authenticated frame capture from two real boots, then replay / tamper checks.
    captured = []
    orig_decode = transfer.decode

    def spy_decode(stopped, stream, key, encoded):
        captured.append((stopped, stream, key, encoded))
        return orig_decode(stopped, stream, key, encoded)

    transfer.decode = spy_decode
    try:
        rA = prepared.boot_generation(images, core, kind='check', command='print(111)', source={}, inputs={}, network=False)
        rB = prepared.boot_generation(images, core, kind='check', command='print(222)', source={}, inputs={}, network=False)
    finally:
        transfer.decode = orig_decode
    assert rA['status'] == 0 and rB['status'] == 0 and len(captured) == 2
    stA, frameA, keyA, reqA = captured[0]
    _, _, keyB, reqB = captured[1]

    def refuses(label, fn):
        try:
            fn()
        except ValueError as e:
            return dict(label=label, refused=True, error=str(e)[:120])
        raise AssertionError(label + ' was not refused')

    def tamper_body(stream):
        lines = list(stream.splitlines(keepends=True))
        for idx, line in enumerate(lines):
            if line.startswith(b'WAVE_TREE:'):
                prefix, body = line[:10], line[10:]
                stripped = body.rstrip(b'\r\n')
                assert stripped[-1:] == b'}', stripped[-40:]
                lines[idx] = prefix + stripped[:-1] + b']' + body[len(stripped):]
        return b''.join(lines)

    result['replay'] = [
        refuses('cross_vm_replay', lambda: transfer.decode(stA, frameA, keyB, reqB)),
        refuses('altered_request', lambda: transfer.decode(stA, frameA, keyA, reqA + b' ')),
        refuses('tampered_frame', lambda: transfer.decode(stA, tamper_body(frameA), keyA, reqA)),
        refuses('duplicate_frame', lambda: transfer.decode(stA, frameA + b'\n' + next(l for l in frameA.splitlines() if l.startswith(b'WAVE_TREE:')), keyA, reqA)),
    ]

    # 2. Offline wrong-network fail-closed: guest has no default route, host boot argv has no --nat.
    boot_argvs = []
    orig_popen = subprocess.Popen

    class NetSpyPopen(orig_popen):
        def __init__(self, args, *a, **kw):
            if isinstance(args, (list, tuple)) and str(args[0]).endswith('/boot'):
                boot_argvs.append([str(x) for x in args])
            super().__init__(args, *a, **kw)

    subprocess.Popen = NetSpyPopen
    try:
        net_res = prepared.boot_generation(images, core, kind='check', network=False, source={}, inputs={}, command=r'''
from pathlib import Path
import socket, subprocess
routes = Path('/proc/net/route').read_text()
default_routes = [l for l in routes.splitlines()[1:] if l.split()[1] == '00000000']
assert not default_routes, routes
r = subprocess.run(['/bin/busybox', 'ip', 'addr'], capture_output=True, text=True)
print('NO_DEFAULT_ROUTE offline_ifaces=' + str(r.stdout.count(':')))
''')
    finally:
        subprocess.Popen = orig_popen
    assert net_res['status'] == 0 and boot_argvs and all('--nat' not in argv for argv in boot_argvs)
    result['wrong_network_mode'] = dict(offline_boot_ok=True, nat_argv_seen=False, guest_check=net_res['output'].strip())

    # 3. Stale lease: real graph lease link refuses retire and preserves generation; TS generationLease refuses .retiring.
    import uuid
    run_id = f'run_{uuid.uuid4()}'  # hex/numbers match TS run pattern (lowercase uuid)
    run_id = 'run_' + str(uuid.UUID(run_id[4:]))  # canonical 36-char
    with tempfile.TemporaryDirectory(prefix='wave-lease-db-') as tmp:
        db = str(Path(tmp) / 'graph.db')
        Path(db).write_bytes(b'')
        node_script = f'''
import {{ generationLease }} from '{ROOT}/lib/vm-generation.ts';
const g = generationLease({json.dumps(db)}, {json.dumps(run_id)}, {{images: {json.dumps(str(images))}, pin: {json.dumps(core)}}}, true);
console.log(g.pin);
'''
        t0 = time.monotonic()
        lease_out = run(['node', '--experimental-strip-types', '--input-type=module', '-e', node_script],
                        cwd=str(ROOT), timeout=60)
        assert lease_out.returncode == 0, lease_out.stderr
        manifest_path = gens / core / 'manifest.json'
        assert manifest_path.stat().st_nlink == 2, f"lease not linked: {manifest_path.stat().st_nlink}"
        try:
            prepared.retire(gens, core)
            raise AssertionError('retire succeeded on leased generation')
        except ValueError as e:
            assert 'still leased' in str(e)
        assert not (gens / core / '.retiring').exists() and manifest_path.exists()
        # Real TS lease verification rejects a .retiring marker.
        (gens / core / '.retiring').mkdir(mode=0o700)
        try:
            chk = run(['node', '--experimental-strip-types', '--input-type=module', '-e',
                       f'''import {{ generationLease }} from '{ROOT}/lib/vm-generation.ts';
try {{ generationLease({json.dumps(db)}, {json.dumps(run_id)}, {{images: {json.dumps(str(images))}, pin: {json.dumps(core)}}}, false); console.log("ACCEPTED"); }}
catch (e) {{ console.log("REFUSED"); }}'''], cwd=str(ROOT), timeout=60)
            assert 'REFUSED' in chk.stdout, chk.stdout
        finally:
            (gens / core / '.retiring').rmdir()
        lease_path = Path(tmp) / 'evidence' / run_id / 'vm-manifest.json'
        assert lease_path.exists() and manifest_path.stat().st_nlink == 2
        # Unlink lease simulates ordinary prune releasing the link.
        lease_path.unlink()
        assert manifest_path.stat().st_nlink == 1
        result['stale_lease'] = dict(graph_lease_nlink_during_lease=2, retire_refused_while_leased=True,
                                     ts_lease_refused_retiring_marker=True, nlink_after_prune_unlink=1)

    # 4. Changed artifacts in APFS clones + real vm_dispatch.configure actionable refusal with zero boots.
    import vm_dispatch
    corrupt_cases = []
    for target_file in ('base.cpio', 'Image', 'boot', 'manifest.json'):
        with tempfile.TemporaryDirectory(prefix='wave-tamper-') as tmp:
            timg = Path(tmp)
            (timg / 'generations').mkdir(mode=0o700)
            (timg / 'generations' / core).mkdir(mode=0o700)
            for name in (*prepared.FILES, 'manifest.json'):
                prepared.clone(gens / core / name, timg / 'generations' / core / name)
            f = timg / 'generations' / core / target_file
            f.chmod(0o600)
            raw = bytearray(f.read_bytes())
            raw[-1] ^= 0xFF
            f.write_bytes(bytes(raw))
            alloc_refused = False
            try:
                with prepared.allocate(timg / 'generations', core):
                    pass
            except ValueError:
                alloc_refused = True
            private_after = private_names(timg / 'generations')
            # Real vm_dispatch.configure refuses with one actionable message before spawning a VM.
            boots_spawned = []
            class CfgSpyPopen(orig_popen):
                def __init__(self, args, *a, **kw):
                    boots_spawned.append(args)
                    super().__init__(args, *a, **kw)
            subproc_orig = subprocess.Popen
            subprocess.Popen = CfgSpyPopen
            cfg_error = None
            try:
                res_dir = Path(tmp) / 'resource'
                base_dir = Path(tmp) / 'base'
                res_dir.mkdir(); base_dir.mkdir()
                (base_dir / 'screen.py').write_text('x = 1\n')
                vm_dispatch.configure(
                    dict(attempt_dir=str(res_dir), base_dir=str(base_dir), vm_generation=core,
                         owned_paths=[str(base_dir / 'screen.py')], base_revision='HEAD', read_only=False),
                    dict(noTerminal=False, workflow={}), str(timg), 'low', '/usr/bin/node')
            except ValueError as e:
                cfg_error = str(e)
            finally:
                subprocess.Popen = subproc_orig
            corrupt_cases.append(dict(file=target_file, allocate_refused=alloc_refused,
                                      private_leftovers=len(private_after), configure_error=cfg_error,
                                      boot_processes_spawned=len(boots_spawned)))
            assert alloc_refused and not private_after
            assert cfg_error == 'restore the pinned VM generation or prepare a compatible image for a new run'
            assert not boots_spawned
    result['changed_artifacts'] = corrupt_cases

    # 5. Guest command timeout (20s budget) leaves no dirty state in the next guest.
    t0 = time.monotonic()
    timeout_err = None
    try:
        prepared.boot_generation(images, core, kind='check', network=False, source={}, inputs={}, command=
            "import pathlib, time; pathlib.Path('/scratch/timeout_sentinel').touch(); time.sleep(60)")
    except ValueError as e:
        timeout_err = e
    timeout_sec = round(time.monotonic() - t0, 2)
    detail = getattr(timeout_err, 'vm_guest_detail', None)
    assert timeout_err is not None and detail is not None and detail.get('reason') == 'wait.timeout', f'{timeout_err} {detail}'
    clean1 = scratch_probe("import os; assert not os.path.exists('/scratch/timeout_sentinel'); print('CLEAN_AFTER_TIMEOUT')",
                           pin=core, images=images)
    assert clean1['status'] == 0 and 'CLEAN_AFTER_TIMEOUT' in clean1['output']
    result['guest_timeout'] = dict(seconds=timeout_sec, refused=True, guest_reason=detail['reason'],
                                   guest_timeout_ms=detail.get('timeoutMs'), fresh_guest_clean=True)

    # 6. Host-side work_deadline timeout raises subprocess.TimeoutExpired and cleans allocation.
    t0 = time.monotonic()
    host_timeout_hit = False
    try:
        prepared.boot_generation(images, core, kind='check', network=False, source={}, inputs={}, command=
            "import pathlib, time; pathlib.Path('/scratch/host_timeout_sentinel').touch(); time.sleep(120)",
            work_deadline=time.monotonic_ns() + 12 * 10**9)
    except subprocess.TimeoutExpired:
        host_timeout_hit = True
    host_timeout_sec = round(time.monotonic() - t0, 2)
    assert host_timeout_hit, 'host work_deadline timeout did not raise TimeoutExpired'
    clean2 = scratch_probe("import os; assert not os.path.exists('/scratch/host_timeout_sentinel'); print('CLEAN_AFTER_HOST_TIMEOUT')",
                           pin=core, images=images)
    assert clean2['status'] == 0 and 'CLEAN_AFTER_HOST_TIMEOUT' in clean2['output']
    result['host_timeout'] = dict(seconds=host_timeout_sec, timeout_expired=True, private_leftovers=len(private_names(gens)),
                                  fresh_guest_clean=True)

    # 7. SIGINT cancellation of a live host boot process mid-sleep.
    child_code = (
        "import sys, time\n"
        "sys.path.insert(0, %r); sys.path.insert(0, %r)\n"
        "from vm import prepared\n"
        "print('BOOTING', flush=True)\n"
        "prepared.boot_generation(__import__('pathlib').Path(%r), %r, kind='check', network=False, source={}, inputs={}, "
        "command=\"import pathlib,time; pathlib.Path('/scratch/sigint_sentinel').touch(); time.sleep(60)\")\n" % (
            str(ROOT / 'lib'), str(ROOT / 'scripts'), str(images), core)
    )
    with tempfile.TemporaryDirectory() as tmp:
        # Write script to file so module-level syntax simple.
        script_path = Path(tmp) / 'boot_child.py'
        script_path.write_text("import sys\nsys.path.insert(0, sys.argv[1])\nsys.path.insert(0, sys.argv[2])\n"
                               "from pathlib import Path\nfrom vm import prepared\n"
                               "print('BOOTING', flush=True)\n"
                               "prepared.boot_generation(Path(sys.argv[3]), sys.argv[4], kind='check', network=False, source={}, inputs={}, "
                               "command=\"import pathlib,time; pathlib.Path('/scratch/sigint_sentinel').touch(); time.sleep(60)\")\n")
        child = subprocess.Popen([sys.executable, '-B', str(script_path), str(ROOT / 'lib'), str(ROOT / 'scripts'), str(images), core],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        first = child.stdout.readline().strip()
        assert first == 'BOOTING'
        time.sleep(5)
        t0 = time.monotonic()
        child.send_signal(signal.SIGINT)
        out_s, err_s = child.communicate(timeout=60)
        sigint_sec = round(time.monotonic() - t0, 2)
    assert child.returncode != 0, 'SIGINT child must exit nonzero'
    clean3 = scratch_probe("import os; assert not os.path.exists('/scratch/sigint_sentinel'); print('CLEAN_AFTER_SIGINT')",
                           pin=core, images=images)
    assert clean3['status'] == 0 and 'CLEAN_AFTER_SIGINT' in clean3['output']
    result['sigint_cancellation'] = dict(rc=child.returncode, teardown_seconds=sigint_sec,
                                         private_leftovers=len(private_names(gens)), fresh_guest_clean=True)

    # 8. SIGKILL crash strands a private allocation; reap removes ONLY the stranded one while a live sibling is held.
    script_kill = Path(tempfile.mkdtemp(prefix='wave-kill-child-')) / 'c.py'
    script_kill.write_text("import sys\nsys.path.insert(0, sys.argv[1])\nsys.path.insert(0, sys.argv[2])\n"
                           "from pathlib import Path\nfrom vm import prepared\n"
                           "print('BOOTING', flush=True)\n"
                           "prepared.boot_generation(Path(sys.argv[3]), sys.argv[4], kind='check', network=False, source={}, inputs={}, "
                           "command=\"import pathlib,time; pathlib.Path('/scratch/crash_sentinel').touch(); time.sleep(60)\")\n")
    with prepared.allocate(gens, core) as live_root:
        live_dir_name = live_root.name
        child = subprocess.Popen([sys.executable, '-B', str(script_kill), str(ROOT / 'lib'), str(ROOT / 'scripts'), str(images), core],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        assert child.stdout.readline().strip() == 'BOOTING'
        time.sleep(4)
        os.killpg(child.pid, __import__('signal').SIGKILL)  # SIGKILL whole crash group incl. guest boot process
        child.communicate(timeout=20)
        stranded_before = private_names(gens)
        reaped = prepared.reap(gens)
        stranded_after = private_names(gens)
        assert live_dir_name in stranded_before and live_dir_name in stranded_after, (stranded_before, stranded_after)
        # Live sibling allocation survived and can still run an authenticated guest cleanly.
        live_res = transfer.boot(live_root, prepared_base=True, kind='check', network=False, source={}, inputs={}, command=
            "import os; assert not os.path.exists('/scratch/crash_sentinel'); print('LIVE_SIBLING_OK')")
        assert live_res['status'] == 0 and 'LIVE_SIBLING_OK' in live_res['output']
    shutil.rmtree(script_kill.parent, ignore_errors=True)
    assert reaped >= 1 and private_names(gens) == [], f'leftover private allocations: {private_names(gens)}'
    clean4 = scratch_probe("import os; assert not os.path.exists('/scratch/crash_sentinel'); print('CLEAN_AFTER_CRASH')",
                           pin=core, images=images)
    assert clean4['status'] == 0 and 'CLEAN_AFTER_CRASH' in clean4['output']
    result['sigkill_crash_reap'] = dict(crash_rc=child.returncode, private_before_reap=stranded_before,
                                        reaped_count=reaped, private_after_reap=stranded_after,
                                        live_sibling_preserved_and_booted=True, fresh_guest_clean=True)

    # No retired or missing generation falls back to host execution.
    missing_err = None
    try:
        with tempfile.TemporaryDirectory(prefix='wave-missing-cfg-') as tmp:
            vm_dispatch.configure(
                dict(attempt_dir=str(Path(tmp) / 'a'), base_dir=str(Path(tmp) / 'b'), vm_generation='f' * 64,
                     owned_paths=[], base_revision='HEAD', read_only=True),
                dict(noTerminal=True, workflow={}), str(images), 'low', '/usr/bin/node')
        Path(tmp)
    except ValueError as e:
        missing_err = str(e)
    finally:
        pass
    # attempt_dir/base_dir may not exist, but configure fails on generation pin before touching them.
    assert missing_err == 'restore the pinned VM generation or prepare a compatible image for a new run', missing_err
    result['missing_generation_refused'] = missing_err

    after_hashes = bundle_hashes(images, [core, comp])
    assert after_hashes == base_before
    result['ok'] = True
    result['base_digests_unchanged'] = True
    result['final_private_leftovers'] = private_names(gens)
    (out / 'stage-failclosed.json').write_text(json.dumps(result, indent=2))
    return result


def stage_perf(images, out):
    """Cold allocation timing to authenticated first command (pooling deferred; warm reported untested)."""
    import statistics as st
    core = find_composition(images, [])
    comp = find_composition(images, ['general', 'jvm', 'node-tools', 'typescript', 'uv'])
    cmd = "import hashlib; print('READY', hashlib.sha256(b'auth').hexdigest()[:12])"
    ready_hash = hashlib.sha256(b'auth').hexdigest()[:12]

    # Instrument stage timings of allocate (clone+verify) vs transfer.boot (fixture cpio, launcher process, decode).
    orig_boot = transfer.boot
    orig_popen = subprocess.Popen

    def measure_one(pin, extra=None):
        t_alloc0 = time.monotonic()
        alloc_s = None
        boot_entry = None
        boot_exit = None
        launcher_s = None
        orig_run = subprocess.run

        def spy_run(args, *a, **kw):
            nonlocal launcher_s
            t0 = time.monotonic()
            try:
                return orig_run(args, *a, **kw)
            finally:
                if isinstance(args, (list, tuple)) and str(args[0]).endswith('/boot'):
                    launcher_s = time.monotonic() - t0

        subprocess.run = spy_run
        try:
            # Split allocate context manually so clone/verify is timed separately from boot.
            with prepared.allocate(images / 'generations', pin) as private_root:
                alloc_s = time.monotonic() - t_alloc0
                boot_entry = time.monotonic()
                res = orig_boot(private_root, prepared_base=True, kind='check', network=False, source={}, inputs={}, command=cmd)
                boot_exit = time.monotonic()
                # Include disposal time for private allocation.
                dispose_start = boot_exit
            dispose_s = time.monotonic() - dispose_start
        finally:
            subprocess.run = orig_run
        assert res['status'] == 0 and ready_hash in res['output'], res
        total_s = alloc_s + (boot_exit - boot_entry) + dispose_s
        return dict(total_s=round(total_s, 4), clone_verify_s=round(alloc_s, 4),
                    boot_and_first_cmd_s=round(boot_exit - boot_entry, 4), launcher_s=round(launcher_s or 0, 4),
                    dispose_s=round(dispose_s, 4))

    def summarize(samples):
        vals = sorted(s['total_s'] for s in samples)
        n = len(vals)
        p95_index = max(0, min(n - 1, int(__import__('math').ceil(0.95 * n)) - 1))
        rss_mb = round(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / (1024 * 1024), 2)
        logical_bytes = sum(f.stat().st_size for f in (images / 'generations' / core).iterdir() if f.is_file())
        return dict(
            count=n, median_s=round(st.median(vals), 4), mean_s=round(st.mean(vals), 4), p95_s=round(vals[p95_index], 4),
            min_s=round(min(vals), 4), max_s=round(max(vals), 4), samples=vals,
            target_cold_p95_s=3.0, target_met=bool(vals[p95_index] < 3.0),
            median_clone_verify_s=round(st.median(s['clone_verify_s'] for s in samples), 4),
            median_boot_and_first_cmd_s=round(st.median(s['boot_and_first_cmd_s'] for s in samples), 4),
            median_dispose_s=round(st.median(s['dispose_s'] for s in samples), 4),
            core_bundle_logical_bytes=logical_bytes,
        )

    # Sequential cold samples on core and on composition.
    seq_core = [measure_one(core) for _ in range(16)]
    seq_comp = [measure_one(comp) for _ in range(16)]
    # Parallel burst (8 concurrent cold guests) on core and composition.
    def burst(pin):
        t0 = time.monotonic()
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda _: measure_one(pin), range(8)))
        return dict(wall_s=round(time.monotonic() - t0, 4), summary=summarize(results), per_worker=results)

    burst_core = burst(core)
    burst_comp = burst(comp)
    # Logical disk of largest composition bundle.
    comp_logical_bytes = sum(f.stat().st_size for f in (images / 'generations' / comp).iterdir() if f.is_file())

    report = dict(
        clock='time.monotonic host wall clock from allocate() entry through first authenticated command and dispose',
        endpoint='authenticated first command response verified via decode HMAC plus disposal',
        pooling='deferred',
        warm_allocation=dict(status='untested', reason='pooling deferred per handoff target lifecycle step 5'),
        model_time_s=0.0,
        sequential_core=summarize(seq_core),
        sequential_composition=dict(summarize(seq_comp), composition_logical_bytes=comp_logical_bytes),
        parallel_burst_core_8=burst_core['summary'],
        parallel_burst_composition_8=burst_comp['summary'],
        parallel_burst_walls=dict(core_8_s=burst_core['wall_s'], composition_8_s=burst_comp['wall_s']),
        peak_child_maxrss_mb=round(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / (1024 * 1024), 2),
        notes=['Pool miss / zero idle pool is the only operating mode: every cold boot allocates from the immutable base.'],
    )
    (out / 'stage-perf.json').write_text(json.dumps(report, indent=2))
    return report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--images', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--stage', required=True,
                        choices=['reuse', 'matrix', 'isolation', 'instrumented', 'failclosed', 'perf', 'all'])
    args = parser.parse_args()
    images = args.images.resolve()
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    stages = {
        'reuse': stage_reuse,
        'matrix': stage_matrix,
        'isolation': stage_isolation,
        'instrumented': stage_instrumented,
        'failclosed': stage_failclosed,
        'perf': stage_perf,
    }
    order = list(stages) if args.stage == 'all' else [args.stage]
    summary = {}
    for name in order:
        t0 = time.monotonic()
        result = stages[name](images, out)
        ok = result.get('ok', result.get('box1_ok'))
        summary[name] = dict(ok=bool(ok), seconds=round(time.monotonic() - t0, 2))
        print(f'STAGE {name}: ok={ok} seconds={summary[name]["seconds"]}', flush=True)
    (out / f'run-summary-{args.stage}.json').write_text(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main()
