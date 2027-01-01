#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Print one NemoClawConfig with OpenClaw and Hermes sandboxes. OpenClaw
# calls the Ollama release. Hermes calls the vLLM release. Does not apply.
#
#   ./scripts/render-mixed-sandboxes.sh > .local/openclaw-hermes.yaml
#
# Defaults: 4 OpenClaw sandboxes (user-0000 through user-0003) and 4 Hermes
# sandboxes (user-0004 through user-0007). Image digests come from
# OPENCLAW_IMAGE_REF and HERMES_IMAGE_REF, or from the pairing files.
# Gateway context comes from GATEWAY_CONTEXT or kubectl.
# NEMOCLAW_TARGET_NODE pins sandboxes and sets allow_driver_config.
# Default inference DNS uses one namespace per Helm release from
# install-two-runtimes.sh. Set GPU_NAMESPACE to point both Services at
# one shared namespace. ENABLE_ENVOY_LB=1 points each provider at Envoy
# LeastRequest Service DNS /v1. ENABLE_ENVOY_LB=0 uses metrics-proxy.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXAMPLE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"

OPENCLAW_USERS="${OPENCLAW_USERS:-4}"
HERMES_USERS="${HERMES_USERS:-4}"
VLLM_RELEASE="${VLLM_RELEASE:-nemoclaw-gpu-vllm}"
OLLAMA_RELEASE="${OLLAMA_RELEASE:-nemoclaw-gpu-ollama}"

if [[ ! "${OPENCLAW_USERS}" =~ ^[0-9]+$ || ! "${HERMES_USERS}" =~ ^[0-9]+$ ]]; then
  echo "OPENCLAW_USERS and HERMES_USERS must be integers" >&2
  exit 2
fi
if ((OPENCLAW_USERS < 1 || HERMES_USERS < 1)); then
  echo "OPENCLAW_USERS and HERMES_USERS must be at least 1" >&2
  exit 2
fi
if ((OPENCLAW_USERS + HERMES_USERS > 32)); then
  echo "OPENCLAW_USERS + HERMES_USERS must be at most 32" >&2
  exit 2
fi

if [[ -n "${GPU_NAMESPACE:-}" ]]; then
  OLLAMA_NAMESPACE="${GPU_NAMESPACE}"
  VLLM_NAMESPACE="${GPU_NAMESPACE}"
else
  OLLAMA_NAMESPACE="${OLLAMA_RELEASE}"
  VLLM_NAMESPACE="${VLLM_RELEASE}"
fi

mixed_inference_endpoint() {
  local release="${1:?release}"
  local ns="${2:?namespace}"
  local gateway_name
  gateway_name="$(
    RELEASE="${release}" CHART_NAME=nemoclaw-gpu hpa_common_legacy_metrics_proxy_name
  )"
  case "${ENABLE_ENVOY_LB:-0}" in
    1)
      hpa_common_envoy_dataplane_base_url "${ns}" "${gateway_name}"
      ;;
    0)
      hpa_common_metrics_proxy_service_base_url "${ns}" "${gateway_name}" 8081
      ;;
    *)
      echo "ENABLE_ENVOY_LB must be 0 or 1" >&2
      return 2
      ;;
  esac
}

OLLAMA_ENDPOINT="$(mixed_inference_endpoint "${OLLAMA_RELEASE}" "${OLLAMA_NAMESPACE}")" || exit 1
VLLM_ENDPOINT="$(mixed_inference_endpoint "${VLLM_RELEASE}" "${VLLM_NAMESPACE}")" || exit 1

python3 - "${EXAMPLE_DIR}" "${OPENCLAW_USERS}" "${HERMES_USERS}" \
  "${OLLAMA_RELEASE}" "${VLLM_RELEASE}" "${OLLAMA_ENDPOINT}" "${VLLM_ENDPOINT}" <<'PY'
import copy
import os
import shutil
import subprocess
import sys
from pathlib import Path

import yaml

example = Path(sys.argv[1])
openclaw_users = int(sys.argv[2])
hermes_users = int(sys.argv[3])
ollama_release = sys.argv[4]
vllm_release = sys.argv[5]
ollama_endpoint = sys.argv[6]
vllm_endpoint = sys.argv[7]


class DumpWithoutAliases(yaml.SafeDumper):
    def ignore_aliases(self, data):
        return True


