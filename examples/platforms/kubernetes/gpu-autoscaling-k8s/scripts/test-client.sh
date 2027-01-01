#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Step 6d client.sh starts OpenClaw first, then Hermes. Default holds are
# 4 and 4 Ready. OPENCLAW_USERS=2 HERMES_USERS=6 holds at 2 and 6.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

[[ -x "${SCRIPT_DIR}/client.sh" ]] || fail "missing executable scripts/client.sh"

unset V1_NAMESPACE GPU_NAMESPACE MIXED_NAME MIXED_UID NEMOCLAW_TARGET_NODE GATEWAY_CONTEXT \
  OLLAMA_NAMESPACE VLLM_NAMESPACE DURATION_SEC MAX_REPLICAS_HOLD_SEC

gpu="$(MIXED_CLIENT_DRY_RUN=1 HPA_METRIC=gpu_utilization "${SCRIPT_DIR}/client.sh")"
[[ "${gpu}" == *"openclaw"* && "${gpu}" == *"hermes"* ]] \
  || fail "GPU util dry-run must start OpenClaw and Hermes"
first="$(printf '%s\n' "${gpu}" | awk 'NR==1 { print $1 }')"
[[ "${first}" == openclaw ]] \
  || fail "6d starts OpenClaw first, then Hermes (got ${first})"
echo "${gpu}" | grep -q 'hermes .*E2E_TARGET_PODS=4' \
  || fail "Hermes holds at 4 Ready, not HPA maxReplicas 8"
echo "${gpu}" | grep -q 'openclaw .*E2E_TARGET_PODS=4' \
  || fail "OpenClaw holds at 4 Ready"
echo "${gpu}" | grep -q 'deepagents' && fail "6d must not start Deep Agents"
echo "${gpu}" | grep -q 'openclaw .*NAMESPACE=nemoclaw-gpu-ollama HPA_NAME=openclaw-ollama' \
  || fail "OpenClaw GPU util HPA in the Ollama release namespace"
echo "${gpu}" | grep -q 'hermes .*NAMESPACE=nemoclaw-gpu-vllm HPA_NAME=hermes-vllm' \
  || fail "Hermes GPU util HPA in the vLLM release namespace"
echo "${gpu}" | grep -q 'V1_NAMESPACE=nemoclaw-v1-gpu-autoscaling-mixed' \
  || fail "6d sandboxes use namespace nemoclaw-v1-gpu-autoscaling-mixed"
echo "${gpu}" | grep -q 'openclaw minReplicas=4 maxReplicas=4' \
  || fail "OpenClaw HPA stays at 4 during the 4+4 hold"
echo "${gpu}" | grep -q 'hermes minReplicas=4 maxReplicas=4' \
  || fail "Hermes HPA stays at 4 during the 4+4 hold so latency does not scale it back to 1"
echo "${gpu}" | grep -q 'DURATION_SEC=900' \
  || fail "6d duration ceiling is 15 minutes so the mixed demo stays in the 10-20 minute range"
echo "${gpu}" | grep -q 'MAX_REPLICAS_HOLD_SEC=180' \
  || fail "6d uses the same 180s Ready hold as 6a and 6b"
echo "${gpu}" | grep -q 'openclaw .*E2E_USERS=4' || fail "OpenClaw uses 4 users"
echo "${gpu}" | grep -q 'hermes .*E2E_USERS=4' || fail "Hermes uses 4 users"
[[ "${gpu}" == *"E2E_USER_OFFSET=0"* && "${gpu}" == *"E2E_USER_OFFSET=4"* ]] \
  || fail "6d sandbox offsets 0 and 4"
echo "${gpu}" | grep -q 'E2E_USER_OFFSET=2' && fail "default 4+4 must not use the 2+6 Hermes offset"

two="$(
  OPENCLAW_USERS=2 HERMES_USERS=6 MIXED_CLIENT_DRY_RUN=1 HPA_METRIC=gpu_utilization \
    "${SCRIPT_DIR}/client.sh"
)"
echo "${two}" | grep -q 'openclaw minReplicas=2 maxReplicas=2' \
  || fail "2+6 OpenClaw HPA stays at 2 during the hold"
echo "${two}" | grep -q 'hermes minReplicas=6 maxReplicas=6' \
  || fail "2+6 Hermes HPA stays at 6 during the hold"
echo "${two}" | grep -q 'openclaw .*E2E_USERS=2' || fail "2+6 OpenClaw uses 2 users"
echo "${two}" | grep -q 'hermes .*E2E_USERS=6' || fail "2+6 Hermes uses 6 users"
echo "${two}" | grep -q 'openclaw .*E2E_TARGET_PODS=2' \
  || fail "2+6 OpenClaw holds at 2 Ready"
echo "${two}" | grep -q 'hermes .*E2E_TARGET_PODS=6' \
  || fail "2+6 Hermes holds at 6 Ready"
[[ "${two}" == *"E2E_USER_OFFSET=0"* && "${two}" == *"E2E_USER_OFFSET=2"* ]] \
  || fail "2+6 sandbox offsets 0 and 2"
echo "${gpu}" | grep -q 'E2E_USER_OFFSET=6' && fail "6d must not use Deep Agents offset 6"
echo "${gpu}" | grep -q 'INFLIGHT=' && fail "GPU util dry-run must omit INFLIGHT"
echo "${gpu}" | grep -q 'openclaw .*MAX_TOKENS=2048' \
  || fail "OpenClaw GPU util MAX_TOKENS=2048"
echo "${gpu}" | grep -q 'hermes .*MAX_TOKENS=2048' \
  || fail "Hermes GPU util MAX_TOKENS=2048 so Super can finish before the 1024-token cap"

lat="$(MIXED_CLIENT_DRY_RUN=1 "${SCRIPT_DIR}/client.sh" latency_avg)"
[[ "${lat}" == *"openclaw"* && "${lat}" == *"hermes"* ]] \
  || fail "latency dry-run must start OpenClaw and Hermes"
echo "${lat}" | grep -q 'deepagents' && fail "latency dry-run must not start Deep Agents"
echo "${lat}" | grep -q 'INFLIGHT=' && fail "latency dry-run must omit INFLIGHT"
echo "${lat}" | grep -q 'MAX_TOKENS=' && fail "latency dry-run must omit MAX_TOKENS"

shared="$(
  GPU_NAMESPACE=nemoclaw-gpu MIXED_CLIENT_DRY_RUN=1 HPA_METRIC=gpu_utilization \
    "${SCRIPT_DIR}/client.sh"
)"
echo "${shared}" | grep -q 'openclaw .*NAMESPACE=nemoclaw-gpu HPA_NAME=openclaw-ollama' \
  || fail "GPU_NAMESPACE must place both HPAs in the shared namespace"
echo "${shared}" | grep -q 'hermes .*NAMESPACE=nemoclaw-gpu HPA_NAME=hermes-vllm' \
  || fail "GPU_NAMESPACE must place Hermes HPA in the shared namespace"

leaked="$(
  NAMESPACE=wrong HPA_NAME=wrong INFLIGHT=99 MAX_TOKENS=9 V1_AGENT_KIND=hermes \
    MIXED_CLIENT_DRY_RUN=1 HPA_METRIC=gpu_utilization "${SCRIPT_DIR}/client.sh"
)"
echo "${leaked}" | grep -q 'NAMESPACE=wrong' && fail "parent NAMESPACE must not leak into 6d clients"
echo "${leaked}" | grep -q 'INFLIGHT=99' && fail "parent INFLIGHT must not replace per-pairing GPU util flags"

echo "OK: one client.sh runs OpenClaw and Hermes for GPU util and latency"
