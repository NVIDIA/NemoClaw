#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Expand a two-sandbox pairing YAML to E2E_USERS sandboxes named user-0000
# … user-NNNN for steps 6a/6b/6c. Points the provider at that pairing's GPU
# chart Service (metrics-proxy ClusterIP, or Envoy LeastRequest when
# ENABLE_ENVOY_LB=1). Writes YAML to stdout. Does not apply.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXAMPLE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

PAIRING="${1:-}"
USERS="${2:-${E2E_USERS:-}}"

usage() {
  cat <<'EOF'
Usage: ./scripts/render-sandboxes.sh PAIRING [E2E_USERS]

PAIRING is one of: hermes-vllm deepagents-nim openclaw-ollama
E2E_USERS is an integer from 1 to 64. Default is the E2E_USERS env var.

The command prints a NemoClawConfig. It does not apply it.
Replace image digests and metadata.uid before apply.
ENABLE_ENVOY_LB=1 points inference at Envoy LeastRequest so Ready GPUs
receive chats. ENABLE_ENVOY_LB=0 uses the metrics-proxy ClusterIP.
EOF
}

if [[ "${PAIRING}" == "-h" || "${PAIRING}" == "--help" ]]; then
  usage
  exit 0
fi

case "${PAIRING}" in
  hermes-vllm | deepagents-nim | openclaw-ollama) ;;
  *)
    usage >&2
    exit 2
    ;;
esac

if [[ -z "${USERS}" || ! "${USERS}" =~ ^[0-9]+$ ]] || ((USERS < 1 || USERS > 64)); then
  echo "E2E_USERS must be an integer from 1 to 64" >&2
  exit 2
fi

SOURCE_YAML="${EXAMPLE_DIR}/${PAIRING}.yaml"
if [[ ! -f "${SOURCE_YAML}" ]]; then
  echo "missing pairing file: ${SOURCE_YAML}" >&2
  exit 1
fi

GPU_NAMESPACE="${GPU_NAMESPACE:-nemoclaw-gpu}"

# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"

case "${PAIRING}" in
  openclaw-ollama) RELEASE=nemoclaw-gpu-ollama ;;
  hermes-vllm) RELEASE=nemoclaw-gpu-vllm ;;
  deepagents-nim) RELEASE=nemoclaw-gpu-nim ;;
esac
CHART_NAME=nemoclaw-gpu
gateway_name="$(RELEASE="${RELEASE}" CHART_NAME="${CHART_NAME}" hpa_common_legacy_metrics_proxy_name)"

# ENABLE_ENVOY_LB=1: Envoy dataplane Service DNS /v1 so OpenShell isolated
# grants match a hostname. A raw dataplane pod IP produced
# openclaw_invalid_response and 0% UTIL on every Ready GPU. The HPA Job still
# uses pod IP:targetPort (hpa_common_openshell_inference_base_url) because
# ClusterIP hairpin on this DGX can drop that Job's same-node SYNs.
# ENABLE_ENVOY_LB=0 or unset: metrics-proxy Service DNS (keep-alive can pin
# OpenClaw users onto the first GPUs).
case "${ENABLE_ENVOY_LB:-0}" in
  1)
    INFERENCE_ENDPOINT="$(
      hpa_common_envoy_dataplane_base_url "${GPU_NAMESPACE}" "${gateway_name}"
    )" || exit 1
    ;;
  0)
    INFERENCE_ENDPOINT="$(
      hpa_common_metrics_proxy_service_base_url "${GPU_NAMESPACE}" "${gateway_name}" 8081
    )" || exit 1
    ;;
  *)
    echo "ENABLE_ENVOY_LB must be 0 or 1" >&2
    exit 2
    ;;
esac

python3 - "${SOURCE_YAML}" "${USERS}" "${PAIRING}" "${INFERENCE_ENDPOINT}" <<'PY'
import copy
import os
import shutil
import subprocess
import sys
from pathlib import Path

import yaml

