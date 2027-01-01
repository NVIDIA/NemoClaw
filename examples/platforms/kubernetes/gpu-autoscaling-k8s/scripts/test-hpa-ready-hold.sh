#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Ultra NVFP4 uses 4 GPUs per replica. The load client must keep sending
# until 2 replicas are Ready, hold 180s, then stop new chats. Name that
# count as replicas (not GPUs).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=agent-common.sh
source "${SCRIPT_DIR}/agent-common.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

banner="$(INFERENCE_RUNTIME=vllm INFLIGHT=8 MAX_TOKENS=2048 HPA_METRIC=gpu_utilization \
  agent_common_print_load_banner 3600 60 hermes 2)"
echo "${banner}" | grep -q '2 replica' \
  || fail "banner must stop at the live HPA maxReplicas (2 replicas), got: ${banner}"
echo "${banner}" | grep -Eq '8 GPUs|stop at 8[^0-9]|1 GPU' \
  && fail "banner must not treat replica count as GPU count, got: ${banner}"

python3 - "${SCRIPT_DIR}/e2e-fabric-load-test.py" <<'PY'
import importlib.util
import sys
from pathlib import Path

path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("e2e_fabric_load_test", path)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)

# HPA already asked for 2 pods; replica 2 is still starting. Keep sending.
if mod.hpa_should_stop_new_chats(2, 2, 2, 1):
    raise SystemExit("must keep sending while only 1 replica is Ready")
if mod.hpa_should_stop_new_chats(2, 1, 2, 1):
    raise SystemExit("must keep sending while desired is 2 and Ready is 1")
if not mod.hpa_should_stop_new_chats(2, 2, 2, 2):
    raise SystemExit("2 Ready replicas must start the hold")
if mod.hpa_should_stop_new_chats(0, 0, 2, 0):
    raise SystemExit("0/0 must not look like the replica target")

msg = mod.hpa_hold_load_message(2, 180)
if "2 replica" not in msg:
    raise SystemExit(f"hold line must name 2 replicas, got: {msg}")
if "GPU" in msg:
    raise SystemExit(f"hold line must not call replica count GPUs, got: {msg}")
if "180s" not in msg or "stop" not in msg:
    raise SystemExit(f"hold line must say hold 180s then stop new chats, got: {msg}")

stop, since = mod.should_stop_after_hold(False, 180, None, 1000.0)
if stop or since is not None:
    raise SystemExit("must keep sending before Ready hits the target")
stop, since = mod.should_stop_after_hold(True, 180, None, 1000.0)
if stop:
    raise SystemExit("must keep sending at the first 8 Ready poll")
if since != 1000.0:
    raise SystemExit("must start the 180s hold clock at first 8 Ready")
stop, since = mod.should_stop_after_hold(True, 180, 1000.0, 1179.0)
if stop:
    raise SystemExit("must keep sending until 180s at 8 Ready")
stop, since = mod.should_stop_after_hold(True, 180, 1000.0, 1180.0)
if not stop:
    raise SystemExit("must stop new chats after 180s at 8 Ready")

tick = mod.hpa_poll_tick(
    current=8,
    desired=8,
    ready=8,
    target=8,
    hold_sec=180,
    at_max_since=None,
    now=10.0,
    hold_announced=False,
)
if tick[0]:
    raise SystemExit("must not stop at the first 8 Ready poll")
joined = "\n".join(tick[3])
if "keep sending until duration" in joined:
    raise SystemExit("must not keep sending until duration after 8 Ready")
if "180s" not in joined:
    raise SystemExit(f"first 8 Ready poll must announce the 180s hold, got: {joined}")

tick = mod.hpa_poll_tick(
    current=8,
    desired=8,
    ready=8,
    target=8,
    hold_sec=180,
    at_max_since=10.0,
    now=190.0,
    hold_announced=True,
)
if not tick[0]:
    raise SystemExit("must stop new chats after 180s at 8 Ready")
if "keep sending until duration" in "\n".join(tick[3]):
    raise SystemExit("must not keep sending until duration after the hold")
PY

echo "OK: load holds 180s at Ready then stops new chats"
