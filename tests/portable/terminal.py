"""Run an installer in an isolated session or a real controlling pseudo-terminal."""
import errno
import os
import pty
import re
import select
import signal
import subprocess
import sys
import time

mode, answer, forge, expected_version, *argv = sys.argv[1:]
if mode == "pipe":
    child = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, start_new_session=True)
    try:
        output, _ = child.communicate(answer.encode(), timeout=45)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        output, _ = child.communicate()
        sys.stdout.buffer.write(output)
        sys.exit("Installer timed out")
    sys.stdout.buffer.write(output)
    sys.exit(child.returncode)

pid, terminal = pty.fork()
if pid == 0:
    os.execvpe(argv[0], argv, os.environ)

output = bytearray()
answered = False
deadline = time.monotonic() + 45
status = None
try:
    while time.monotonic() < deadline:
        readable, _, _ = select.select([terminal], [], [], 0.2)
        if not readable:
            continue
        try:
            data = os.read(terminal, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not data:
            break
        output.extend(data)
        # A prompt is distinguished from informational messages by its response suffix.
        if not answered and re.search(rb"(?i)(?:\[[yn]/[yn]\]|\([yn]/[yn]\)|\[yes/no\])", output):
            if answer != "none":
                version = subprocess.check_output([forge, "--version"], timeout=10).strip()
                if version != expected_version.encode():
                    raise RuntimeError("Portable version is unavailable before the prompt")
                os.write(terminal, b"\x04" if answer == "EOF" else answer.encode() + b"\n")
                answered = True
    while time.monotonic() < deadline:
        done, received = os.waitpid(pid, os.WNOHANG)
        if done:
            status = received
            break
        time.sleep(0.05)
    if status is None:
        raise RuntimeError("Installer timed out")
finally:
    sys.stdout.buffer.write(output)
    os.close(terminal)
    if status is None:
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)

if answer != "none" and not answered:
    sys.exit("Expected installer prompt was absent")
sys.exit(os.waitstatus_to_exitcode(status))
