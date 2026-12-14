"""Measure complete prepared offline cycles, not readiness or provider latency."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from math import ceil
from pathlib import Path
import secrets
from statistics import median
import sys
from time import monotonic

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'lib'))
from vm import prepared, transfer


def cycle(directory, pin, queued):
    start = monotonic()
    with prepared.allocate(directory, pin) as root:
        verified = monotonic()
        marker = secrets.token_hex(16)
        command = f'''import os, pathlib, subprocess, time
assert os.getuid() == 65534
pathlib.Path('/scratch/sentinel').touch(exist_ok=False)
pathlib.Path('/scratch/.npm').mkdir(exist_ok=False)
start = time.monotonic()
subprocess.run(['node', '-e', 'console.log("{marker}")'], check=True)
print(time.monotonic() - start)
'''
        result = transfer.boot(root, prepared_base=True, kind='check', command=command, source={}, inputs={})
        stopped = monotonic()
        lines = result['output'].splitlines()
        if result['status'] != 0 or result['tree'] or len(lines) != 2 or lines[0] != marker:
            raise ValueError('guest result mismatch')
    done = monotonic()
    if root.exists():
        raise ValueError('private allocation not reclaimed')
    return dict(queue=start-queued, cloneVerify=verified-start, bootstrapBootCommandStop=stopped-verified,
                guestCommand=float(lines[1]), dispose=done-stopped, total=done-queued)


def summary(samples):
    result = {}
    for key in samples[0]:
        ordered = sorted(row[key] for row in samples)
        result[key] = dict(median=median(ordered), p95=ordered[ceil(.95 * len(ordered)) - 1])
    return result


def measure(images, pin, width, bursts):
    directory = images / 'generations'
    with prepared.allocate(directory, pin) as root:
        size = (root / 'ram.cpio').stat().st_size
    samples = []
    with ThreadPoolExecutor(max_workers=width) as pool:
        for _ in range(bursts):
            jobs = [pool.submit(cycle, directory, pin, monotonic()) for _ in range(width)]
            samples.extend(job.result() for job in jobs)
    with prepared.allocate(directory, pin):  # recheck every published digest after the burst
        pass
    return dict(baseBytes=size, width=width, n=len(samples), seconds=summary(samples), samples=samples)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('images', type=Path)
    parser.add_argument('pin', help='independently trusted prepared digest')
    parser.add_argument('--width', type=int, choices=range(1, 5), default=1)
    parser.add_argument('--bursts', type=int, choices=range(1, 51), default=3)
    args = parser.parse_args()
    print(json.dumps(measure(args.images.resolve(strict=True), args.pin, args.width, args.bursts)))
