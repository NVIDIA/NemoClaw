#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# OpenClaw 6a: Fabric maps a truncated Gateway stream to openclaw_invalid_response
# and then stops the runtime, so the next invoke is runtime_unavailable. The
# load client must retry that prompt, and when the runtime is gone it must
# start a new Fabric runtime and complete the original prompt.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

python3 - "${SCRIPT_DIR}/e2e-fabric-load-test.py" <<'PY'
import asyncio
import importlib.util
import json
import os
import sys
from pathlib import Path

path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("e2e_fabric_load_test", path)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)

SANDBOX = "nc-ws--user-0000"
RUNTIME = "runtime-openclaw-1"
NEW_RUNTIME = "runtime-openclaw-2"
PROMPT = "Do not use tools. Explain Kubernetes HPA and GPU autoscaling in detail with examples."
REPLY = "HPA adds inference replicas when GPU utilization stays high."
START_CONFIG = '{"agent":"assistant"}'

INVALID = {
    "status": "succeeded",
    "result": {
        "status": "failed",
        "error": {
            "code": "openclaw_invalid_response",
            "stage": "invoke",
            "message": "OpenClaw Gateway returned an invalid response",
        },
        "output": {},
    },
}
UNAVAILABLE = {
    "status": "succeeded",
    "result": {
        "status": "failed",
        "error": {
            "code": "runtime_unavailable",
            "stage": "invoke",
            "message": "No active Fabric runtime is available.",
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
STOPPED = {
    "status": "succeeded",
    "operation": "stop",
    "result": {},
}
STARTED = {
    "status": "succeeded",
    "result": {"runtime_id": NEW_RUNTIME},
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


def prepare(*, kind: str = "openclaw") -> None:
    os.environ["V1_AGENT_KIND"] = kind
    mod.shutil.which = lambda name: "/usr/bin/kubectl" if name == "kubectl" else None
    mod._RUNTIME_IDS = {SANDBOX: RUNTIME}
    mod._FABRIC_START_CONFIGS = {SANDBOX: START_CONFIG}
    mod.SANDBOX_NS = "nemoclaw-v1-gpu-autoscaling-openclaw"
    mod._SANDBOX_INVOKE_LOCKS.clear()


def ctl_verb(argv: list[str]) -> str:
    for idx, item in enumerate(argv):
        if item.endswith("fabric-agent-ctl") and idx + 1 < len(argv):
            return argv[idx + 1]
    raise SystemExit(f"kubectl exec did not run fabric-agent-ctl: {argv}")


prepare()
script = ScriptedKubectl(
    [json.dumps(INVALID).encode(), json.dumps(SUCCEEDED).encode()]
)
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if not ok or detail != REPLY:
    raise SystemExit(
        "openclaw_invalid_response must retry the original prompt, "
        f"got ok={ok} detail={detail!r}"
    )
if len(script.calls) != 2:
    raise SystemExit(f"invalid_response retries once when the runtime lives, got {len(script.calls)} calls")
if any(ctl_verb(call[0]) == "start" for call in script.calls):
    raise SystemExit("a successful retry must not start a new runtime")
if json.loads(script.calls[1][1] or b"") != PROMPT:
    raise SystemExit("invalid_response retry must resend the original prompt")

prepare()
script = ScriptedKubectl(
    [
        json.dumps(INVALID).encode(),
        json.dumps(UNAVAILABLE).encode(),
        json.dumps(STOPPED).encode(),
        json.dumps(STARTED).encode(),
        json.dumps(SUCCEEDED).encode(),
    ]
)
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if not ok or detail != REPLY:
    raise SystemExit(
        "after invalid_response then runtime_unavailable the client must stop, "
        f"start a runtime, and complete the prompt, got ok={ok} detail={detail!r}"
    )
verbs = [ctl_verb(call[0]) for call in script.calls]
if verbs != ["invoke", "invoke", "stop", "start", "invoke"]:
    raise SystemExit(
        f"recovery order must be invoke, invoke, stop, start, invoke; got {verbs}"
    )
if json.loads(script.calls[3][1] or b"") != json.loads(START_CONFIG):
    raise SystemExit("fabric-agent-ctl start must send the sandbox Fabric config on stdin")
if "--runtime-id" in script.calls[4][0]:
    rid = script.calls[4][0][script.calls[4][0].index("--runtime-id") + 1]
    if rid != NEW_RUNTIME:
        raise SystemExit(f"retry after start must use the new runtime id, got {rid}")
if mod._RUNTIME_IDS[SANDBOX] != NEW_RUNTIME:
    raise SystemExit("in-memory runtime id must update after start")

prepare()
script = ScriptedKubectl(
    [
        json.dumps(UNAVAILABLE).encode(),
        json.dumps(STOPPED).encode(),
        json.dumps(STARTED).encode(),
        json.dumps(SUCCEEDED).encode(),
    ]
)
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if not ok or detail != REPLY:
    raise SystemExit(
        "runtime_unavailable must stop, start a runtime, and complete the prompt, "
        f"got ok={ok} detail={detail!r}"
    )
if [ctl_verb(call[0]) for call in script.calls] != ["invoke", "stop", "start", "invoke"]:
    raise SystemExit("runtime_unavailable recovery is invoke, stop, start, invoke")

IN_USE = {
    "status": "failed",
    "result": None,
    "error": {
        "code": "state_in_use",
        "stage": "start",
        "message": "Another runtime still owns the supplied retained storage.",
    },
}
prepare()
script = ScriptedKubectl(
    [
        json.dumps(UNAVAILABLE).encode(),
        json.dumps(STOPPED).encode(),
        json.dumps(IN_USE).encode(),
        json.dumps(SUCCEEDED).encode(),
    ]
)
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if not ok or detail != REPLY:
    raise SystemExit(
        "when start fails with state_in_use the client must retry the original "
        f"runtime, got ok={ok} detail={detail!r}"
    )
if [ctl_verb(call[0]) for call in script.calls] != ["invoke", "stop", "start", "invoke"]:
    raise SystemExit("state_in_use recovery is invoke, stop, start, original invoke")
if "--runtime-id" in script.calls[3][0]:
    rid = script.calls[3][0][script.calls[3][0].index("--runtime-id") + 1]
    if rid != RUNTIME:
        raise SystemExit(f"state_in_use must retry the original runtime id, got {rid}")

prepare(kind="hermes")
script = ScriptedKubectl([json.dumps(INVALID).encode()])
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if ok:
    raise SystemExit("Hermes must not treat openclaw_invalid_response as success")
if "openclaw_invalid_response" not in detail:
    raise SystemExit(f"Hermes must keep the Fabric error, got {detail!r}")
if any(ctl_verb(call[0]) in ("start", "stop") for call in script.calls):
    raise SystemExit("Hermes must not stop or start a Fabric runtime")
if len(script.calls) != 1:
    raise SystemExit("Hermes openclaw_invalid_response must not retry")

prepare()
script = ScriptedKubectl([json.dumps(TOOL_FAILURE).encode()])
mod.asyncio.create_subprocess_exec = script
ok, detail = asyncio.run(mod.send_user_query(SANDBOX, PROMPT, 0))
if ok:
    raise SystemExit("hermes_reported_failure must stay a failed chat")
if any(ctl_verb(call[0]) == "start" for call in script.calls):
    raise SystemExit("hermes_reported_failure must not start a runtime")
PY

echo "OK: OpenClaw load client retries invalid_response and restarts a dead runtime"
