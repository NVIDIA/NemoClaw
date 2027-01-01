#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# End-user client for Hermes + vLLM. One simulated user per sandbox (1:1).
#
# HPA load client. Each prompt is fabric-agent-ctl invoke inside the sandbox via
# kubectl exec. That is a development-profile bypass: it skips gateway auth on
# the prompt hop. Official operator invoke is scripts/invoke.sh after oidc.
#
# Apply a deployment with at least E2E_USERS sandboxes first:
#   E2E_USERS=10 ./scripts/render-sandboxes.sh hermes-vllm > .local/hermes-vllm-10.yaml
#   nemoclaw apply --non-interactive --state-dir .local/gpu-autoscaling .local/hermes-vllm-10.yaml
#
# One live Fabric invoke per sandbox. E2E_USERS is GPU concurrency.
# GPU util takes MAX_TOKENS on the client (default 2048). Latency omits
# it. Hold at maxReplicas is MAX_REPLICAS_HOLD_SEC (default 180). That 3
# minute hold is only for this short demo. You do not need it in
# practice.
# Super 120B hit finish_reason=length at 1024; GPU util default is 2048.
#   MAX_TOKENS=2048 E2E_USERS=10 MAX_REPLICAS_HOLD_SEC=180 ./scripts/client-hermes.sh
#   E2E_USERS=10 ./scripts/client-hermes.sh
# The DGX prints the HPA with ./scripts/get-hpa.sh -w.
# This client does not set maxReplicas and does not print the HPA.
#
# Env: NEMOCLAW_V1_STATE_DIR (default .local/gpu-autoscaling), V1_NAMESPACE,
# E2E_OUTPUT_DIR, DURATION_SEC, E2E_PROMPT_TIMEOUT_SEC (default 0: wait until
# fabric-agent-ctl returns).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RECIPE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=agent-common.sh
source "${SCRIPT_DIR}/agent-common.sh"
# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

export PATH="${HOME}/.local/bin:${PATH}"
export E2E_USERS="${E2E_USERS:-10}"
export E2E_USER_OFFSET="${E2E_USER_OFFSET:-0}"
export V1_NAMESPACE="${V1_NAMESPACE:-nemoclaw-v1-gpu-autoscaling}"
export NEMOCLAW_V1_STATE_DIR="${NEMOCLAW_V1_STATE_DIR:-${RECIPE_DIR}/.local/gpu-autoscaling}"
if resolved="$(agent_common_resolve_state_dir "${NEMOCLAW_V1_STATE_DIR}")"; then
  export NEMOCLAW_V1_STATE_DIR="${resolved}"
fi
# hermes (default) or deepagents. client-deepagents.sh sets it.
export V1_AGENT_KIND="${V1_AGENT_KIND:-hermes}"
AGENT_KIND="${V1_AGENT_KIND}"
INFERENCE_RUNTIME="${INFERENCE_RUNTIME:-$(agent_common_default_inference_runtime "${AGENT_KIND}")}"
export INFERENCE_RUNTIME
agent_common_validate_inference_runtime "${INFERENCE_RUNTIME}"
INFERENCE_MODEL="$(agent_common_resolve_inference_model "${INFERENCE_RUNTIME}")"
export INFERENCE_MODEL
export NAMESPACE="${NAMESPACE:-nemoclaw-gpu}"
export HPA_NAME="${HPA_NAME:-$(hpa_common_metrics_proxy_deployment)}"
export DURATION_SEC="${DURATION_SEC:-900}"
agent_common_export_prompt_timeout
agent_common_export_demo_workload "${AGENT_KIND}"
agent_common_export_client_tokens "${AGENT_KIND}"
agent_common_export_client_inflight
# Seconds at maxReplicas before this client stops new chats. Default 180
# (3 minutes) is only for this short demo. You do not need this hold in
# practice. Override: MAX_REPLICAS_HOLD_SEC=60. Explicit 0 skips the hold.
MAX_REPLICAS_HOLD_SEC="$(agent_common_resolve_max_replicas_hold_sec "${AGENT_KIND}")"
export MAX_REPLICAS_HOLD_SEC
export SCALE_DOWN_WAIT_LOOPS="${SCALE_DOWN_WAIT_LOOPS:-40}"
export E2E_OUTPUT_DIR="${E2E_OUTPUT_DIR:-${RECIPE_DIR}/e2e-results/${AGENT_KIND}}"

