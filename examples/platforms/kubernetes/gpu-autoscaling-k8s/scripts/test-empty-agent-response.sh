#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Deep Agents 6c counted one error when Fabric returned succeeded with an
# empty or incomplete reply. The load client must retry that prompt once
# instead of recording the empty turn as a failed chat.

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

SANDBOX = "nc-ws--user-0009"
RUNTIME = "runtime-deepagents-1"
PROMPT = "Explain Kubernetes HPA and GPU autoscaling in detail with examples."
REPLY = "HPA adds inference replicas when GPU utilization stays high."

EMPTY = {
    "status": "succeeded",
    "result": {
        "status": "succeeded",
        "output": {"response": "", "completed": False},
    },
}
SUCCEEDED = {
    "status": "succeeded",
    "result": {
        "status": "succeeded",
        "output": {"response": REPLY, "completed": True},
    },
}
TOOL_FAILURE = {
    "status": "succeeded",
    "result": {
        "status": "failed",
        "error": {"code": "hermes_reported_failure", "stage": "invoke"},
        "output": {"adapter_stdout": "Tool web_search returned error", "completed": False},
    },
}


class ScriptedKubectl:
    def __init__(self, replies: list[bytes]) -> None:
        self.replies = list(replies)
        self.calls: list[tuple[list[str], bytes | None]] = []

    async def __call__(self, program, *args, **kwargs):
        argv = [program, *args]
        owner = self

        class Proc:
            returncode = None

            async def communicate(self, payload=None):
                owner.calls.append((argv, payload))
                if not owner.replies:
                    raise AssertionError(f"unexpected kubectl exec: {argv}")
                self.returncode = 0
                return owner.replies.pop(0), b""

        return Proc()


def prepare() -> None:
    mod.shutil.which = lambda name: "/usr/bin/kubectl" if name == "kubectl" else None
    mod._RUNTIME_IDS = {SANDBOX: RUNTIME}
    mod.SANDBOX_NS = "nemoclaw-v1-gpu-autoscaling-dagent"
    mod._SANDBOX_INVOKE_LOCKS.clear()


prepare()
script = ScriptedKubectl([json.dumps(EMPTY).encode(), json.dumps(SUCCEEDED).encode()])
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if not ok:
    raise SystemExit(
        "empty or incomplete agent response must retry the original prompt, "
        f"got failure {detail!r}"
    )
if detail != REPLY:
    raise SystemExit(f"retry must return the model reply, got {detail!r}")
if len(script.calls) != 2:
    raise SystemExit(f"empty reply retries once, got {len(script.calls)} calls")
if "--request" in script.calls[1][0]:
    raise SystemExit("empty-reply retry must keep --input, not acknowledge_recovery")

prepare()
script = ScriptedKubectl([json.dumps(TOOL_FAILURE).encode()])
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if ok:
    raise SystemExit("hermes_reported_failure must stay a failed chat")
if len(script.calls) != 1:
    raise SystemExit("non-empty failures must not retry")
PY

echo "OK: load client retries an empty agent response once and completes the prompt"