source = Path(sys.argv[1])
users = int(sys.argv[2])
pairing = sys.argv[3]
endpoint = sys.argv[4]
credentials = {
    "openclaw-ollama": "GPU_OLLAMA_API_KEY",
    "hermes-vllm": "GPU_VLLM_API_KEY",
    "deepagents-nim": "GPU_NIM_API_KEY",
}
credential = credentials[pairing]
doc = yaml.safe_load(source.read_text(encoding="utf-8"))
sandboxes = doc["spec"]["sandboxes"]
if not sandboxes:
    raise SystemExit(f"{source}: spec.sandboxes is empty")
template = next(iter(sandboxes.values()))
expanded = {}
for index in range(users):
    expanded[f"user-{index:04d}"] = copy.deepcopy(template)
doc["spec"]["sandboxes"] = expanded
for provider in doc["spec"]["inferenceProviders"].values():
    provider["endpoint"] = endpoint
    provider["credential"] = {"env": credential}
k8s = doc["spec"]["gateway"]["target"]["kubernetes"]
context = (os.environ.get("GATEWAY_CONTEXT") or "").strip()
if not context and shutil.which("kubectl"):
    try:
        got = subprocess.run(
            ["kubectl", "config", "current-context"],
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
        context = (got.stdout or "").strip()
    except (OSError, subprocess.TimeoutExpired):
        context = ""
if context:
    k8s["context"] = context

OPENCLAW_KIND = "nvidia.fabric.openclaw"
SUBPATHS = (
    ("/sandbox/artifacts", "artifacts"),
    ("/sandbox/workspace", "workspace"),
    ("/sandbox/.cache", "cache"),
)


def attach_openclaw_storage(name: str, sandbox: dict) -> bool:
    if sandbox.get("harness", {}).get("kind") != OPENCLAW_KIND:
        return False
    k8s_cfg = sandbox.setdefault("driverConfig", {}).setdefault("kubernetes", {})
    k8s_cfg["volumes"] = [
        {
            "name": "agent-data",
            "persistent_volume_claim": {
                "claim_name": f"{name}-data",
                "read_only": False,
            },
        }
    ]
    k8s_cfg.setdefault("containers", {}).setdefault("agent", {})["volume_mounts"] = [
        {
            "name": "agent-data",
            "mount_path": mount_path,
            "sub_path": sub_path,
            "read_only": False,
        }
        for mount_path, sub_path in SUBPATHS
    ]
    return True


has_openclaw = False
for name, sandbox in doc["spec"]["sandboxes"].items():
    if attach_openclaw_storage(name, sandbox):
        has_openclaw = True
if has_openclaw:
    drivers = (
        doc["spec"]["gateway"]
        .setdefault("config", {})
        .setdefault("openshell.drivers.kubernetes", {})
    )
    drivers["allow_driver_config"] = True

target_node = (os.environ.get("NEMOCLAW_TARGET_NODE") or "").strip()
if target_node:
    drivers = (
        doc["spec"]["gateway"]
        .setdefault("config", {})
        .setdefault("openshell.drivers.kubernetes", {})
    )
    drivers["allow_driver_config"] = True
    drivers["image_pull_policy"] = "if_not_present"
    for sandbox in doc["spec"]["sandboxes"].values():
        pod = (
            sandbox.setdefault("driverConfig", {})
            .setdefault("kubernetes", {})
            .setdefault("pod", {})
        )
        pod["node_selector"] = {"kubernetes.io/hostname": target_node}
image_env = {
    "openclaw-ollama": "OPENCLAW_IMAGE_REF",
    "hermes-vllm": "HERMES_IMAGE_REF",
    "deepagents-nim": "DEEPAGENTS_IMAGE_REF",
}[pairing]
image_ref = (os.environ.get(image_env) or "").strip()
if image_ref:
    for sandbox in doc["spec"]["sandboxes"].values():
        sandbox.setdefault("image", {})["ref"] = image_ref
sys.stdout.write(
    "# Generated by scripts/render-sandboxes.sh. Do not edit by hand.\n"
)
yaml.safe_dump(doc, sys.stdout, sort_keys=False)
PY
