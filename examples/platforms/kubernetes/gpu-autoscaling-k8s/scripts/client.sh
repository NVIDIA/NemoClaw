#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Step 6d load client. Caps each HPA at the sandbox count, starts
# OpenClaw then Hermes so both send while replicas climb, and waits
# until each pairing has that many Ready replicas. Extra Ready pods
# above the sandbox count stay idle: isolated sandboxes run one live
# invoke each. GPU utilization and latency use this same script.
# Per-pairing wrappers remain for 6a/6b/6c.
#
#   ./scripts/client.sh gpu_utilization
#   ./scripts/client.sh latency_avg
#   ./scripts/client.sh
#
# A metric argument switches both GPU-chart HPAs first so the two
# pairings are not mixed. With no argument, both HPAs must already
# share one metric.
#
# Env: NEMOCLAW_V1_STATE_DIR (default .local/gpu-autoscaling-mixed),
# V1_NAMESPACE (default nemoclaw-v1-gpu-autoscaling-mixed),
# GPU_NAMESPACE (optional; both HPAs in one namespace), OLLAMA_NAMESPACE,
# VLLM_NAMESPACE, OPENCLAW_USERS (default 4), HERMES_USERS (default 4),
# E2E_OUTPUT_DIR, DURATION_SEC (default 900), MAX_REPLICAS_HOLD_SEC
# (default 180).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RECIPE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

NAMED_METRIC=""
if (($# >= 1)); then
  case "${1}" in
    gpu_utilization | latency_avg)
      NAMED_METRIC="${1}"
      shift
      ;;
    *)
      echo "Usage: $0 [gpu_utilization|latency_avg]" >&2
      exit 2
      ;;
  esac
fi
(($# == 0)) || fail "unexpected arguments: $*"

# Pairing-specific flags must not inherit a leftover single-client run.
unset NAMESPACE RELEASE HPA_NAME V1_AGENT_KIND INFERENCE_RUNTIME INFLIGHT MAX_TOKENS E2E_USERS

export NEMOCLAW_V1_STATE_DIR="${NEMOCLAW_V1_STATE_DIR:-${RECIPE_DIR}/.local/gpu-autoscaling-mixed}"
export V1_NAMESPACE="${V1_NAMESPACE:-nemoclaw-v1-gpu-autoscaling-mixed}"
OLLAMA_RELEASE="${OLLAMA_RELEASE:-nemoclaw-gpu-ollama}"
VLLM_RELEASE="${VLLM_RELEASE:-nemoclaw-gpu-vllm}"
if [[ -n "${GPU_NAMESPACE:-}" ]]; then
  OLLAMA_NAMESPACE="${GPU_NAMESPACE}"
  VLLM_NAMESPACE="${GPU_NAMESPACE}"
else
  OLLAMA_NAMESPACE="${OLLAMA_NAMESPACE:-${OLLAMA_RELEASE}}"
  VLLM_NAMESPACE="${VLLM_NAMESPACE:-${VLLM_RELEASE}}"
fi
OPENCLAW_USERS="${OPENCLAW_USERS:-4}"
HERMES_USERS="${HERMES_USERS:-4}"
[[ "${OPENCLAW_USERS}" =~ ^[1-9][0-9]*$ ]] || fail "OPENCLAW_USERS must be a positive integer"
[[ "${HERMES_USERS}" =~ ^[1-9][0-9]*$ ]] || fail "HERMES_USERS must be a positive integer"
# Four users each, same 180s Ready hold as 6a/6b. About half of those
# exclusive chat counts, in a 10-20 minute demo. DURATION_SEC is the
# send ceiling while replicas climb, not extra time at 4 Ready.
export DURATION_SEC="${DURATION_SEC:-900}"
export MAX_REPLICAS_HOLD_SEC="${MAX_REPLICAS_HOLD_SEC:-180}"
OUT_ROOT="${E2E_OUTPUT_DIR:-${RECIPE_DIR}/e2e-results/mixed}"

hpa_mode() {
  local hpa="${1:?hpa}"
  local namespace="${2:?namespace}"
  kubectl get hpa "${hpa}" -n "${namespace}" \
    -o jsonpath='{.metadata.annotations.nemoclaw\.ai/hpa-mode}' \
    2>/dev/null || true
}

METRIC="${NAMED_METRIC:-${HPA_METRIC:-}}"
if [[ -z "${NAMED_METRIC}" ]]; then
  if [[ -n "${MIXED_CLIENT_DRY_RUN:-}" ]]; then
    [[ -n "${METRIC}" ]] || fail "set HPA_METRIC or pass gpu_utilization|latency_avg"
  else
    command -v kubectl >/dev/null 2>&1 || fail "missing command: kubectl"
    ollama_mode="$(hpa_mode openclaw-ollama "${OLLAMA_NAMESPACE}")"
    vllm_mode="$(hpa_mode hermes-vllm "${VLLM_NAMESPACE}")"
    [[ -n "${ollama_mode}" && "${ollama_mode}" == "${vllm_mode}" ]] \
      || fail "OpenClaw and Hermes HPAs must use the same metric (got ${ollama_mode:-missing}, ${vllm_mode:-missing}). Pass gpu_utilization or latency_avg."
    if [[ -n "${METRIC}" && "${METRIC}" != "${ollama_mode}" ]]; then
      fail "HPA_METRIC=${METRIC} but live HPAs are ${ollama_mode}"
    fi
    METRIC="${ollama_mode}"
  fi
fi
case "${METRIC}" in
  gpu_utilization | latency_avg) ;;
  *) fail "unsupported HPA metric ${METRIC}" ;;
