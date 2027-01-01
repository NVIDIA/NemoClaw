#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# After an unfinished Hermes turn, Fabric returns session_recovery_required on
# every later --input invoke. The 6b load client must acknowledge recovery and
# complete the original prompt instead of counting that turn as an error. One
# acknowledge is not always enough; keep acknowledging until --input succeeds.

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

SANDBOX = "nc-ws--user-0000"
RUNTIME = "runtime-hermes-1"
PROMPT = "Do not use tools. In eight sentences, explain Kubernetes HPA."
REPLY = "HPA scales pods from GPU utilization."

RECOVERY_REQUIRED = {
    "status": "succeeded",
    "result": {
        "status": "failed",
        "error": {
            "code": "session_recovery_required",
            "stage": "invoke",
            "message": "session recovery required",
        },
        "output": {},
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
    mod.SANDBOX_NS = "nemoclaw-v1-gpu-autoscaling"
    mod._SANDBOX_INVOKE_LOCKS.clear()


def invoke_flags(argv: list[str]) -> tuple[str, str]:
    if "--request" in argv:
        return "--request", argv[argv.index("--request") + 1]
    if "--input" in argv:
        return "--input", argv[argv.index("--input") + 1]
    raise SystemExit(f"invoke used neither --input nor --request: {argv}")


CONTINUE_OK = {
    "status": "succeeded",
    "result": {
        "status": "succeeded",
        "output": {"response": "Continuing.", "completed": True},
    },
}

prepare()
script = ScriptedKubectl(
    [
        json.dumps(RECOVERY_REQUIRED).encode(),
        json.dumps(CONTINUE_OK).encode(),
        json.dumps(SUCCEEDED).encode(),
    ]
)
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if not ok:
    raise SystemExit(
        "session_recovery_required must recover and complete the original prompt, "
        f"got failure {detail!r}"
    )
if detail != REPLY:
    raise SystemExit(f"recovered invoke must return the original prompt reply, got {detail!r}")
if len(script.calls) != 3:
    raise SystemExit(
        "recovery is --input, then --request Continue. with acknowledge_recovery, "
        f"then --input for the original prompt, got {len(script.calls)} calls"
    )
first_flag, _ = invoke_flags(script.calls[0][0])
second_flag, _ = invoke_flags(script.calls[1][0])
third_flag, _ = invoke_flags(script.calls[2][0])
if first_flag != "--input":
    raise SystemExit(f"first invoke must use --input, got {first_flag}")
if second_flag != "--request":
    raise SystemExit(f"acknowledge_recovery must use --request, got {second_flag}")
if third_flag != "--input":
    raise SystemExit(f"after recovery, the original prompt must use --input, got {third_flag}")
recovery_body = json.loads(script.calls[1][1] or b"")
if recovery_body.get("input") != "Continue.":
    raise SystemExit(f"acknowledge_recovery must send Continue., got {recovery_body!r}")
if recovery_body.get("acknowledge_recovery") is not True:
    raise SystemExit(f"recovery request must set acknowledge_recovery, got {recovery_body!r}")
if json.loads(script.calls[2][1] or b"") != PROMPT:
    raise SystemExit("after Continue., the original prompt must go on --input")

prepare()
script = ScriptedKubectl(
    [
        json.dumps(RECOVERY_REQUIRED).encode(),
        json.dumps(RECOVERY_REQUIRED).encode(),
        json.dumps(CONTINUE_OK).encode(),
        json.dumps(SUCCEEDED).encode(),
    ]
)
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if not ok:
    raise SystemExit(
        "a second session_recovery_required on acknowledge_recovery must keep "
        f"recovering until the original prompt succeeds, got failure {detail!r}"
    )
if detail != REPLY:
    raise SystemExit(f"retried recovery must return the original prompt reply, got {detail!r}")
if len(script.calls) != 4:
    raise SystemExit(
        "recovery that stays required must ack again, then send --input, "
        f"got {len(script.calls)} calls"
    )
flags = [invoke_flags(call[0])[0] for call in script.calls]
if flags != ["--input", "--request", "--request", "--input"]:
    raise SystemExit(f"retried recovery flags must be input, request, request, input, got {flags}")
if json.loads(script.calls[3][1] or b"") != PROMPT:
    raise SystemExit("after a second Continue., the original prompt must go on --input")

prepare()
script = ScriptedKubectl([json.dumps(SUCCEEDED).encode()])
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if not ok or detail != REPLY:
    raise SystemExit(f"successful --input must not recover, got ok={ok} detail={detail!r}")
if len(script.calls) != 1 or invoke_flags(script.calls[0][0])[0] != "--input":
    raise SystemExit("successful invoke must be a single --input call")

prepare()
script = ScriptedKubectl([json.dumps(TOOL_FAILURE).encode()])
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if ok:
    raise SystemExit("hermes_reported_failure must stay a failed chat")
if "hermes_reported_failure" not in detail:
    raise SystemExit(f"non-recovery failures must keep their code, got {detail!r}")
if len(script.calls) != 1:
    raise SystemExit("hermes_reported_failure must not send acknowledge_recovery")
PY

echo "OK: Hermes load client acknowledges session_recovery_required and completes the prompt"
