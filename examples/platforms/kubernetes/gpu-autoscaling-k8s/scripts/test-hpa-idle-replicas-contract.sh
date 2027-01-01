#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Local contract: idle latency HPA 1/0 is a ready baseline. Leftover load
# (current/desired above 1) is not.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"

hpa_common_replicas_at_want 1 1 1
hpa_common_replicas_at_want 1 0 1
hpa_common_replicas_at_want 1 "" 1
if hpa_common_replicas_at_want 1 2 1; then
  echo "ERROR: leftover 1/2 must not look like idle 1" >&2
  exit 1
fi
if hpa_common_replicas_at_want 5 6 1; then
  echo "ERROR: leftover 5/6 must not look like idle 1" >&2
  exit 1
fi
if hpa_common_replicas_at_want 5 1 1; then
  echo "ERROR: leftover 5/1 must not look like idle 1" >&2
  exit 1
fi
hpa_common_replicas_at_want 8 8 8
if hpa_common_replicas_at_want 8 0 8; then
  echo "ERROR: 8/0 must not look like 8 GPUs" >&2
  exit 1
fi

ready="$(hpa_common_replicas_ready_message ns hpa 1 0)"
[[ "${ready}" == *"desired 0 until the latency metric exists"* ]]
ready="$(hpa_common_replicas_ready_message ns hpa 1 1)"
[[ "${ready}" == *"1 current / 1 desired"* ]]

climb="$(hpa_common_dcgm_metrics_query 90 1)"
drain="$(hpa_common_dcgm_metrics_query 15 0)"
[[ "${climb}" == *"[90s]"* && "${climb}" == *"clamp_min("* && "${climb}" == *"50"* ]] \
  || { echo "ERROR: climb GPU-util query must floor idle pods at 50% over 90s so HPA does not treat them as missing: ${climb}" >&2; exit 1; }
[[ "${climb}" != *"> 0"* ]] \
  || { echo "ERROR: climb GPU-util query must not drop 0% series (HPA treats missing pods as 0% and will not scale up): ${climb}" >&2; exit 1; }
[[ "${drain}" == *"[15s]"* && "${drain}" != *"clamp_min("* && "${drain}" != *"> 0"* ]] \
  || { echo "ERROR: drain GPU-util query must include 0% over 15s: ${drain}" >&2; exit 1; }
adapter="${SCRIPT_DIR}/../monitoring/prometheus-adapter-gpu-values.yaml"
grep -q 'clamp_min(max_over_time(<<.Series>>{<<.LabelMatchers>>}\[90s\]), 50)' "${adapter}" \
  || { echo "ERROR: prometheus-adapter GPU-util climb query must floor idle pods at 50%" >&2; exit 1; }

fake_bin="$(mktemp -d)"
cat >"${fake_bin}/kubectl" <<'EOF'
#!/bin/sh
cat <<'JSON'
{"items":[
  {"metadata":{"name":"openclaw-ollama-abc123"},"status":{"phase":"Running"}},
  {"metadata":{"name":"openclaw-ollama-old","deletionTimestamp":"2026-12-25T00:00:00Z"},"status":{"phase":"Running"}}
]}
JSON
EOF
chmod +x "${fake_bin}/kubectl"
PATH="${fake_bin}:${PATH}"
got="$(hpa_common_count_live_gpu_pods nemoclaw-gpu openclaw-ollama)"
[[ "${got}" == "1" ]] || {
  echo "ERROR: live GPU pod count must be 1 (got ${got}); Terminating pods do not count" >&2
  exit 1
}
rm -rf "${fake_bin}"

echo "OK: idle HPA 1/0 is a ready baseline; leftover 5/6 is not"

fake_idle="$(mktemp -d)"
cat >"${fake_idle}/kubectl" <<'EOF'
#!/bin/sh
if printf '%s' "$*" | grep -q jsonpath; then
  printf '%s' 1
  exit 0
fi
if printf '%s' "$*" | grep -q 'get pods'; then
  cat <<'JSON'
{"items":[{"metadata":{"name":"openclaw-ollama-abc123"},"status":{"phase":"Running"}}]}
JSON
  exit 0
fi
echo "unexpected kubectl $*" >&2
exit 1
EOF
chmod +x "${fake_idle}/kubectl"
PATH="${fake_idle}:${PATH}"
export E2E_CLIENT_QUIET_HPA=1
start="${SECONDS}"
hpa_common_wait_idle_gpu_pods nemoclaw-gpu openclaw-ollama 8 2
elapsed=$((SECONDS - start))
unset E2E_CLIENT_QUIET_HPA
rm -rf "${fake_idle}"
if (( elapsed < 2 )); then
  echo "ERROR: idle wait must stay at 1 GPU pod for a few minutes before switching metric (got ${elapsed}s with stable_sec=2)" >&2
  exit 1
fi
echo "OK: idle wait holds 1 GPU pod for the requested stable window"

# Helm 3 must not receive --force-conflicts. The version check has to succeed
# before a caller deletes the HPA.
fake_bin="$(mktemp -d)"
trap 'rm -rf "${fake_bin}"' EXIT
cat >"${fake_bin}/helm" <<'EOF'
#!/bin/sh
printf '%s\n' "${FAKE_HELM_VERSION}"
EOF
chmod +x "${fake_bin}/helm"
PATH="${fake_bin}:${PATH}"

helm3_args=()
FAKE_HELM_VERSION=v3.19.0 hpa_common_append_helm_force_conflicts helm3_args
[[ "${#helm3_args[@]}" -eq 0 ]]

helm4_args=(upgrade)
FAKE_HELM_VERSION=v4.3.0 hpa_common_append_helm_force_conflicts helm4_args
[[ "${helm4_args[0]}" == "upgrade" && "${helm4_args[1]}" == "--force-conflicts" ]]

unreadable_args=(upgrade)
if FAKE_HELM_VERSION=not-a-version hpa_common_append_helm_force_conflicts unreadable_args; then
  echo "ERROR: unreadable helm version must fail before the caller changes the cluster" >&2
  exit 1
fi
[[ "${#unreadable_args[@]}" -eq 1 && "${unreadable_args[0]}" == "upgrade" ]]

echo "OK: Helm 3 omits --force-conflicts; Helm 4 adds it; an unreadable version changes nothing"
