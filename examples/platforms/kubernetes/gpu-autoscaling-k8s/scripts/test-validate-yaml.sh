#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# In-cluster inference endpoints: GPU Service DNS /v1, or Envoy dataplane
# pod /v1. Never inference.local.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

python3 - "${SCRIPT_DIR}/validate-yaml.py" <<'PY'
import importlib.util
import sys
from pathlib import Path

path = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("validate_yaml", path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def doc(endpoint: str) -> dict:
    return {
        "spec": {
            "inferenceProviders": {
                "gpu-ollama": {
                    "provider": "openai",
                    "api": "openai-completions",
                    "endpoint": endpoint,
                }
            }
        }
    }


dns = "http://nemoclaw-gpu-ollama-metrics-proxy.nemoclaw-gpu.svc.cluster.local:8081/v1"
envoy_svc = (
    "http://envoy-openclaw-ollama.envoy-gateway-system.svc.cluster.local:80/v1"
)
pod = "http://10.42.0.99:8080/v1"
if mod.check_in_cluster_inference(doc(dns), "dns.yaml"):
    raise SystemExit("metrics-proxy Service DNS /v1 must be accepted")
if mod.check_in_cluster_inference(doc(envoy_svc), "envoy-svc.yaml"):
    raise SystemExit("Envoy Service DNS /v1 must be accepted")
err = mod.check_in_cluster_inference(doc(pod), "envoy-pod.yaml")
if err:
    raise SystemExit(f"Envoy dataplane pod /v1 must be accepted: {err}")
err = mod.check_in_cluster_inference(doc("https://inference.local/v1"), "local.yaml")
if not err or "inference.local" not in err:
    raise SystemExit("inference.local must be rejected")
print("OK: in-cluster /v1 accepts Service DNS and Envoy dataplane pod IP")
PY