command -v kubectl >/dev/null 2>&1 || fail "missing command: kubectl"
command -v python3 >/dev/null 2>&1 || fail "missing command: python3"
command -v jq >/dev/null 2>&1 || fail "missing command: jq"
[[ "${E2E_USERS}" =~ ^[1-9][0-9]*$ ]] || fail "E2E_USERS must be a positive integer"
[[ "${E2E_USER_OFFSET}" =~ ^[0-9]+$ ]] || fail "E2E_USER_OFFSET must be a non-negative integer"
[[ -f "${NEMOCLAW_V1_STATE_DIR}/terraform.tfstate" ]] \
  || fail "missing ${NEMOCLAW_V1_STATE_DIR}/terraform.tfstate. Apply the v1 YAML first."

# Pod name is <workspace>--<sandbox>, and the state's workspace already starts with nc-.
workspace="$(jq -r '[.resources[] | select(.type == "fabric_agent") | .instances[].attributes.sandbox.workspace] | first // empty' \
  "${NEMOCLAW_V1_STATE_DIR}/terraform.tfstate")"
[[ -n "${workspace}" ]] || fail "no fabric_agent sandbox in ${NEMOCLAW_V1_STATE_DIR}/terraform.tfstate"
export SANDBOX_PREFIX="${workspace}--user-"

hpa_common_require_live_runtime "${NAMESPACE}" "${HPA_NAME}" "${INFERENCE_RUNTIME}" \
  || fail "the GPU chart is not serving ${INFERENCE_RUNTIME}"

hpa_max="$(kubectl get hpa "${HPA_NAME}" -n "${NAMESPACE}" -o jsonpath='{.spec.maxReplicas}' 2>/dev/null || true)"
[[ "${hpa_max}" =~ ^[1-9][0-9]*$ ]] || fail "HPA ${NAMESPACE}/${HPA_NAME} has no maxReplicas. Set the ceiling on the DGX with install-hpa.sh."
target_pods="${E2E_TARGET_PODS:-${hpa_max}}"
[[ "${target_pods}" =~ ^[1-9][0-9]*$ ]] || fail "E2E_TARGET_PODS must be a positive integer"

echo "Client: $(agent_common_pairing_label "${AGENT_KIND}" "${INFERENCE_RUNTIME}"). ${E2E_USERS} end users → sandboxes ${E2E_USER_OFFSET} through $((E2E_USER_OFFSET + E2E_USERS - 1)) (1:1)."
echo "one live invoke per sandbox  max_tokens: ${MAX_TOKENS}  HPA maxReplicas: ${hpa_max}"
agent_common_print_load_banner "${DURATION_SEC}" "${MAX_REPLICAS_HOLD_SEC}" "${AGENT_KIND}" "${target_pods}"

unhealthy=0
for ((i = E2E_USER_OFFSET; i < E2E_USER_OFFSET + E2E_USERS; i += 1)); do
  name="$(printf '%s%04d' "${SANDBOX_PREFIX}" "${i}")"
  phase="$(kubectl get pod "${name}" -n "${V1_NAMESPACE}" -o jsonpath='{.status.phase}' 2>/dev/null || true)"
  ready="$(kubectl get pod "${name}" -n "${V1_NAMESPACE}" -o jsonpath='{.status.containerStatuses[0].ready}' 2>/dev/null || true)"
  if [[ "${phase}" == "Running" && "${ready}" == "true" ]]; then
    echo "  user ${i} → ${name}: Ready"
  else
    echo "ERROR: sandbox ${name} is not Ready (phase=${phase:-missing} ready=${ready:-missing}). Apply a YAML with ${E2E_USERS} sandboxes first." >&2
    unhealthy=1
  fi
done
((unhealthy == 0)) || fail "client will not send chats until every sandbox pod is Ready"

# Fabric OpenClaw hangs llama3.2:3b on ask_user unless tools are denied at
# start. Pairing YAML sets agent.tools.enabled: []. Do not rewrite
# tools.deny after the gateway is up: that changes requester authority
# and the runtime becomes unavailable. timeoutSeconds and an empty
# utilityModel do not.
if [[ "${AGENT_KIND}" == "openclaw" ]]; then
  echo "Confirm OpenClaw tools were pinned at start on ${E2E_USERS} sandboxes."
  for ((i = E2E_USER_OFFSET; i < E2E_USER_OFFSET + E2E_USERS; i += 1)); do
    name="$(printf '%s%04d' "${SANDBOX_PREFIX}" "${i}")"
    if ! kubectl exec -i -n "${V1_NAMESPACE}" "${name}" -c agent -- python3 - \
      <"${SCRIPT_DIR}/pin-openclaw-tools.py"
    then
      fail "OpenClaw tools were not pinned at start on ${name}"
    fi
    if ! kubectl exec -i -n "${V1_NAMESPACE}" "${name}" -c agent -- python3 - \
      <"${SCRIPT_DIR}/pin-openclaw-load.py"
    then
      fail "OpenClaw load settings were not applied on ${name}"
    fi
  done
  echo "Wait for OpenClaw to reload timeout and recap settings before chats."
  sleep 8
