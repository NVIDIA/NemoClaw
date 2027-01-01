#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# scale-across-gpus.sh converts model size, GPU memory, and node GPU count
# into tensor parallel size and HPA maxReplicas for large models.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

require_export() {
  local blob="$1"
  local key="$2"
  local want="$3"
  local got
  got="$(printf '%s\n' "${blob}" | awk -F= -v k="${key}" '$1 == "export " k {print $2}')"
  [[ "${got}" == "${want}" ]] || fail "${key}=${got:-missing}, want ${want}"
}

layout() {
  NODE_GPUS="${NODE_GPUS:-}" \
    MODEL_SIZE_GB="${MODEL_SIZE_GB:-}" \
    GPU_MEMORY_GB="${GPU_MEMORY_GB:-}" \
    GPU_TYPE="${GPU_TYPE:-}" \
    LAYOUT_MODEL="${LAYOUT_MODEL:-}" \
    GPUS_PER_REPLICA="${GPUS_PER_REPLICA:-}" \
    CHART_DIR="${CHART_DIR}" \
    hpa_common_scale_across_gpus
}

# Fits one GPU: TP=1 and HPA maxReplicas equals the node GPU count.
out="$(
  NODE_GPUS=8 MODEL_SIZE_GB=20 GPU_MEMORY_GB=80 \
    LAYOUT_MODEL= GPUS_PER_REPLICA= GPU_TYPE= \
    layout
)"
require_export "${out}" GPU_PER_POD 1
require_export "${out}" VLLM_TENSOR_PARALLEL_SIZE 1
require_export "${out}" MAX_REPLICAS 8
require_export "${out}" MAX_GPUS 8
printf '%s\n' "${out}" | grep -q 'fits on one GPU' \
  || fail "20GB on 80GB must report that it fits on one GPU"

# Super BF16 on B200: ceiling(247 ÷ 192) = 2, floor(8 ÷ 2) = 4.
out="$(
  NODE_GPUS=8 MODEL_SIZE_GB=247 GPU_MEMORY_GB=192 \
    LAYOUT_MODEL= GPUS_PER_REPLICA= GPU_TYPE= \
    layout
)"
require_export "${out}" GPU_PER_POD 2
require_export "${out}" VLLM_TENSOR_PARALLEL_SIZE 2
require_export "${out}" MAX_REPLICAS 4
printf '%s\n' "${out}" | grep -q 'does not fit on one GPU' \
  || fail "247GB on 192GB must report that it does not fit on one GPU"
printf '%s\n' "${out}" | grep -Fq 'ceiling(247 ÷ 192) = 2' \
  || fail "must print Minimum GPUs per model = ceiling(247 ÷ 192) = 2"
printf '%s\n' "${out}" | grep -Fq 'floor(8 ÷ 2) = 4' \
  || fail "must print Maximum replicas = floor(8 ÷ 2) = 4"
printf '%s\n' "${out}" | grep -q 'lower-bound' \
  || fail "must say the ceiling is a lower-bound estimate for the weights"

# Same checkpoint on H100 80GB: ceiling(247 ÷ 80) = 4, floor(8 ÷ 4) = 2.
out="$(
  NODE_GPUS=8 MODEL_SIZE_GB=247 GPU_MEMORY_GB=80 \
    LAYOUT_MODEL= GPUS_PER_REPLICA= GPU_TYPE= \
    layout
)"
require_export "${out}" GPU_PER_POD 4
require_export "${out}" MAX_REPLICAS 2

# Ceiling only; do not round 3 up to the next power of two.
out="$(
  NODE_GPUS=8 MODEL_SIZE_GB=400 GPU_MEMORY_GB=180 \
    LAYOUT_MODEL= GPUS_PER_REPLICA= GPU_TYPE= \
    layout
)"
require_export "${out}" GPU_PER_POD 3
require_export "${out}" MAX_REPLICAS 2