def load_pairing(name: str) -> dict:
    path = example / f"{name}.yaml"
    if not path.is_file():
        raise SystemExit(f"missing pairing file: {path}")
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def first_sandbox(doc: dict, path_name: str) -> dict:
    sandboxes = doc["spec"]["sandboxes"]
    if not sandboxes:
        raise SystemExit(f"{path_name}: spec.sandboxes is empty")
    return next(iter(sandboxes.values()))


openclaw = load_pairing("openclaw-ollama")
hermes = load_pairing("hermes-vllm")
openclaw_template = first_sandbox(openclaw, "openclaw-ollama.yaml")
hermes_template = first_sandbox(hermes, "hermes-vllm.yaml")

doc = copy.deepcopy(openclaw)
doc["metadata"]["name"] = os.environ.get("MIXED_NAME") or "gpu-autoscaling-openclaw-hermes"
doc["metadata"]["uid"] = os.environ.get("MIXED_UID") or "c4e8f2a1-6b70-4c2d-9e8a-4d0f2f8c66b1"
gateway = doc["spec"]["gateway"]
k8s = gateway["target"]["kubernetes"]
k8s["namespace"] = os.environ.get("V1_NAMESPACE") or "nemoclaw-v1-gpu-autoscaling-mixed"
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


target_node = (os.environ.get("NEMOCLAW_TARGET_NODE") or "").strip()
if target_node:
    drivers = (
        gateway.setdefault("config", {})
        .setdefault("openshell.drivers.kubernetes", {})
    )
    drivers["allow_driver_config"] = True
    drivers["image_pull_policy"] = "if_not_present"


def provider(source_name: str, source: dict, endpoint: str, credential_env: str) -> dict:
    raw = source["spec"]["inferenceProviders"][source_name]
    return {
        "provider": raw["provider"],
        "api": raw["api"],
        "endpoint": endpoint,
        "credential": {"env": credential_env},
    }


doc["spec"]["inferenceProviders"] = {
    "gpu-ollama": provider(
        "gpu-ollama",
        openclaw,
        ollama_endpoint,
        "GPU_OLLAMA_API_KEY",
    ),
    "gpu-vllm": provider(
        "gpu-vllm",
        hermes,
        vllm_endpoint,
        "GPU_VLLM_API_KEY",
    ),
}
doc["spec"]["inferences"] = {
    "openclaw": copy.deepcopy(openclaw["spec"]["inferences"]["chat"]),
    "hermes": copy.deepcopy(hermes["spec"]["inferences"]["chat"]),
}


image_refs = {
    "gpu-ollama": (os.environ.get("OPENCLAW_IMAGE_REF") or "").strip(),
    "gpu-vllm": (os.environ.get("HERMES_IMAGE_REF") or "").strip(),
}


def place(template: dict, inference_name: str, provider_ref: str, metadata_env: str) -> dict:
    sandbox = copy.deepcopy(template)
    sandbox["image"]["metadata"] = {"env": metadata_env}
    image_ref = image_refs.get(provider_ref) or ""
    if image_ref:
        sandbox["image"]["ref"] = image_ref
    sandbox["agent"]["inferenceRef"] = inference_name
    sandbox["agent"].pop("inference", None)
    if target_node:
        pod = (
            sandbox.setdefault("driverConfig", {})
            .setdefault("kubernetes", {})
            .setdefault("pod", {})
        )
        pod["node_selector"] = {"kubernetes.io/hostname": target_node}
    return sandbox


sandboxes = {}
offset = 0
for index in range(openclaw_users):
    sandboxes[f"user-{offset + index:04d}"] = place(
        openclaw_template, "openclaw", "gpu-ollama", "NEMOCLAW_OPENCLAW_IMAGE_METADATA"
    )
offset += openclaw_users
for index in range(hermes_users):
    sandboxes[f"user-{offset + index:04d}"] = place(
        hermes_template, "hermes", "gpu-vllm", "NEMOCLAW_HERMES_IMAGE_METADATA"
    )
has_openclaw = False
for name, sandbox in sandboxes.items():
    if attach_openclaw_storage(name, sandbox):
        has_openclaw = True
if has_openclaw:
    drivers = (
        gateway.setdefault("config", {})
        .setdefault("openshell.drivers.kubernetes", {})
    )
    drivers["allow_driver_config"] = True
doc["spec"]["sandboxes"] = sandboxes

sys.stdout.write(
    "# Generated by scripts/render-mixed-sandboxes.sh. Do not edit by hand.\n"
)
yaml.dump(doc, sys.stdout, Dumper=DumpWithoutAliases, sort_keys=False)
PY
