#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Check synthetic handoff keys on this canary's disposable GitHub runner."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time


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
    patterns = (re.compile(rb"[a-f0-9]{64}"), re.compile(rb"(?:[a-f0-9]\x00){64}"))
    seen_selected = False
    workers = 0
    scanned = 0
    deadline = time.monotonic() + 90
    for process in Path("/proc").iterdir():
        if not process.name.isdecimal():
            continue
        try:
            command = (process / "comm").read_text().strip()
        except (FileNotFoundError, ProcessLookupError):
            continue
        if command not in {"Runner.Worker", "Runner.Listener"}:
            continue
        workers += command == "Runner.Worker"
        with (process / "mem").open("rb", buffering=0) as memory:
            for line in (process / "maps").read_text().splitlines():
                fields = line.split()
                if fields[1] != "rw-p":
                    continue
                start, end = (int(x, 16) for x in fields[0].split("-"))
                tail = b""
                for address in range(start, end, 1024 * 1024):
                    if scanned >= 1024 ** 3 or time.monotonic() >= deadline:
                        raise RuntimeError("runner context scan exceeded its verification budget")
                    memory.seek(address)
                    length = min(1024 * 1024, end - address)
                    block = memory.read(length)
                    if len(block) != length:
                        raise RuntimeError("runner context snapshot was incomplete")
                    scanned += len(block)
                    for index, pattern in enumerate(patterns):
                        for match in pattern.finditer(tail + block):
                            value = match.group().decode("utf-16-le" if index else "ascii")
                            digest = hashlib.sha256(value.encode()).hexdigest()
                            if digest in forbidden:
                                raise RuntimeError("reusable or sibling synthetic key reached the consumer runner")
                            seen_selected |= digest == selected
                    tail = block[-256:]
    if workers != 1 or not seen_selected:
        raise RuntimeError("runner context scan missed its selected-key positive control")
    print(json.dumps({"selectedIdentity": True, "siblingIdentity": False, "selectedKeyObserved": True,
                      "forbiddenKeysObserved": False, "workerCount": workers, "scannedBytes": scanned}))


if __name__ == "__main__":
    main()