esac
export HPA_METRIC="${METRIC}"

if [[ -n "${NAMED_METRIC}" && -z "${MIXED_CLIENT_DRY_RUN:-}" && "${SWITCH_HPA_METRIC:-1}" != "0" ]]; then
  NAMESPACE="${OLLAMA_NAMESPACE}" RELEASE="${OLLAMA_RELEASE}" INFERENCE_RUNTIME=ollama \
    "${SCRIPT_DIR}/set-hpa-metric.sh" "${METRIC}"
  NAMESPACE="${VLLM_NAMESPACE}" RELEASE="${VLLM_RELEASE}" INFERENCE_RUNTIME=vllm \
    "${SCRIPT_DIR}/set-hpa-metric.sh" "${METRIC}"
  if [[ -n "${E2E_OUTPUT_DIR:-}" ]]; then
    dest="${E2E_OUTPUT_DIR}/hpa-idle.txt"
    "${SCRIPT_DIR}/get-hpa.sh" -n "${OLLAMA_NAMESPACE}" >"${dest}" 2>&1 || true
  fi
fi

pids=()

run_pairing() {
  local kind="${1:?kind}"
  shift
  local -a env_pairs=("$@")
  if [[ -n "${MIXED_CLIENT_DRY_RUN:-}" ]]; then
    printf '%s' "${kind}"
    local pair
    for pair in "${env_pairs[@]}"; do
      printf ' %s' "${pair}"
    done
    printf '\n'
    return 0
  fi
  env "${env_pairs[@]}" "${SCRIPT_DIR}/client-${kind}.sh" \
    > >(sed -u "s/^/[${kind}] /") 2>&1 &
  pids+=("$!")
}

shared=(
  "NEMOCLAW_V1_STATE_DIR=${NEMOCLAW_V1_STATE_DIR}"
  "V1_NAMESPACE=${V1_NAMESPACE}"
  "HPA_METRIC=${METRIC}"
)

start_one() {
  local kind="${1:?kind}"
  local ns="${2:?namespace}"
  local hpa="${3:?hpa}"
  local offset="${4:?offset}"
  local users="${5:?users}"
  local -a extra=()
  if [[ "${METRIC}" == gpu_utilization ]]; then
    extra=(MAX_TOKENS=2048)
  fi
  run_pairing "${kind}" \
    "${shared[@]}" \
    "NAMESPACE=${ns}" \
    "HPA_NAME=${hpa}" \
    "E2E_USERS=${users}" \
    "E2E_USER_OFFSET=${offset}" \
    "E2E_TARGET_PODS=${users}" \
    "E2E_OUTPUT_DIR=${OUT_ROOT}/${kind}" \
    "${extra[@]+"${extra[@]}"}"
}

wait_deploy_ready() {
  local ns="${1:?namespace}"
  local deploy="${2:?deploy}"
  local want="${3:?ready}"
  local timeout_sec="${4:-900}"
  local deadline=$((SECONDS + timeout_sec))
  local ready=0
  echo "Waiting for ${ns}/${deploy} ${want} Ready (up to ${timeout_sec}s)"
  while ((SECONDS < deadline)); do
    ready="$(kubectl get deploy "${deploy}" -n "${ns}" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)"
    [[ "${ready}" =~ ^[0-9]+$ ]] || ready=0
    if ((ready >= want)); then
      echo "${ns}/${deploy} Ready replicas ${ready}"
      return 0
    fi
    sleep 5
  done
  echo "WARNING: ${ns}/${deploy} Ready ${ready:-?} after ${timeout_sec}s (want ${want})" >&2
  return 1
}

patch_hpa_replicas() {
  local ns="${1:?namespace}"
  local hpa="${2:?hpa}"
  local field="${3:?field}"
  local value="${4:?value}"
  echo "Patch HPA ${ns}/${hpa} ${field}=${value}"
  kubectl patch hpa "${hpa}" -n "${ns}" --type merge \
    -p "{\"spec\":{\"${field}\":${value}}}"
}

restore_mixed_hpa_bounds() {
  local spec='{"spec":{"minReplicas":1,"maxReplicas":8}}'
  kubectl patch hpa hermes-vllm -n "${VLLM_NAMESPACE}" --type merge -p "${spec}" >/dev/null 2>&1 || true
  kubectl patch hpa openclaw-ollama -n "${OLLAMA_NAMESPACE}" --type merge -p "${spec}" >/dev/null 2>&1 || true
}

