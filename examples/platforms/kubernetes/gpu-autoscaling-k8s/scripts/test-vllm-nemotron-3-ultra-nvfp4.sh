#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Hermes + vLLM serving Nemotron 3 Ultra 550B NVFP4 on four B200s per replica.
# NVIDIA's card: --tensor-parallel-size 4 and --enable-expert-parallel.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OVERLAY="${CHART_DIR}/values-vllm-nemotron-3-ultra-nvfp4.yaml"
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
  --set gpuScaling.perPodGpu=4 \
  --set vllm.tensorParallelSize=4 \
  --set autoscaling.enabled=true \
  --set autoscaling.minReplicas=1 \
  --set autoscaling.maxReplicas=2 \
  --set autoscaling.maxGpus=8 \
  --set ingress.gateway.enabled=false \
  >"${tmp}/ultra.yaml"

python3 - "${tmp}/ultra.yaml" <<'PY'
from pathlib import Path
import sys

text = Path(sys.argv[1]).read_text(encoding="utf-8")
if "nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4" not in text:
    raise SystemExit("served model must be nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4")
if "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16" in text:
    raise SystemExit("Super BF16 must not remain the served model")
if "nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8" in text:
    raise SystemExit("Nano-4B must not remain the served model")
if "enable-expert-parallel" not in text:
    raise SystemExit("B200 TP=4 Ultra NVFP4 must pass --enable-expert-parallel")
if "vllm/vllm-openai:v0.22.0" not in text:
    raise SystemExit("Ultra NVFP4 needs vllm/vllm-openai:v0.22.0; the chart default vLLM image cannot load nemotron_h")
if "7be6c2f676c36059a494fe17254e69ae5c677535ba6191044e5fc8e42a91c773" in text:
    raise SystemExit("must not keep the chart default vLLM digest")
if "swap-space" in text:
    raise SystemExit("vllm/vllm-openai:v0.22.0 rejects --swap-space")
if "qwen3_coder" not in text or "nemotron_v3" not in text:
    raise SystemExit("Ultra NVFP4 must keep the Nemotron tool and reasoning parsers")
if "nvidia.com/gpu: \"4\"" not in text and "nvidia.com/gpu: 4" not in text:
    raise SystemExit("vLLM pod must request 4 GPUs")
if "--tensor-parallel-size" not in text:
    raise SystemExit("missing --tensor-parallel-size")
lines = text.splitlines()
tp = None
for index, line in enumerate(lines):
    if line.strip() in ('- --tensor-parallel-size', '- "--tensor-parallel-size"'):
        nxt = lines[index + 1].strip().strip("- ").strip('"')
        tp = nxt
        break
if tp != "4":
    raise SystemExit(f"--tensor-parallel-size {tp!r}, want 4")
if "512Gi" not in text:
    raise SystemExit("Ultra NVFP4 needs a CPU memory request of at least 512Gi")
if "failureThreshold: 1440" not in text:
    raise SystemExit("startup probe must allow a multi-hour weight download (14400s / 10s)")
hpa_max = None
in_hpa = False
for line in lines:
    if line.startswith("kind: HorizontalPodAutoscaler"):
        in_hpa = True
        continue
    if in_hpa and line.startswith("kind: "):
        in_hpa = False
    if in_hpa and line.strip().startswith("maxReplicas:"):
        hpa_max = line.split(":", 1)[1].strip()
        break
if hpa_max != "2":
    raise SystemExit(f"HPA maxReplicas {hpa_max!r}, want 2")
PY

helm_args=()
GPU_PER_POD=4 VLLM_TENSOR_PARALLEL_SIZE=4 \
  hpa_common_append_inference_runtime_helm_sets helm_args vllm \
  nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-NVFP4
joined="${helm_args[*]}"
[[ "${joined}" == *"gpuScaling.perPodGpu=4"* ]] \
  || fail "install must --set gpuScaling.perPodGpu=4"
[[ "${joined}" == *"vllm.tensorParallelSize=4"* ]] \
  || fail "install must --set vllm.tensorParallelSize=4"

echo "OK: Ultra 550B NVFP4 overlay serves that model on 4 GPUs, HPA max 2, with expert-parallel"
