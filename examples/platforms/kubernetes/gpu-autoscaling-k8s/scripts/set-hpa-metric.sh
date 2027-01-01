#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Switch the GPU chart's HPA metric between gpu_utilization and latency_avg
# without touching the inference runtime, the sandboxes, or any other value.
#
# Usage:
#   ./scripts/set-hpa-metric.sh gpu_utilization
#   ./scripts/set-hpa-metric.sh latency_avg
#
# Env: NAMESPACE (nemoclaw-gpu), RELEASE (nemoclaw-gpu), GPU_TARGET (40),
# HPA_TARGET_LATENCY_MS (3000).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"
export PATH="${HOME}/.local/bin:${PATH}"

NAMESPACE="${NAMESPACE:-nemoclaw-gpu}"
RELEASE="${RELEASE:-nemoclaw-gpu}"
METRIC="${1:-}"
case "${METRIC}" in
  gpu_utilization | latency_avg) ;;
  *)
    echo "Usage: $0 gpu_utilization|latency_avg" >&2
    exit 2
    ;;
esac

hpa="$(RELEASE="${RELEASE}" CHART_NAME=nemoclaw-gpu hpa_common_metrics_proxy_deployment)"
# Drain leftover climb (50% floor) and resume scale-down so idle is 1 pod
# before the metric switch. Hold 1 replica a few minutes so get-hpa idle
# is not a 2-pod snapshot.
hpa_common_resume_hpa_scale_down "${NAMESPACE}" "${hpa}" \
  || echo "WARNING: could not resume HPA scale-down before idle wait" >&2
hpa_common_set_dcgm_peak_window 15 0 \
  || echo "WARNING: could not set DCGM drain query before idle wait" >&2
idle_wait="${IDLE_POD_WAIT_SEC:-600}"
idle_hold="${IDLE_POD_STABLE_SEC:-180}"
if ! hpa_common_wait_idle_gpu_pods "${NAMESPACE}" "${hpa}" "${idle_wait}" "${idle_hold}"; then
  echo "ERROR: ${NAMESPACE}/${hpa} did not stay at 1 live GPU pod before switching metric" >&2
  exit 1
fi

helm_args=(
  upgrade "${RELEASE}" "${CHART_DIR}"
  --namespace "${NAMESPACE}"
  --reuse-values
  --set "autoscaling.metric=${METRIC}"
  --set "autoscaling.targetGPUUtilizationPercentage=${GPU_TARGET:-40}"
  --set "autoscaling.targetLatencyMilliseconds=${HPA_TARGET_LATENCY_MS:-3000}"
  --wait --timeout 10m
)
# Helm 4 needs --force-conflicts after kubectl patched the HPA. Helm 3 rejects it.
hpa_common_append_helm_force_conflicts helm_args || exit 1
helm "${helm_args[@]}" >/dev/null
if ! hpa_common_wait_idle_gpu_pods "${NAMESPACE}" "${hpa}" "${idle_wait}" "${idle_hold}"; then
  echo "ERROR: ${NAMESPACE}/${hpa} did not stay at 1 live GPU pod after switching metric" >&2
  exit 1
fi

echo "HPA ${NAMESPACE}/${hpa} metric: $(kubectl get hpa "${hpa}" -n "${NAMESPACE}" \
  -o jsonpath='{.spec.metrics[0].pods.metric.name} target={.spec.metrics[0].pods.target.averageValue}')"
