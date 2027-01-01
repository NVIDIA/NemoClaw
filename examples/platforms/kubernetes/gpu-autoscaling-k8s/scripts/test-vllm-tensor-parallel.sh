#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Hermes + vLLM on two GPUs per replica: the chart requests two GPUs, passes
# --tensor-parallel-size 2, and the HPA ceiling is floor(maxGpus / perPodGpu).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

require_cmd helm
require_cmd python3

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

helm template nemoclaw-gpu-vllm "${CHART_DIR}" \
  --set namespace.name=nemoclaw-gpu \
  --set namespace.create=false \
  --set inference.runtime=vllm \
  --set inference.model=nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8 \
  --set gpuScaling.perPodGpu=2 \
  --set vllm.tensorParallelSize=2 \
  --set autoscaling.enabled=true \
  --set autoscaling.minReplicas=1 \
  --set autoscaling.maxReplicas=8 \
  --set autoscaling.maxGpus=8 \
  --set ingress.gateway.enabled=false \
  >"${tmp}/tp2.yaml"

python3 - "${tmp}/tp2.yaml" <<'PY'
from pathlib import Path
import sys

text = Path(sys.argv[1]).read_text(encoding="utf-8")
if "nvidia.com/gpu: \"2\"" not in text and "nvidia.com/gpu: 2" not in text:
    raise SystemExit("vLLM pod must request 2 GPUs")
if "--tensor-parallel-size" not in text:
    raise SystemExit("missing --tensor-parallel-size")
# Next quoted arg after the flag.
lines = text.splitlines()
tp = None
for index, line in enumerate(lines):
    if line.strip() in ('- --tensor-parallel-size', '- "--tensor-parallel-size"'):
        nxt = lines[index + 1].strip().strip("- ").strip('"')
        tp = nxt
        break
if tp != "2":
    raise SystemExit(f"--tensor-parallel-size {tp!r}, want 2")
if "name: dshm" not in text:
    raise SystemExit("TP>1 must mount /dev/shm")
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
if hpa_max != "4":
    raise SystemExit(
        f"HPA maxReplicas {hpa_max!r}, want 4 (8 GPUs / 2 GPUs per pod)"
    )
PY

helm_args=()
GPU_PER_POD=2 VLLM_TENSOR_PARALLEL_SIZE=2 \
  hpa_common_append_inference_runtime_helm_sets helm_args vllm nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8
joined="${helm_args[*]}"
[[ "${joined}" == *"gpuScaling.perPodGpu=2"* ]] \
  || fail "install must --set gpuScaling.perPodGpu=2"
[[ "${joined}" == *"vllm.tensorParallelSize=2"* ]] \
  || fail "install must --set vllm.tensorParallelSize=2"

export MAX_REPLICAS=4
hpa_common_load_local_env "${CHART_DIR}"
[[ "${MAX_REPLICAS}" == "4" ]] \
  || fail "MAX_REPLICAS=4 must win over local.env (got ${MAX_REPLICAS})"

echo "OK: vLLM tensor parallel 2 requests 2 GPUs and HPA maxReplicas is 4 on 8 GPUs"