fi

# Hermes default max_tokens is often 1024. Super 120B hit finish_reason=length
# and a repetition loop at that cap. Pin the GPU-util MAX_TOKENS (2048).
# If a Fabric runtime.timeout_seconds file exists, raise it so a queued
# turn can finish. This Hermes image has none; do not warn.
if [[ "${AGENT_KIND}" == "hermes" ]]; then
  echo "Pin Hermes model.max_tokens=${MAX_TOKENS} on ${E2E_USERS} sandboxes."
  for ((i = E2E_USER_OFFSET; i < E2E_USER_OFFSET + E2E_USERS; i += 1)); do
    name="$(printf '%s%04d' "${SANDBOX_PREFIX}" "${i}")"
    if ! kubectl exec -i -n "${V1_NAMESPACE}" "${name}" -c agent -- \
      env PIN_MAX_TOKENS="${MAX_TOKENS}" PIN_TIMEOUT_SECONDS=3600 \
      PIN_MODEL="${INFERENCE_MODEL}" python3 - <<'PY'
import json
import os
import pathlib
import sys

max_tokens = int(os.environ["PIN_MAX_TOKENS"])
timeout_seconds = int(os.environ["PIN_TIMEOUT_SECONDS"])
pin_model = os.environ.get("PIN_MODEL", "").strip()
if max_tokens < 8:
    print("PIN_MAX_TOKENS must be >= 8", file=sys.stderr)
    raise SystemExit(1)
if timeout_seconds < 1:
    print("PIN_TIMEOUT_SECONDS must be >= 1", file=sys.stderr)
    raise SystemExit(1)
path = pathlib.Path("/sandbox/artifacts/.fabric/state/nvidia.fabric.hermes/assistant/config.yaml")
cfg = json.loads(path.read_text())
model = cfg.setdefault("model", {})
if not isinstance(model, dict):
    print("missing Hermes model config", file=sys.stderr)
    raise SystemExit(1)
model["max_tokens"] = max_tokens
if pin_model:
    model["default"] = pin_model
path.write_text(json.dumps(cfg, indent=2) + "\n")
if pin_model:
    print(f"pinned {path} max_tokens={max_tokens} default={pin_model}")
else:
    print(f"pinned {path} max_tokens={max_tokens}")
root = pathlib.Path("/sandbox/artifacts")
updated = 0
if root.is_dir():
    for candidate in root.rglob("*"):
        if candidate.suffix not in {".json", ".yaml"} or not candidate.is_file():
            continue
        if candidate.stat().st_size > 2_000_000:
            continue
        try:
            text = candidate.read_text()
        except OSError:
            continue
        if "timeout_seconds" not in text:
            continue
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            continue
        runtime = data.get("runtime")
        if not isinstance(runtime, dict) or "timeout_seconds" not in runtime:
            continue
        runtime["timeout_seconds"] = timeout_seconds
        candidate.write_text(json.dumps(data, indent=2) + "\n")
        updated += 1
        print(f"pinned {candidate} timeout_seconds={timeout_seconds}")
PY
    then
      fail "could not pin Hermes max_tokens on ${name}"
    fi
  done
fi

mkdir -p "${E2E_OUTPUT_DIR}"
cd "${RECIPE_DIR}" || fail "cannot cd to ${RECIPE_DIR}"
if [[ "${HPA_METRIC:-}" != "latency_avg" ]]; then
  hpa_common_set_dcgm_peak_window 90 1 || echo "WARNING: could not set DCGM climb query (floor idle at 50%)" >&2
  hpa_common_pause_hpa_scale_down "${NAMESPACE}" "${HPA_NAME}" \
    || echo "WARNING: could not pause HPA scale-down during GPU-util climb" >&2
fi
exec python3 "${SCRIPT_DIR}/e2e-fabric-load-test.py" \
  --users "${E2E_USERS}" \
  --user-offset "${E2E_USER_OFFSET}" \
  --prefix "${SANDBOX_PREFIX}" \
  --output "${E2E_OUTPUT_DIR}" \
  --duration "${DURATION_SEC}" \
  --inflight-per-user "${E2E_INFLIGHT_PER_USER}" \
  --inflight-start "${E2E_INFLIGHT_START_PER_USER}" \
  --target-pods "${target_pods}" \
  --hold-sec "${MAX_REPLICAS_HOLD_SEC}" \
  --hpa-namespace "${NAMESPACE}" \
  --hpa-name "${HPA_NAME}" \
  --scale-down-wait-loops "${SCALE_DOWN_WAIT_LOOPS}"
