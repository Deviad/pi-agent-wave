"""Compiler-side comparison only. Never compile untrusted inputs on the supervisor."""
from hashlib import sha256
from importlib.util import MAGIC_NUMBER, cache_from_source
import marshal
from pathlib import PurePosixPath
import struct
import sys


def reproduce(name: str, filename: str, mtime: int, source: bytes,
              cache: str, payload: bytes) -> dict[str, str] | None:
    """Use frozen metadata and bytes, not a worker-supplied filename or timestamp."""
    relative = PurePosixPath(name)
    guest = PurePosixPath(filename)
    if (sys.implementation.name != 'cpython' or not sys.flags.isolated or not sys.flags.no_site
            or sys.pycache_prefix is not None or not guest.is_absolute() or relative.is_absolute()
            or str(relative) != name or str(guest) != filename or '..' in guest.parts
            or '..' in relative.parts or relative.suffix != '.py' or not guest.is_relative_to('/')
            or guest.parts[-len(relative.parts):] != relative.parts or '\\' in filename or '\0' in filename
            or cache != cache_from_source(name, optimization='') or not 0 <= mtime <= 0xffffffff):
        return None
    header = MAGIC_NUMBER + struct.pack('<III', 0, mtime, len(source))
    if not payload.startswith(header):
        return None
    try:
        code = compile(source, filename, 'exec', dont_inherit=True, optimize=0)
        expected = marshal.dumps(code)
    except (SyntaxError, ValueError, OverflowError, RecursionError):
        return None
    if payload[len(header):] != expected:
        return None
    return {'path': cache, 'sha256': sha256(payload).hexdigest(), 'source': name,
            'sourceSha256': sha256(source).hexdigest(), 'reason': 'exact-cpython-timestamp'}
