#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Hermes 6b Super at INFLIGHT=4 was counted as "timed out after 300s"
# while the invoke was still running. The load client waits until
# fabric-agent-ctl returns (E2E_PROMPT_TIMEOUT_SEC=0) unless a positive
# timeout is set.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=agent-common.sh
source "${SCRIPT_DIR}/agent-common.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

unset E2E_PROMPT_TIMEOUT_SEC || true
agent_common_export_prompt_timeout
[[ "${E2E_PROMPT_TIMEOUT_SEC}" == "0" ]] \
  || fail "Hermes client default prompt timeout must wait until invoke returns (0); got ${E2E_PROMPT_TIMEOUT_SEC}"

E2E_PROMPT_TIMEOUT_SEC=90
agent_common_export_prompt_timeout
[[ "${E2E_PROMPT_TIMEOUT_SEC}" == "90" ]] \
  || fail "explicit E2E_PROMPT_TIMEOUT_SEC must win; got ${E2E_PROMPT_TIMEOUT_SEC}"

unset E2E_PROMPT_TIMEOUT_SEC || true
agent_common_export_prompt_timeout
INFLIGHT=4 agent_common_export_client_inflight
[[ "${E2E_PROMPT_TIMEOUT_SEC}" == "0" ]] \
  || fail "INFLIGHT>1 must not restore a 300s prompt cap; got ${E2E_PROMPT_TIMEOUT_SEC}"

python3 - "${SCRIPT_DIR}/e2e-fabric-load-test.py" <<'PY'
import importlib.util
import os
import sys
from pathlib import Path

path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("e2e_fabric_load_test", path)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)

os.environ.pop("E2E_PROMPT_TIMEOUT_SEC", None)
if mod.prompt_timeout_sec() != 0:
    raise SystemExit(
        f"load client default timeout {mod.prompt_timeout_sec()}s, want 0 "
        "(wait until fabric-agent-ctl returns)"
    )
if mod.prompt_timeout_sec({"E2E_PROMPT_TIMEOUT_SEC": "180"}) != 180:
    raise SystemExit("explicit E2E_PROMPT_TIMEOUT_SEC=180 must be honored")
if mod.prompt_timeout_sec({"E2E_PROMPT_TIMEOUT_SEC": "0"}) != 0:
    raise SystemExit("E2E_PROMPT_TIMEOUT_SEC=0 must stay 0 (no cap)")
PY

echo "OK: Hermes load client waits until fabric-agent-ctl returns"
