"""Run the synthetic Pi TUI fixture on a private pseudo-terminal."""
import errno
import os
import pty
import subprocess
import sys
import termios

master, slave = pty.openpty()
try:
    termios.tcsetwinsize(slave, (40, int(sys.argv[1])))
    with subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave) as child:
        os.close(slave)
        slave = -1
        while True:
            try:
                chunk = os.read(master, 8192)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
        sys.exit(child.wait())
finally:
    os.close(master)
    if slave >= 0:
        os.close(slave)