ensure_ready() {
  local ns="${1:?namespace}"
  local deploy="${2:?deploy}"
  local want="${3:?ready}"
  local timeout_sec="${4:-900}"
  local fill_sec="${5:-300}"
  if ! wait_deploy_ready "${ns}" "${deploy}" "${want}" "${timeout_sec}"; then
    echo "HPA ${ns}/${deploy} did not reach ${want} Ready; setting minReplicas=${want}"
    patch_hpa_replicas "${ns}" "${deploy}" minReplicas "${want}" || true
    wait_deploy_ready "${ns}" "${deploy}" "${want}" "${fill_sec}" || true
  fi
  # Floor at the sandbox count so a latency HPA under 3000 ms does not
  # scale this pairing back to 1 while the other pairing is still filling.
  patch_hpa_replicas "${ns}" "${deploy}" minReplicas "${want}" || true
}

wait_all_gpus_busy() {
  local want="${1:-8}"
  local timeout_sec="${2:-600}"
  local deadline=$((SECONDS + timeout_sec))
  local tmp peak
  tmp="$(mktemp)"
  peak="${E2E_OUTPUT_DIR:-}/hpa-peak.txt"
  echo "Waiting for ${want} GPUs with UTIL above zero (up to ${timeout_sec}s)"
  while ((SECONDS < deadline)); do
    "${SCRIPT_DIR}/get-hpa.sh" -n "${OLLAMA_NAMESPACE}" >"${tmp}" 2>&1 || true
    if [[ -n "${E2E_OUTPUT_DIR:-}" ]]; then
      python3 "${SCRIPT_DIR}/keep-peak-hpa-dump.py" "${peak}" "${tmp}" \
        --min-busy "${want}" || true
    fi
    if python3 "${SCRIPT_DIR}/keep-peak-hpa-dump.py" --min-busy "${want}" \
      --all-busy-ok "${tmp}"; then
      echo "All ${want} GPUs have UTIL above zero"
      rm -f "${tmp}"
      return 0
    fi
    sleep 2
  done
  echo "WARNING: did not observe ${want} GPUs with UTIL above zero after ${timeout_sec}s" >&2
  rm -f "${tmp}"
  return 1
}

if [[ -n "${MIXED_CLIENT_DRY_RUN:-}" ]]; then
  echo "openclaw minReplicas=${OPENCLAW_USERS} maxReplicas=${OPENCLAW_USERS}"
  echo "hermes minReplicas=${HERMES_USERS} maxReplicas=${HERMES_USERS}"
  echo "DURATION_SEC=${DURATION_SEC} MAX_REPLICAS_HOLD_SEC=${MAX_REPLICAS_HOLD_SEC}"
else
  trap restore_mixed_hpa_bounds EXIT
  # Cap both HPAs at the sandbox counts so neither pairing can steal GPUs.
  # Start both clients before waiting so eight chats overlap while replicas
  # climb. EXIT restores minReplicas=1 maxReplicas=8 after the chats stop.
  patch_hpa_replicas "${VLLM_NAMESPACE}" hermes-vllm maxReplicas "${HERMES_USERS}" || true
  patch_hpa_replicas "${OLLAMA_NAMESPACE}" openclaw-ollama maxReplicas "${OPENCLAW_USERS}" || true
fi
start_one openclaw "${OLLAMA_NAMESPACE}" openclaw-ollama 0 "${OPENCLAW_USERS}"
start_one hermes "${VLLM_NAMESPACE}" hermes-vllm "${OPENCLAW_USERS}" "${HERMES_USERS}"
if [[ -z "${MIXED_CLIENT_DRY_RUN:-}" ]]; then
  # Poll for an all-busy dump while both clients send and replicas climb.
  wait_all_gpus_busy "${PEAK_DUMP_MIN_BUSY:-8}" "${MIXED_ALL_BUSY_WAIT_SEC:-600}" &
  busy_pid=$!
  ensure_ready "${OLLAMA_NAMESPACE}" openclaw-ollama "${OPENCLAW_USERS}" \
    "${MIXED_OPENCLAW_READY_WAIT_SEC:-300}" "${MIXED_OPENCLAW_FILL_WAIT_SEC:-180}"
  ensure_ready "${VLLM_NAMESPACE}" hermes-vllm "${HERMES_USERS}" \
    "${MIXED_HERMES_READY_WAIT_SEC:-600}" "${MIXED_HERMES_FILL_WAIT_SEC:-180}"
  wait "${busy_pid}" || true
fi

if [[ -n "${MIXED_CLIENT_DRY_RUN:-}" ]]; then
  exit 0
fi

status=0
for pid in "${pids[@]}"; do
  wait "${pid}" || status=1
done
exit "${status}"
