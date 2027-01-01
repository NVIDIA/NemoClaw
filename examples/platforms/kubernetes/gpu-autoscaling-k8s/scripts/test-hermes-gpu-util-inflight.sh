#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Fabric keeps one native conversation per sandbox. Overlapping invokes
# return session_recovery_required, so the load client always uses one
# live invoke per sandbox. E2E_USERS is GPU concurrency, not INFLIGHT.
# Every pairing holds 180s at maxReplicas so the peak get-hpa dump is 3
# minutes after Ready hits the ceiling.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=agent-common.sh
source "${SCRIPT_DIR}/agent-common.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

assert_one_live_invoke() {
  local agent="${1:?agent}"
  agent_common_export_demo_workload "${agent}"
  agent_common_export_client_inflight
  [[ "${E2E_INFLIGHT_PER_USER}" == "1" ]] \
    || fail "${agent}: live invoke per sandbox must be 1; got ${E2E_INFLIGHT_PER_USER}"
  [[ "${E2E_INFLIGHT_START_PER_USER}" == "1" ]] \
    || fail "${agent}: invoke start cap must be 1; got ${E2E_INFLIGHT_START_PER_USER}"
}

unset INFLIGHT || true
HPA_METRIC=gpu_utilization assert_one_live_invoke hermes

INFLIGHT=2
HPA_METRIC=gpu_utilization assert_one_live_invoke hermes

unset INFLIGHT || true
HPA_METRIC=gpu_utilization assert_one_live_invoke openclaw

INFLIGHT=4
HPA_METRIC=gpu_utilization assert_one_live_invoke openclaw

unset MAX_REPLICAS_HOLD_SEC || true
got="$(HPA_METRIC=gpu_utilization agent_common_resolve_max_replicas_hold_sec hermes)"
[[ "${got}" == "180" ]] \
  || fail "Hermes GPU util default MAX_REPLICAS_HOLD_SEC must be 180; got ${got}"

got="$(HPA_METRIC=gpu_utilization MAX_REPLICAS_HOLD_SEC=180 agent_common_resolve_max_replicas_hold_sec hermes)"
[[ "${got}" == "180" ]] \
  || fail "explicit MAX_REPLICAS_HOLD_SEC=180 must win; got ${got}"

got="$(HPA_METRIC=gpu_utilization MAX_REPLICAS_HOLD_SEC=0 agent_common_resolve_max_replicas_hold_sec hermes)"
[[ "${got}" == "0" ]] \
  || fail "explicit MAX_REPLICAS_HOLD_SEC=0 must win; got ${got}"

got="$(HPA_METRIC=gpu_utilization agent_common_resolve_max_replicas_hold_sec openclaw)"
[[ "${got}" == "180" ]] \
  || fail "OpenClaw GPU util default MAX_REPLICAS_HOLD_SEC must be 180; got ${got}"

unset MAX_REPLICAS_HOLD_SEC || true
got="$(HPA_METRIC=latency_avg agent_common_resolve_max_replicas_hold_sec openclaw)"
[[ "${got}" == "180" ]] \
  || fail "OpenClaw latency default MAX_REPLICAS_HOLD_SEC must be 180; got ${got}"

got="$(HPA_METRIC=latency_avg agent_common_resolve_max_replicas_hold_sec hermes)"
[[ "${got}" == "180" ]] \
  || fail "Hermes latency default MAX_REPLICAS_HOLD_SEC must be 180; got ${got}"

got="$(HPA_METRIC=latency_avg MAX_REPLICAS_HOLD_SEC=0 agent_common_resolve_max_replicas_hold_sec openclaw)"
[[ "${got}" == "0" ]] \
  || fail "explicit MAX_REPLICAS_HOLD_SEC=0 must win on latency; got ${got}"

echo "OK: one live invoke per sandbox; hold is 180s for GPU util and latency"
