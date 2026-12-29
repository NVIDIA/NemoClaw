# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Exercise child adoption while the managed native session remains alive."""

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


SESSION = r'''
import json
import os
from pathlib import Path
import sys
import time

directory = Path(sys.argv[1])
native = os.getpid()
middle = os.fork()
if middle == 0:
    short = os.fork()
    if short == 0:
        while not (directory / "release-short").exists():
            time.sleep(0.01)
        os._exit(13)
    live = os.fork()
    if live == 0:
        time.sleep(30)
        os._exit(0)
    (directory / "descendants.tmp").write_text(json.dumps({"native": native, "short": short, "live": live}))
    (directory / "descendants.tmp").rename(directory / "descendants.json")
    os._exit(0)
os.waitpid(middle, 0)
while not (directory / "finish-session").exists():
    time.sleep(0.01)
raise SystemExit(7)
'''


def identity(pid):
    try:
        raw = Path(f"/proc/{pid}/stat").read_text()
    except FileNotFoundError:
        return None
    fields = raw[raw.rindex(")") + 2 :].split()
    return {"pid": pid, "state": fields[0], "ppid": int(fields[1]), "start": int(fields[19])}


def wait_for(predicate, message, seconds=3):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(0.01)
    raise AssertionError(message)


def stop_owned(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=6)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=3)


def main():
    supervisor = Path(sys.argv[1]).resolve()
    sentinel = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    managed = None
    owned = []
    try:
        with tempfile.TemporaryDirectory(prefix="nemoclaw-adopted-reap-") as directory_name:
            directory = Path(directory_name)
            managed = subprocess.Popen(
                [sys.executable, str(supervisor), sys.executable, "-c", SESSION, directory_name],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            receipt = directory / "descendants.json"
            wait_for(receipt.exists, "session did not create its descendants")
            descendants = json.loads(receipt.read_text())
            short, live = descendants["short"], descendants["live"]
            native = identity(descendants["native"])
            assert native and native["ppid"] == managed.pid, "native child identity is missing"
            for pid in (short, live):
                row = wait_for(
                    lambda pid=pid: (row if (row := identity(pid)) and row["ppid"] == managed.pid else None),
                    f"descendant {pid} was not adopted by the session supervisor",
                )
                owned.append(row)
            assert all(row["state"] != "Z" for row in owned), "adopted children exited before the trigger"
            (directory / "release-short").touch()
            wait_for(lambda: identity(short) is None, "adopted child was not reaped while its native session remained alive")
            assert managed.poll() is None, "native session exited before the reap assertion"
            current_native = identity(native["pid"])
            assert current_native and current_native["start"] == native["start"] and current_native["state"] != "Z", "native child exited before the reap assertion"
            remaining = identity(live)
            assert remaining and remaining["start"] == owned[1]["start"] and remaining["state"] != "Z", "live adopted child was terminated"
            assert sentinel.poll() is None, "unrelated process was terminated"
            (directory / "finish-session").touch()
            stdout, stderr = managed.communicate(timeout=8)
            assert managed.returncode == 7, f"native exit status was consumed: {managed.returncode}; {stdout}; {stderr}"
            assert identity(live) is None, "normal exit did not reap the retained live child"
            assert sentinel.poll() is None, "normal exit affected an unrelated process"
            print(json.dumps({"reapedWhileNativeAlive": True, "liveAdoptedChildPreserved": True,
                              "nativeExitCode": managed.returncode, "unrelatedProcessPreserved": True,
                              "normalExitCleanup": True}), flush=True)
    finally:
        if managed is not None:
            stop_owned(managed)
        stop_owned(sentinel)
        for row in owned:
            current = identity(row["pid"])
            if current and current["start"] == row["start"]:
                try:
                    os.kill(row["pid"], signal.SIGTERM)
                except ProcessLookupError:
                    # The tracked child can exit between the identity check and cleanup signal.
                    pass


if __name__ == "__main__":
    main()
