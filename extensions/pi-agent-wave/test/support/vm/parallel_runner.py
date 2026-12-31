"""Bounded subprocess pool for offline VM test units (stdlib only).

Each unit runs in its own child process group so process-global state (cwd,
mock patches) never leaks between units and timeouts can kill the whole tree.
"""
from concurrent.futures import ThreadPoolExecutor, as_completed
import os
import re
import signal
import subprocess
import tempfile
import threading
import time
from pathlib import Path

DEFAULT_JOBS = 4


def parse_jobs(raw):
    if raw is None:
        return DEFAULT_JOBS
    text = raw.strip()
    if not re.fullmatch(r'[0-9]+', text):
        raise ValueError(f'WAVE_TEST_VM_JOBS must be a positive integer, got {raw!r}')
    value = int(text)
    if value < 1:
        raise ValueError(f'WAVE_TEST_VM_JOBS must be a positive integer, got {raw!r}')
    return value


def _slug(text):
    return re.sub(r'[^A-Za-z0-9_.-]+', '-', text)[:140]


def _run_one(index, unit_id, argv, cwd, env, timeout, logs_root, lock):
    log_path = logs_root / f'{index:03d}-{_slug(unit_id)}.log'
    started = time.monotonic()
    timed_out = False
    with open(log_path, 'wb') as log_file:
        proc = subprocess.Popen(argv, cwd=str(cwd), env=env, stdout=log_file,
                                stderr=subprocess.STDOUT, start_new_session=True)
        try:
            rc = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                rc = proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                rc = proc.wait()
    elapsed = time.monotonic() - started
    text = log_path.read_text(errors='replace')
    lines = text.splitlines()
    tail = '\n'.join(lines[-40:])[-8000:]
    ok = (not timed_out and rc == 0)
    result = {
        'unit_id': unit_id,
        'ok': ok,
        'returncode': rc,
        'timed_out': timed_out,
        'elapsed': elapsed,
        'log_path': str(log_path),
        'tail': tail,
        'command': list(argv),
    }
    label = 'TIMEOUT' if timed_out else ('PASS' if ok else 'FAIL')
    with lock:
        print(f'{label} {unit_id} ({elapsed:.1f}s)', flush=True)
    return result


def run_units(units, jobs, cwd, env, timeout=1800.0, log_dir=None):
    if not isinstance(jobs, int) or jobs < 1:
        raise ValueError(f'jobs must be a positive integer, got {jobs!r}')
    if log_dir is not None:
        logs_root = Path(log_dir)
        logs_root.mkdir(parents=True, exist_ok=True)
    else:
        logs_root = Path(tempfile.mkdtemp(prefix='wave-vm-unit-logs-'))
    lock = threading.Lock()
    ordered = [None] * len(units)
    with lock:
        print(f'Running {len(units)} units with jobs={jobs}; logs: {logs_root}', flush=True)
    pool_start = time.monotonic()
    with ThreadPoolExecutor(max_workers=jobs) as executor:
        futures = {
            executor.submit(_run_one, index, unit_id, argv, cwd, env, timeout, logs_root, lock): index
            for index, (unit_id, argv) in enumerate(units)
        }
        for future in as_completed(futures):
            index = futures[future]
            ordered[index] = future.result()
    with lock:
        failed = [r for r in ordered if not r['ok']]
        print(f'Completed {len(ordered)} units in {time.monotonic() - pool_start:.1f}s: '
              f'{len(ordered) - len(failed)} passed, {len(failed)} failed', flush=True)
        for r in failed:
            print(f'FAILED UNIT {r["unit_id"]} rc={r["returncode"]} timed_out={r["timed_out"]} '
                  f'log={r["log_path"]}\n{r["tail"]}', flush=True)
    return ordered
