"""Content-addressed cache for the compiled, signed macOS boot binary.

The Swift sources, entitlements, toolchain version and target triple define the
key; a hit copies the signed binary without compiling or re-signing. An ad-hoc
signature with entitlements survives a byte copy. PI_WAVE_VM_BOOT_CACHE
overrides the cache directory (tests use a temporary one); the default lives
beside the pinned images, never inside the image directory.
"""
import hashlib
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

TARGET = 'arm64-apple-macosx13.0'
SOURCES = ('OfflineLinux.swift', 'boot/main.swift', 'validation.plist')


def cache_directory():
    override = os.environ.get('PI_WAVE_VM_BOOT_CACHE')
    root = Path(override) if override else Path.home() / '.cache' / 'pi-agent-wave' / 'boot-cache'
    root.mkdir(parents=True, exist_ok=True)
    root.chmod(0o700)
    return root


def boot_key(here):
    digest = hashlib.sha256()
    for name in SOURCES:
        digest.update((here / name).read_bytes())
    digest.update(subprocess.run(['swiftc', '--version'], capture_output=True, check=True).stdout)
    digest.update(TARGET.encode())
    return digest.hexdigest()


def compiled_boot(root, here):
    """Place the signed boot binary at root/'boot', compiling only on a miss."""
    key = boot_key(here)
    cache = cache_directory()
    cached = cache / ('boot-' + key)
    recorded = cache / ('boot-' + key + '.sha256')
    if cached.is_file() and recorded.is_file() \
            and hashlib.sha256(cached.read_bytes()).hexdigest() == recorded.read_text().strip():
        _install(cached, root)
        return
    with tempfile.TemporaryDirectory(prefix='build-', dir=cache) as tmp:
        staging = Path(tmp)
        binary = staging / 'boot'
        subprocess.run(['swiftc', '-module-cache-path', staging / 'modules', '-target', TARGET,
                        here / 'OfflineLinux.swift', here / 'boot/main.swift', '-o', binary], check=True)
        subprocess.run(['codesign', '-f', '-s', '-', '--entitlements', here / 'validation.plist', binary], check=True)
        digest = hashlib.sha256(binary.read_bytes()).hexdigest()
        # Publish atomically; a torn binary/sidecar pair is a miss, never a bad
        # hit. Concurrent misses compile independently and last publish wins.
        os.replace(binary, cached)
        sidecar = staging / 'digest'
        sidecar.write_text(digest + '\n')
        os.replace(sidecar, recorded)
    _install(cached, root)


def _install(cached, root):
    target = root / 'boot'
    shutil.copyfile(cached, target)
    target.chmod(0o700)
