#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Hermes + vLLM serving Nemotron 3 Super 120B BF16 on two B200s per replica.
# NVIDIA's card: --tensor-parallel-size 2 and no --enable-expert-parallel.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OVERLAY="${CHART_DIR}/values-vllm-nemotron-3-super-bf16.yaml"
# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

require_cmd helm
require_cmd python3

[[ -f "${OVERLAY}" ]] || fail "missing ${OVERLAY}"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

helm template nemoclaw-gpu-vllm "${CHART_DIR}" \
  -f "${OVERLAY}" \
  --set namespace.name=nemoclaw-gpu \
  --set namespace.create=false \
  --set inference.runtime=vllm \
  --set gpuScaling.perPodGpu=2 \
  --set vllm.tensorParallelSize=2 \
  --set autoscaling.enabled=true \
  --set autoscaling.minReplicas=1 \
  --set autoscaling.maxReplicas=4 \
  --set autoscaling.maxGpus=8 \
  --set ingress.gateway.enabled=false \
  >"${tmp}/super.yaml"

python3 - "${tmp}/super.yaml" <<'PY'
from pathlib import Path
import sys

text = Path(sys.argv[1]).read_text(encoding="utf-8")
if "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16" not in text:
    raise SystemExit("served model must be nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16")
if "nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8" in text:
    raise SystemExit("Nano-4B must not remain the served model")
if "enable-expert-parallel" in text:
    raise SystemExit("B200 TP=2 Super BF16 must omit --enable-expert-parallel")
if "qwen3_coder" not in text or "nemotron_v3" not in text:
    raise SystemExit("Super BF16 must keep the Nemotron tool and reasoning parsers")
if "nvidia.com/gpu: \"2\"" not in text and "nvidia.com/gpu: 2" not in text:
    raise SystemExit("vLLM pod must request 2 GPUs")
if "--tensor-parallel-size" not in text:
    raise SystemExit("missing --tensor-parallel-size")
if "256Gi" not in text:
    raise SystemExit("Super BF16 needs a CPU memory request of at least 256Gi")
if "failureThreshold: 1440" not in text:
    raise SystemExit("startup probe must allow a multi-hour weight download (14400s / 10s)")
hpa_max = None
in_hpa = False
for line in text.splitlines():
    if line.startswith("kind: HorizontalPodAutoscaler"):
        in_hpa = True
        continue
    if in_hpa and line.startswith("kind: "):
        in_hpa = False
    if in_hpa and line.strip().startswith("maxReplicas:"):
        hpa_max = line.split(":", 1)[1].strip()
        break
if hpa_max != "4":
    raise SystemExit(f"HPA maxReplicas {hpa_max!r}, want 4")
PY

echo "OK: Super 120B BF16 overlay serves that model on 2 GPUs, HPA max 4, no expert-parallel"
