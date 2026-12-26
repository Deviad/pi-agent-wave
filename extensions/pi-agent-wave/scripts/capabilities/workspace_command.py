"""Render a command for an offline kind=check boot. Never launch it here."""

from stopped_tree import valid


MAX_PROGRAM_BYTES = 32768
MAX_ARGUMENTS = 256
MAX_TIMEOUT_MS = 20000


def check_program(argv: list[str], cwd: str, timeout_ms: int) -> str:
    if type(timeout_ms) is not int or not 1 <= timeout_ms <= MAX_TIMEOUT_MS:
        raise ValueError('invalid workspace command timeout')
    if type(cwd) is not str or (cwd != '.' and not valid(cwd)):
        raise ValueError('invalid workspace command directory')
    if type(argv) is not list or not 1 <= len(argv) <= MAX_ARGUMENTS:
        raise ValueError('invalid workspace command arguments')
    remaining = MAX_PROGRAM_BYTES
    args = []
    for arg in argv:
        if type(arg) is not str or len(arg) > remaining or not arg.isprintable():
            raise ValueError('invalid workspace command argument')
        remaining -= len(arg.encode())
        if remaining < 0:
            raise ValueError('workspace command too large')
        args.append(arg)
    if not args[0].strip():
        raise ValueError('missing workspace executable')

    # Exclude the workspace and guest PYTHONPATH from the supervisor's imports.
    # The Linux interval timer stays in the waiting parent across fork. On its
    # exit guest PID 1 cleans up all descendants, including detached children.
    program = f'''import sys
sys.path[:] = [p for p in sys.path if p not in ('', '/dependencies', '/pip.whl')]
import os, signal
os.chdir({cwd!r})
signal.signal(signal.SIGALRM, lambda *_: os._exit(124))
signal.setitimer(signal.ITIMER_REAL, {timeout_ms / 1000!r})
pid = os.fork()
if pid == 0:
    os.execvp({args[0]!r}, {args!r})
status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
os._exit(status if status >= 0 else 128 - status)
'''
    if len(program.encode()) > MAX_PROGRAM_BYTES:
        raise ValueError('workspace command too large')
    return program
