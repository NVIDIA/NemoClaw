# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Exercise a remote deadline and a separate service's cooperative cancellation."""

import json
import os
from pathlib import Path
import pty
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time

NATIVE = r'''
import os, signal, socket, sys, time
from pathlib import Path
root = Path(sys.argv[1])
def cancel(_signal, _frame):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.connect(str(root / "abort.sock"))
        connection.sendall(b"owned-run")
        assert connection.recv(32) == b"stopped"
    (root / "cancelled").write_text("TERM")
    raise SystemExit(143)
signal.signal(signal.SIGTERM, cancel)
signal.signal(signal.SIGALRM, lambda *_: os._exit(99))
signal.alarm(10)
if sys.argv[2] == "tty":
    (root / "input").write_text(input())
(root / "ready").touch()
while True:
    time.sleep(0.02)
'''


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)


def main():
    prefix = json.loads(sys.argv[1])
    mode = sys.argv[2]
    # These processes belong to the service and the test, not to the timed
    # command's process group. Only the matching abort may stop the delegate.
    delegate = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"], start_new_session=True)
    # A concurrent exec has its own later deadline. Cancelling the first exec
    # must not terminate this independent command or its deadline guard.
    sentinel_prefix = [*prefix[:-1], "9s"]
    sentinel = subprocess.Popen([*sentinel_prefix, sys.executable, "-c", "import time; time.sleep(10)"], start_new_session=True)
    managed = None
    pid = None
    master = None
    status = None
    try:
        with tempfile.TemporaryDirectory(prefix="nc-deadline-") as directory:
            root = Path(directory)
            with socket.socket(socket.AF_UNIX) as server:
                server.bind(str(root / "abort.sock"))
                server.listen(1)
                command = [*prefix, sys.executable, "-c", NATIVE, directory, mode]
                started = time.monotonic()
                if mode == "tty":
                    pid, master = pty.fork()
                    if pid == 0:
                        os.execv(command[0], command)
                    os.write(master, b"interactive input\n")
                else:
                    managed = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                deadline = started + 6
                aborted = False
                terminal_output = bytearray()
                disconnected = False
                while time.monotonic() < deadline:
                    if mode == "disconnected" and not disconnected and (root / "ready").exists():
                        managed.stdout.close()
                        managed.stderr.close()
                        disconnected = True
                    readers = [server] if master is None else [server, master]
                    ready, _, _ = select.select(readers, [], [], 0.02)
                    if master is not None and master in ready:
                        try:
                            terminal_output.extend(os.read(master, 4096))
                        except OSError:
                            pass
                        assert len(terminal_output) < 65536, "unexpected terminal output overflow"
                    if server in ready:
                        with server.accept()[0] as connection:
                            connection.settimeout(1)
                            assert connection.recv(32) == b"owned-run"
                            delegate.terminate()
                            delegate.wait(timeout=1)
                            aborted = True
                            connection.sendall(b"stopped")
                    if managed is not None:
                        status = managed.poll()
                    else:
                        waited, raw = os.waitpid(pid, os.WNOHANG)
                        if waited:
                            status = os.waitstatus_to_exitcode(raw)
                            pid = None
                    if status is not None:
                        break
                assert status == 124, f"guard exit: {status}; terminal: {terminal_output!r}"
                assert aborted and delegate.poll() is not None
                assert (root / "cancelled").read_text() == "TERM"
                assert sentinel.poll() is None, "unrelated process was terminated"
                assert mode != "disconnected" or disconnected
                assert mode != "tty" or (root / "input").read_text() == "interactive input"
                print(json.dumps({"mode": mode, "status": status, "delegatedWorkStopped": aborted, "sentinelPreserved": True, "elapsedSeconds": time.monotonic() - started}))
    finally:
        if managed is not None:
            stop(managed)
        if pid is not None:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        if master is not None:
            os.close(master)
        stop(delegate)
        stop(sentinel)


if __name__ == "__main__":
    main()
