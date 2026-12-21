# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Hold canonical Hermes startup while its native snapshot is restored.

The host arms this root-owned gate before an identity-bound OpenShell stop/start.
The restarted entrypoint waits before touching the native home. Only the host
can release it, after archive copy and privileged integrity publication. Failure
never releases the gate, including a later ordinary container restart.
"""

from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time

# /etc is already readable by managed startup and SSH under the sandbox policy.
# Keep maintenance outside the restored home without expanding filesystem grants.
ROOT = Path("/etc/nemoclaw")
STATE = ROOT / "hermes-snapshot-maintenance.json"
SCRIPT = "/usr/local/lib/nemoclaw/hermes-snapshot-maintenance.py"
START = "/usr/local/bin/nemoclaw-start"
PYTHON = "/usr/bin/python3"
PROC = Path("/proc")
ROOT_UID = 0
ROOT_GID = 0
WAIT_SECONDS = 15


def require(condition: bool, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def secure(metadata: os.stat_result, *, directory: bool = False) -> None:
    require(
        (stat.S_ISDIR(metadata.st_mode) if directory else stat.S_ISREG(metadata.st_mode))
        and metadata.st_uid == ROOT_UID
        and metadata.st_gid == ROOT_GID
        and not stat.S_IMODE(metadata.st_mode) & 0o022
        and (directory or metadata.st_nlink == 1),
        "Hermes snapshot maintenance metadata is unsafe",
    )


def read_state() -> dict | None:
    try:
        secure(ROOT.lstat(), directory=True)
        descriptor = os.open(STATE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    try:
        metadata = os.fstat(descriptor)
        secure(metadata)
        require(0 < metadata.st_size <= 4096, "Hermes snapshot maintenance state is invalid")
        value = json.loads(os.read(descriptor, 4097))
    finally:
        os.close(descriptor)
    require(
        isinstance(value, dict)
        and set(value) == {"version", "token", "archive", "previous_init", "restored_init", "phase"}
        and value["version"] == 1
        and value["phase"] in ("held", "published", "released")
        and all(isinstance(value[k], str) and re.fullmatch(r"[a-f0-9]{64}", value[k])
                for k in ("token", "archive"))
        and isinstance(value["previous_init"], str)
        and (value["restored_init"] is None or isinstance(value["restored_init"], str)),
        "Hermes snapshot maintenance state is invalid",
    )
    return value


def write_state(value: dict) -> None:
    secure(ROOT.lstat(), directory=True)
    descriptor, temporary = tempfile.mkstemp(prefix=".snapshot-", dir=ROOT)
    try:
        with os.fdopen(descriptor, "w", encoding="utf8") as stream:
            os.fchmod(stream.fileno(), 0o644)
            json.dump(value, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, STATE)
        directory = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def process(pid: int) -> tuple[int, str, list[str]]:
    directory = PROC / str(pid)
    fields = (directory / "stat").read_text().rsplit(")", 1)[1].split()
    require(fields[0] not in ("Z", "X"), "Hermes startup process is no longer live")
    argv = (directory / "cmdline").read_bytes().rstrip(b"\0").decode().split("\0")
    return int(fields[1]), fields[19], argv


def init_identity() -> str:
    _, started, argv = process(1)
    require(Path(argv[0]).name == "openshell-sandbox", "Hermes restore requires OpenShell PID 1")
    return (PROC / "sys/kernel/random/boot_id").read_text().strip() + ":" + started


def held_process(value: dict) -> None:
    require(value["phase"] in ("held", "published"), "Hermes snapshot maintenance is not held")
    require(init_identity() != value["previous_init"], "Hermes startup has not restarted")
    if value["phase"] == "published":
        require(init_identity() == value["restored_init"], "Hermes published startup changed")
    expected = [PYTHON, "-I", SCRIPT, "hold", value["token"], value["archive"]]
    matches = []
    for directory in PROC.iterdir():
        if not directory.name.isdecimal():
            continue
        try:
            parent, _, argv = process(int(directory.name))
            if argv != expected:
                continue
            grandparent, _, parent_argv = process(parent)
            if (grandparent == 1 and len(parent_argv) >= 2
                    and Path(parent_argv[0]).name == "bash" and parent_argv[1] == START):
                matches.append(int(directory.name))
        except (OSError, ValueError, RuntimeError):
            continue
    require(len(matches) == 1, "Canonical Hermes startup is not waiting at the snapshot gate")


def matching_state(token: str, archive: str) -> dict:
    value = read_state()
    require(value is not None and value["token"] == token and value["archive"] == archive,
            "Hermes snapshot maintenance token or archive changed")
    return value


def startup() -> None:
    value = read_state()
    if value is None or value["phase"] == "released":
        return
    # Expose the exact held token in argv so the privileged host can verify the
    # live child of OpenShell's canonical entrypoint, rather than a stale file.
    os.execv(PYTHON, [PYTHON, "-I", SCRIPT, "hold", value["token"], value["archive"]])


def hold(token: str, archive: str) -> None:
    while True:
        value = matching_state(token, archive)
        if value["phase"] == "released":
            return
        time.sleep(0.1)


def restore(token: str, archive: str, command: str) -> None:
    # This check runs inside the SSH target, not before transport dispatch. A
    # delayed command from an interrupted host cannot copy under a newer token.
    value = matching_state(token, archive)
    require(value["phase"] == "held", "Hermes snapshot copy is no longer authorized")
    os.execv("/bin/bash", ["/bin/bash", "-c", command])


def publish(config_sha: str, env_sha: str) -> None:
    require(all(re.fullmatch(r"[a-f0-9]{64}", digest) for digest in (config_sha, env_sha)),
            "Hermes snapshot integrity digest is invalid")
    result = subprocess.run([
        "/opt/hermes/.venv/bin/python", "-I",
        "/usr/local/lib/nemoclaw/hermes-runtime-config-guard.py", "write-config",
        "--hermes-dir", "/sandbox/.hermes", "--hash-file", "/etc/nemoclaw/hermes.config-hash",
        "--state-file", "/run/nemoclaw/hermes-restart-seal.json",
        "--expected-config-sha256", config_sha, "--restore-snapshot-env-sha256", env_sha,
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=150)
    require(result.returncode == 0, "Hermes snapshot integrity publication failed")


def control(action: str, token: str, archive: str, *digests: str) -> None:
    require(os.geteuid() == ROOT_UID and os.getegid() == ROOT_GID, "Hermes snapshot control requires root")
    require(bool(re.fullmatch(r"[a-f0-9]{64}", token)) and bool(re.fullmatch(r"[a-f0-9]{64}", archive)),
            "Hermes snapshot control identity is invalid")
    secure(ROOT.lstat(), directory=True)
    descriptor = os.open(ROOT / "hermes-snapshot-maintenance.lock",
                         os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        secure(os.fstat(descriptor))
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "arm":
            previous = read_state()
            require(previous is None or previous["phase"] == "released" or previous["archive"] == archive,
                    "A previous Hermes snapshot hold belongs to another archive")
            # Takeover is only for the same archive. The host must stop/start
            # before observing this token held, killing all earlier copy writers.
            write_state({"version": 1, "token": token, "archive": archive,
                         "previous_init": init_identity(), "restored_init": None, "phase": "held"})
            return
        if action == "verify-release":
            value = matching_state(token, archive)
            require(value["phase"] == "released" and value["restored_init"] == init_identity(),
                    "Hermes restored startup generation changed")
            return
        deadline = time.monotonic() + WAIT_SECONDS
        while True:
            value = matching_state(token, archive)
            try:
                held_process(value)
                break
            except RuntimeError:
                if action != "wait" or time.monotonic() >= deadline:
                    raise
                time.sleep(0.1)
        if action == "publish":
            require(value["phase"] == "held", "Hermes snapshot was already published")
            publish(*digests)
            held_process(value)
            write_state({**value, "phase": "published", "restored_init": init_identity()})
        elif action == "release":
            require(value["phase"] == "published", "Hermes snapshot integrity is not published")
            write_state({**value, "phase": "released"})
    finally:
        os.close(descriptor)


def main() -> None:
    args = sys.argv[1:]
    if args == ["capability"]:
        secure(ROOT.lstat(), directory=True)
        secure(Path(SCRIPT).lstat())
        secure(Path(START).lstat())
        init_identity()
        print("hermes-snapshot-maintenance-v1")
    elif args == ["startup"]:
        startup()
    elif len(args) == 3 and args[0] == "hold":
        hold(args[1], args[2])
    elif len(args) == 4 and args[0] == "restore":
        restore(*args[1:])
    elif len(args) == 5 and args[0] == "publish":
        control(*args)
    elif len(args) == 3 and args[0] in ("arm", "wait", "check", "release", "verify-release"):
        control(*args)
    else:
        raise RuntimeError("Invalid Hermes snapshot maintenance command")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired):
        # Neither configuration nor private process arguments belong in logs.
        sys.exit("Hermes snapshot maintenance failed; retain the backup and held target for recovery")
