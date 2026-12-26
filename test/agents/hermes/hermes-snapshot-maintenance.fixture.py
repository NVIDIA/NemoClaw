# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Local filesystem/process fixture for the image-owned snapshot gate."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

SOURCE = Path(sys.argv[1])
CASE = sys.argv[2]
spec = importlib.util.spec_from_file_location("gate", SOURCE)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)
TOKEN = "a" * 64
ARCHIVE = "b" * 64
NEW_TOKEN = "c" * 64


def configure(root):
    gate.ROOT = root / "control"
    gate.STATE = gate.ROOT / "state.json"
    gate.PROC = root / "proc"
    gate.ROOT_UID = os.geteuid()
    gate.ROOT_GID = os.getegid()
    gate.WAIT_SECONDS = 0


def process(pid, ppid, start, argv):
    directory = gate.PROC / str(pid)
    directory.mkdir(parents=True, exist_ok=True)
    fields = ["S", str(ppid)] + ["0"] * 17 + [str(start)]
    (directory / "stat").write_text(f"{pid} (name) " + " ".join(fields))
    (directory / "cmdline").write_bytes(b"\0".join(x.encode() for x in argv) + b"\0")


def restart(token=TOKEN):
    process(1, 0, 200, ["/opt/openshell/bin/openshell-sandbox"])
    process(38, 1, 201, ["bash", gate.START])
    process(41, 38, 202, [gate.PYTHON, "-I", gate.SCRIPT, "hold", token, ARCHIVE])


def denied(call):
    try:
        call()
    except (RuntimeError, OSError):
        return True
    return False


if CASE == "hold-child":
    root = Path(sys.argv[3])
    configure(root)
    gate.hold(TOKEN, ARCHIVE)
    (root / "gateway-wrote").write_text("fresh gateway")
    (root / "dashboard-wrote").write_text("fresh dashboard")
    sys.exit(0)

