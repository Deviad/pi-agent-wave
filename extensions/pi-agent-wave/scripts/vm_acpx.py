"""Pin every ACPX invocation, including close and cancel, to the private broker."""
import os
import sys

if __name__ == '__main__':
    executable, broker, agent, *args = sys.argv[1:]
    if agent not in ('pi', 'claude', 'codex') or args.count(agent) != 1 or '--agent' in args:
        raise SystemExit('unexpected VM adapter arguments')
    position = args.index(agent)
    args[position:position + 1] = ['prompt'] if '--file' in args else []
    os.execv(executable, [executable, '--agent', broker, *args])
