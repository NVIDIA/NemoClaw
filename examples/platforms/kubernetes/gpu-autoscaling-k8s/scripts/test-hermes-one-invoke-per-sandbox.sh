#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Hermes keeps one native conversation. Overlapping fabric-agent-ctl invoke
# calls on the same sandbox leave a turn unfinished and then return
# session_recovery_required. The 6b client must run one invoke at a time
# per sandbox so each chat finishes. Distinct sandboxes may overlap.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

python3 - "${SCRIPT_DIR}/e2e-fabric-load-test.py" <<'PY'
import asyncio
import importlib.util
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("e2e_fabric_load_test", path)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)

SANDBOX_A = "nc-ws--user-0000"
SANDBOX_B = "nc-ws--user-0001"
PROMPT = "Do not use tools. In eight sentences, explain Kubernetes HPA."
SUCCEEDED = {
    "status": "succeeded",
    "result": {
        "status": "succeeded",
        "output": {"response": "HPA scales pods from GPU utilization.", "completed": True},
    },
}
OK_STDOUT = json.dumps(SUCCEEDED).encode()


class OverlapKubectl:
    def __init__(self) -> None:
        self.active = 0
        self.max_active = 0

    async def __call__(self, program, *args, **kwargs):
        owner = self

        class Proc:
            returncode = None

            async def communicate(self, payload=None):
                owner.active += 1
                owner.max_active = max(owner.max_active, owner.active)
                await asyncio.sleep(0.05)
                owner.active -= 1
                self.returncode = 0
                return OK_STDOUT, b""

        return Proc()


def prepare(sandboxes: dict[str, str]) -> OverlapKubectl:
    mod.shutil.which = lambda name: "/usr/bin/kubectl" if name == "kubectl" else None
    mod._RUNTIME_IDS = dict(sandboxes)
    mod.SANDBOX_NS = "nemoclaw-v1-gpu-autoscaling"
    mod._SANDBOX_INVOKE_LOCKS.clear()
    script = OverlapKubectl()
    mod.asyncio.create_subprocess_exec = script
    return script


async def two_queries(sandbox_x: str, sandbox_y: str) -> None:
    results = await asyncio.gather(
        mod.send_user_query(sandbox_x, PROMPT, 0),
        mod.send_user_query(sandbox_y, PROMPT, 0),
    )
    for ok, detail in results:
        if not ok:
            raise SystemExit(f"scripted invoke failed: {detail!r}")


script = prepare({SANDBOX_A: "runtime-a", SANDBOX_B: "runtime-b"})
asyncio.run(two_queries(SANDBOX_A, SANDBOX_A))
if script.max_active != 1:
    raise SystemExit(
        "same-sandbox chats must run one fabric-agent-ctl invoke at a time so each "
        f"chat finishes; overlapped {script.max_active} invokes"
    )

script = prepare({SANDBOX_A: "runtime-a", SANDBOX_B: "runtime-b"})
asyncio.run(two_queries(SANDBOX_A, SANDBOX_B))
if script.max_active < 2:
    raise SystemExit(
        "distinct sandboxes must still overlap; "
        f"max concurrent invokes was {script.max_active}"
    )
PY

echo "OK: Hermes load client finishes one chat per sandbox before starting the next"
