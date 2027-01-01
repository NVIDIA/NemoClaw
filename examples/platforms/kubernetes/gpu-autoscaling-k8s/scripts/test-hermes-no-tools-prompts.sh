#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Super 120B calls web_search and skill_manage on 6b load prompts. Those tools
# fail in an isolated sandbox and Fabric reports hermes_reported_failure with
# no tokens (user-0008 turn 0). GPU-util prompts must tell Hermes not to use
# tools, and failed invokes must include the Hermes stdout, not only output_keys.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

python3 - "${SCRIPT_DIR}/e2e-fabric-load-test.py" <<'PY'
import importlib.util
import sys
from pathlib import Path

path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("e2e_fabric_load_test", path)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)

hermes = mod.load_prompts(agent_kind="hermes", max_tokens=1024)
if not hermes:
    raise SystemExit("hermes GPU-util prompts are empty")
if not all(p.startswith("Do not use tools.") for p in hermes):
    raise SystemExit(f"hermes GPU-util prompts must disable tools, got {hermes!r}")
if any("in detail" in p.lower() or "long summary" in p.lower() for p in hermes):
    raise SystemExit(
        "hermes GPU-util prompts must be bounded; Super 120B at INFLIGHT=4 "
        f"timed out after 300s on unbounded answers, got {hermes!r}"
    )
if not all("eight sentences" in p.lower() for p in hermes):
    raise SystemExit(
        f"hermes GPU-util prompts must ask for eight sentences, got {hermes!r}"
    )

openclaw = mod.load_prompts(agent_kind="openclaw", max_tokens=2048)
if not all(p.startswith("Do not use tools.") for p in openclaw):
    raise SystemExit(f"openclaw prompts must keep the tools prefix, got {openclaw!r}")

reply = {
    "status": "succeeded",
    "result": {
        "status": "failed",
        "error": {"code": "hermes_reported_failure", "stage": "invoke"},
        "output": {
            "adapter_stdout": "Tool web_search returned error: Keyless Exa search failed",
            "response": "",
            "completed": False,
        },
    },
}
detail = mod.invoke_error_detail(reply)
if "hermes_reported_failure" not in detail:
    raise SystemExit(f"missing failure code in {detail!r}")
if "web_search" not in detail:
    raise SystemExit(f"failed invoke must include adapter_stdout, got {detail!r}")
if "output_keys=" in detail:
    raise SystemExit(f"do not replace the Hermes error with output_keys: {detail!r}")
PY

echo "OK: Hermes 6b load prompts disable tools and failed invokes show Hermes stdout"