# Weights that need more GPUs than the node has.
if NODE_GPUS=8 MODEL_SIZE_GB=2000 GPU_MEMORY_GB=192 \
  LAYOUT_MODEL= GPUS_PER_REPLICA= GPU_TYPE= \
  layout >/dev/null 2>"${TMPDIR:-/tmp}/scale-across-gpus.err"; then
  fail "2000GB on 8×192GB must fail"
fi
grep -q 'does not fit' "${TMPDIR:-/tmp}/scale-across-gpus.err" \
  || fail "overflow must say the model does not fit this node"

# Named Super on B200 matches the documented overlay (TP=2, maxReplicas=4).
out="$(
  NODE_GPUS=8 LAYOUT_MODEL=super GPU_TYPE=b200 \
    MODEL_SIZE_GB= GPU_MEMORY_GB= GPUS_PER_REPLICA= \
    layout
)"
require_export "${out}" GPU_PER_POD 2
require_export "${out}" MAX_REPLICAS 4
require_export "${out}" INFLIGHT 4
printf '%s\n' "${out}" | grep -q 'NVIDIA-Nemotron-3-Super-120B-A12B-BF16' \
  || fail "super preset must export that Hugging Face id"
printf '%s\n' "${out}" | grep -q 'values-vllm-nemotron-3-super-bf16.yaml' \
  || fail "super preset must export the Super overlay"
printf '%s\n' "${out}" | grep -Fq 'ceiling(247 ÷ 192) = 2' \
  || fail "named Super on B200 must use checkpoint 247GB and GPU 192GB"

# Named Ultra on B200: NVIDIA's card is 4 GPUs, even though weight size alone
# would suggest 2.
out="$(
  NODE_GPUS=8 LAYOUT_MODEL=ultra GPU_TYPE=b200 \
    MODEL_SIZE_GB= GPU_MEMORY_GB= GPUS_PER_REPLICA= \
    layout
)"
require_export "${out}" GPU_PER_POD 4
require_export "${out}" MAX_REPLICAS 2
require_export "${out}" INFLIGHT 8
printf '%s\n' "${out}" | grep -q 'enable-expert-parallel' \
  || fail "ultra preset must mention --enable-expert-parallel"
printf '%s\n' "${out}" | grep -q 'values-vllm-nemotron-3-ultra-nvfp4.yaml' \
  || fail "ultra preset must export the Ultra overlay"

if NODE_GPUS=2 LAYOUT_MODEL=ultra GPU_TYPE=b200 \
  MODEL_SIZE_GB= GPU_MEMORY_GB= GPUS_PER_REPLICA= \
  layout >/dev/null 2>"${TMPDIR:-/tmp}/scale-across-gpus.err"; then
  fail "Ultra TP=4 must not fit a 2-GPU node"
fi

# Operator already knows TP: only divide the node by that many GPUs per replica.
out="$(
  NODE_GPUS=8 GPUS_PER_REPLICA=4 \
    LAYOUT_MODEL= MODEL_SIZE_GB= GPU_MEMORY_GB= GPU_TYPE= \
    layout
)"
require_export "${out}" GPU_PER_POD 4
require_export "${out}" MAX_REPLICAS 2

cli_out="$("${SCRIPT_DIR}/scale-across-gpus.sh" \
  --model-size-gb 247 --gpu-memory-gb 192 --node-gpus 8)"
require_export "${cli_out}" GPU_PER_POD 2
require_export "${cli_out}" MAX_REPLICAS 4

cli_out="$("${SCRIPT_DIR}/scale-across-gpus.sh" \
  --model super --gpu-type b200 --node-gpus 8)"
require_export "${cli_out}" GPU_PER_POD 2
require_export "${cli_out}" MAX_REPLICAS 4

cli_out="$("${SCRIPT_DIR}/scale-across-gpus.sh" \
  --model ultra --gpu-type b200 --node-gpus 8)"
require_export "${cli_out}" GPU_PER_POD 4
require_export "${cli_out}" MAX_REPLICAS 2

echo "OK: GPU layout calculator maps model size and node GPUs to TP and maxReplicas"
