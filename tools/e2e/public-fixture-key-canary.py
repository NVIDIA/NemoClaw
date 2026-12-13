#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Check synthetic handoff keys on this canary's disposable GitHub runner."""

from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import stat
import sys
import time


@contextmanager
def frozen_runners(processes, resume_after=95):
    """Keep the runner's GC from unmapping a region during its snapshot."""
    descriptors = [os.pidfd_open(int(process.name)) for process in processes]
    # A separate child resumes these same process identities if the probe dies.
    resume_script = "\n".join([
        "import signal,sys,time", "time.sleep(float(sys.argv[1]))", "for fd in sys.argv[2:]:",
        " try: signal.pidfd_send_signal(int(fd), signal.SIGCONT)",
        " except ProcessLookupError:", "  # An exited runner needs no resume.", "  pass",
    ])
    watchdog = subprocess.Popen(
        [sys.executable, "-c", resume_script,
         str(resume_after), *map(str, descriptors)],
        pass_fds=descriptors, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        for descriptor in descriptors:
            signal.pidfd_send_signal(descriptor, signal.SIGSTOP)
        deadline = time.monotonic() + 2
        while not all(
            task.joinpath("status").read_text().split("State:", 1)[1].lstrip().startswith("T")
            for process in processes for task in process.joinpath("task").iterdir()
        ):
            if time.monotonic() >= deadline:
                raise RuntimeError("runner threads did not stop for the context snapshot")
            time.sleep(0.01)
        yield
    finally:
        for descriptor in descriptors:
            try:
                signal.pidfd_send_signal(descriptor, signal.SIGCONT)
            except ProcessLookupError:
                # An exited runner needs no resume; continue with the other handles.
                pass
        watchdog.terminate()
        watchdog.wait(timeout=3)
        for descriptor in descriptors:
            os.close(descriptor)


class IncompleteSnapshot(RuntimeError):
    """The full runner context could not be verified."""


def kernel_guard_page(process, address):
    """Only Linux pagemap bit 58 proves an inaccessible page holds no data."""
    page_size = os.sysconf("SC_PAGE_SIZE")
    if address % page_size:
        return False
    try:
        with process.joinpath("pagemap").open("rb", buffering=0) as table:
            table.seek(address // page_size * 8)
            entry = table.read(8)
    except OSError as error:
        raise IncompleteSnapshot("kernel guard-page status is unavailable") from error
    if len(entry) != 8:
        raise IncompleteSnapshot("kernel guard-page status is incomplete")
    flags = int.from_bytes(entry, sys.byteorder)
    guarded = bool(flags & (1 << 58))
    # Linux encodes guard markers as swap PTEs, setting both bits 58 and 62.
    # Bit 58 distinguishes the marker from actual swapped data.
    if guarded and flags & (1 << 63):
        raise IncompleteSnapshot("kernel guard-page status conflicts with backed memory")
    return guarded


class KeyScanner:
    """Check overlapping ASCII/UTF-16 keys, including across read boundaries."""

    patterns = (re.compile(rb"(?=([a-f0-9]{64}))"), re.compile(rb"(?=((?:[a-f0-9]\x00){64}))"))

    def __init__(self, forbidden, selected):
        self.forbidden = forbidden
        self.selected = selected
        self.seen_selected = False
        self.tail = b""

    def scan(self, block):
        for index, pattern in enumerate(self.patterns):
            for match in pattern.finditer(self.tail + block):
                value = match.group(1).decode("utf-16-le" if index else "ascii")
                digest = hashlib.sha256(value.encode()).hexdigest()
                if digest in self.forbidden:
                    raise RuntimeError("reusable or sibling synthetic key reached the consumer runner")
                self.seen_selected |= digest == self.selected
        self.tail = (self.tail + block)[-256:]


def main():
    if (
        os.environ.get("GITHUB_ACTIONS") != "true"
        or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted"
        or not Path("/proc/self/maps").exists()
    ):
        raise RuntimeError("fixture key canary requires its disposable GitHub-hosted Linux runner")
    if (
        os.environ["CANARY_CALLER_SHA"] != os.environ["CANARY_WORKFLOW_SHA"]
        or os.environ["CANARY_CALLER_REF"] != os.environ["CANARY_WORKFLOW_REF"]
    ):
        raise RuntimeError("reusable consumer did not retain the caller workflow context")

    directory = Path(os.environ["RUNNER_TEMP"]) / "nemoclaw-public-fixtures"
    identity = directory / "mcp-openclaw" / "identity"
    if identity.read_text() != "CANARY_FORWARDING_IDENTITY_mcp-openclaw":
        raise RuntimeError("selected fixture identity was not restored")
    if stat.S_IMODE(identity.stat().st_mode) != 0o600:
        raise RuntimeError("selected fixture identity is not private")
    if (directory / "mcp-hermes" / "identity").exists():
        raise RuntimeError("sibling fixture identity was restored")

    forbidden = set(json.loads(os.environ["CANARY_FORBIDDEN_DIGESTS"]))
    selected = os.environ["CANARY_SESSION_DIGEST"]
    if len(forbidden) != 2 or any(not re.fullmatch(r"[a-f0-9]{64}", x) for x in [*forbidden, selected]):
        raise RuntimeError("invalid synthetic canary challenges")
    processes = []
    for process in Path("/proc").iterdir():
        if not process.name.isdecimal():
            continue
        try:
            command = (process / "comm").read_text().strip()
        except (FileNotFoundError, ProcessLookupError):
            continue
        if command in {"Runner.Worker", "Runner.Listener"}:
            processes.append(process)
    workers = sum(process.joinpath("comm").read_text().strip() == "Runner.Worker" for process in processes)
    if workers != 1:
        raise RuntimeError("runner context scan requires one worker")
    scanned = 0
    deadline = time.monotonic() + 90
    for attempt in range(2):
        scanner = KeyScanner(forbidden, selected)
        guard_pages = 0
        try:
            with frozen_runners(processes, resume_after=max(1, deadline - time.monotonic() + 5)):
                for process in processes:
                    with (process / "mem").open("rb", buffering=0) as memory:
                        for line in (process / "maps").read_text().splitlines():
                            fields = line.split()
                            if fields[1] != "rw-p":
                                continue
                            start, end = (int(x, 16) for x in fields[0].split("-"))
                            scanner.tail = b""
                            address = start
                            while address < end:
                                if scanned >= 1024 ** 3 or time.monotonic() >= deadline:
                                    raise RuntimeError("runner context scan exceeded its verification budget")
                                memory.seek(address)
                                length = min(1024 * 1024, end - address)
                                if scanned + length > 1024 ** 3:
                                    raise RuntimeError("runner context scan exceeded its verification budget")
                                try:
                                    block = memory.read(length)
                                except OSError as error:
                                    if error.errno != errno.EIO:
                                        raise
                                    if kernel_guard_page(process, address):
                                        scanner.tail = b""
                                        address += os.sysconf("SC_PAGE_SIZE")
                                        guard_pages += 1
                                        continue
                                    raise IncompleteSnapshot(
                                        f"inconclusive runner memory snapshot (regionBytes={end - start}, "
                                        f"offset={address - start}, fileBacked={fields[4] != '0'})"
                                    ) from error
                                scanned += len(block)
                                if len(block) != length:
                                    if not block or not kernel_guard_page(process, address + len(block)):
                                        raise IncompleteSnapshot("inconclusive short runner memory snapshot")
                                    scanner.scan(block)
                                    scanner.tail = b""
                                    address += len(block) + os.sysconf("SC_PAGE_SIZE")
                                    guard_pages += 1
                                    continue
                                scanner.scan(block)
                                address += length
            break
        except IncompleteSnapshot:
            if attempt or time.monotonic() >= deadline or scanned >= 1024 ** 3:
                raise
            # Refresh maps and rerun the positive control; retain total budgets.

    if time.monotonic() >= deadline:
        raise RuntimeError("runner context scan exceeded its verification budget")
    if not scanner.seen_selected:
        raise RuntimeError("runner context scan missed its selected-key positive control")
    print(json.dumps({"selectedIdentity": True, "siblingIdentity": False, "selectedKeyObserved": True,
                      "forbiddenKeysObserved": False, "workerCount": workers, "scannedBytes": scanned,
                      "kernelGuardPagesExcluded": guard_pages}))


if __name__ == "__main__":
    main()