with tempfile.TemporaryDirectory() as temporary:
    root = Path(temporary)
    configure(root)
    gate.ROOT.mkdir()
    (gate.PROC / "sys/kernel/random").mkdir(parents=True)
    (gate.PROC / "sys/kernel/random/boot_id").write_text("fixture-boot")
    process(1, 0, 100, ["/opt/openshell/bin/openshell-sandbox"])
    if CASE == "no-hold":
        # Neither ordinary root nor managed non-root startup needs /proc access
        # in the absence of an active restore. No lifecycle/transport is changed.
        gate.init_identity = lambda: (_ for _ in ()).throw(RuntimeError("not OpenShell"))
        gate.startup()
        print(json.dumps({"unchanged": list(gate.ROOT.iterdir()) == []}))
        sys.exit(0)
    gate.control("arm", TOKEN, ARCHIVE)
    if CASE == "before-restart":
        print(json.dumps({"denied": denied(lambda: gate.control("wait", TOKEN, ARCHIVE)),
                          "phase": gate.read_state()["phase"]}))
        sys.exit(0)
    restart()
    gate.control("check", TOKEN, ARCHIVE)
    if CASE == "held-writers":
        child = subprocess.Popen([sys.executable, "-I", __file__, str(SOURCE), "hold-child", str(root)])
        try:
            time.sleep(0.15)
            blocked = child.poll() is None and not (root / "gateway-wrote").exists() and not (root / "dashboard-wrote").exists()
            (root / "archive-copied").write_text("complete")
            gate.publish = lambda *args: (root / "integrity-published").write_text("complete")
            gate.control("publish", TOKEN, ARCHIVE, "d" * 64, "e" * 64)
            still_blocked = child.poll() is None
            gate.control("release", TOKEN, ARCHIVE)
            child.wait(timeout=5)
            print(json.dumps({"blocked": blocked, "heldThroughPublication": still_blocked,
                              "exit": child.returncode, "writers": (root / "gateway-wrote").exists() and (root / "dashboard-wrote").exists(),
                              "phase": gate.read_state()["phase"]}))
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=5)
    elif CASE == "stale-token":
        gate.control("arm", NEW_TOKEN, ARCHIVE)
        executions = []
        gate.os.execv = lambda *args: executions.append("copy")
        gate.publish = lambda *args: executions.append("publish")
        rejected = [denied(lambda: gate.restore(TOKEN, ARCHIVE, "copy")),
                    denied(lambda: gate.control("publish", TOKEN, ARCHIVE, "d" * 64, "e" * 64)),
                    denied(lambda: gate.control("release", TOKEN, ARCHIVE)),
                    denied(lambda: gate.control("check", NEW_TOKEN, ARCHIVE))]
        # The same-archive takeover cannot authorize mutation until a new PID1
        # generation is observed with its canonical token-bound startup child.
        process(1, 0, 300, ["/opt/openshell/bin/openshell-sandbox"])
        process(41, 38, 302, [gate.PYTHON, "-I", gate.SCRIPT, "hold", NEW_TOKEN, ARCHIVE])
        gate.control("check", NEW_TOKEN, ARCHIVE)
        gate.restore(NEW_TOKEN, ARCHIVE, "copy")
        print(json.dumps({"rejected": rejected, "executions": executions, "token": gate.read_state()["token"]}))
    elif CASE == "published-retry":
        gate.publish = lambda *args: None
        gate.control("publish", TOKEN, ARCHIVE, "d" * 64, "e" * 64)
        original = gate.STATE.read_bytes()
        wrong_archive_denied = denied(lambda: gate.control("arm", NEW_TOKEN, "d" * 64))
        unchanged = gate.STATE.read_bytes() == original
        gate.control("arm", NEW_TOKEN, ARCHIVE)
        executions = []
        gate.os.execv = lambda *args: executions.append("copy")
        gate.publish = lambda *args: executions.append("publish")
        stale_denied = [denied(lambda: gate.restore(TOKEN, ARCHIVE, "copy")),
                        denied(lambda: gate.control("publish", TOKEN, ARCHIVE, "d" * 64, "e" * 64)),
                        denied(lambda: gate.control("release", TOKEN, ARCHIVE))]
        before_restart_denied = [denied(lambda: gate.control("check", NEW_TOKEN, ARCHIVE)),
                                denied(lambda: gate.control("publish", NEW_TOKEN, ARCHIVE, "d" * 64, "e" * 64)),
                                denied(lambda: gate.control("release", NEW_TOKEN, ARCHIVE))]
        process(1, 0, 300, ["/opt/openshell/bin/openshell-sandbox"])
        process(38, 1, 301, ["bash", gate.START])
        process(41, 38, 302, [gate.PYTHON, "-I", gate.SCRIPT, "hold", NEW_TOKEN, ARCHIVE])
        gate.control("check", NEW_TOKEN, ARCHIVE)
        gate.restore(NEW_TOKEN, ARCHIVE, "copy")
        gate.control("publish", NEW_TOKEN, ARCHIVE, "d" * 64, "e" * 64)
        gate.control("release", NEW_TOKEN, ARCHIVE)
        gate.control("verify-release", NEW_TOKEN, ARCHIVE)
        print(json.dumps({"wrongArchiveDenied": wrong_archive_denied, "unchanged": unchanged,
                          "staleDenied": stale_denied, "beforeRestartDenied": before_restart_denied,
                          "executions": executions, "phase": gate.read_state()["phase"],
                          "token": gate.read_state()["token"]}))
    elif CASE == "wrong-archive":
        original = gate.STATE.read_bytes()
        print(json.dumps({"denied": denied(lambda: gate.control("arm", NEW_TOKEN, "d" * 64)),
                          "unchanged": gate.STATE.read_bytes() == original}))
    elif CASE == "publication-failure":
        gate.publish = lambda *args: (_ for _ in ()).throw(RuntimeError("guard failed"))
        failed = denied(lambda: gate.control("publish", TOKEN, ARCHIVE, "d" * 64, "e" * 64))
        print(json.dumps({"failed": failed, "releaseDenied": denied(lambda: gate.control("release", TOKEN, ARCHIVE)), "phase": gate.read_state()["phase"]}))
    elif CASE == "released-generation":
        gate.publish = lambda *args: None
        gate.control("publish", TOKEN, ARCHIVE, "d" * 64, "e" * 64)
        gate.control("release", TOKEN, ARCHIVE)
        gate.control("verify-release", TOKEN, ARCHIVE)
        process(1, 0, 300, ["/opt/openshell/bin/openshell-sandbox"])
        restarted = denied(lambda: gate.control("verify-release", TOKEN, ARCHIVE))
        gate.control("arm", NEW_TOKEN, ARCHIVE)
        stale = denied(lambda: gate.control("verify-release", TOKEN, ARCHIVE))
        print(json.dumps({"restartRejected": restarted, "newAttemptRejected": stale}))
    elif CASE == "published-generation":
        gate.publish = lambda *args: None
        gate.control("publish", TOKEN, ARCHIVE, "d" * 64, "e" * 64)
        original = gate.STATE.read_bytes()
        # The canonical holder still has the same token, but it belongs to a
        # different startup from the one whose archive was published.
        process(1, 0, 300, ["/opt/openshell/bin/openshell-sandbox"])
        process(38, 1, 301, ["bash", gate.START])
        process(41, 38, 302, [gate.PYTHON, "-I", gate.SCRIPT, "hold", TOKEN, ARCHIVE])
        rejected = denied(lambda: gate.control("release", TOKEN, ARCHIVE))
        print(json.dumps({"releaseRejected": rejected,
                          "unchanged": gate.STATE.read_bytes() == original,
                          "phase": gate.read_state()["phase"]}))
    elif CASE == "changed-parent":
        process(38, 99, 201, ["bash", gate.START])
        print(json.dumps({"denied": denied(lambda: gate.control("check", TOKEN, ARCHIVE)), "phase": gate.read_state()["phase"]}))
    elif CASE == "dead-gate":
        (gate.PROC / "41/cmdline").write_bytes(b"other\0")
        print(json.dumps({"denied": denied(lambda: gate.control("release", TOKEN, ARCHIVE)), "phase": gate.read_state()["phase"]}))
    elif CASE == "unsafe-state":
        original = gate.STATE.read_bytes()
        gate.STATE.unlink()
        outside = root / "outside"
        outside.write_bytes(original)
        gate.STATE.symlink_to(outside)
        print(json.dumps({"denied": denied(lambda: gate.control("arm", NEW_TOKEN, ARCHIVE)),
                          "unchanged": outside.read_bytes() == original}))
    elif CASE == "startup-token":
        executions = []
        gate.os.execv = lambda *args: executions.append(args)
        gate.startup()
        print(json.dumps({"arguments": executions[0][1], "phase": gate.read_state()["phase"]}))
    else:
        raise RuntimeError("Unknown fixture")
