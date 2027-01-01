#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Convert what the operator knows (model size, GPU memory, node GPU count)
# into GPU_PER_POD, VLLM_TENSOR_PARALLEL_SIZE, and MAX_REPLICAS for section 7.
# After install, HPA scales replica count; this script does not change HPA.
#
#   eval "$(./scripts/scale-across-gpus.sh --model super --gpu-type b200 --node-gpus 8)"
#   eval "$(./scripts/scale-across-gpus.sh --model-size-gb 247 --gpu-memory-gb 192 --node-gpus 8)"

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHART_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=hpa-common.sh
source "${SCRIPT_DIR}/hpa-common.sh"

usage() {
  cat <<'EOF'
Scale a model across GPUs: print tensor parallel size and HPA maxReplicas.

This script only prints exports. It does not create HPA. eval the output, then
run ./scripts/install-hpa.sh so HPA spec.maxReplicas gets MAX_REPLICAS and each
pod requests GPU_PER_POD GPUs. HPA then scales replica count; it does not change TP.

Inputs (what you know):
  --model-size-gb      checkpoint size in GB (weights). Super BF16 is 247.
  --gpu-memory-gb      memory of one GPU in GB
  --gpu-type           b200 (192), h200 (141), h100 (80), a100 (80), l40s (48)
  --node-gpus          GPUs on the node
  --model              super, ultra, or the Hugging Face id (fills checkpoint and overlay)
  --gpus-per-replica   skip the size comparison when TP is already known

Outputs (what install-hpa.sh writes):
  GPU_PER_POD                  pod nvidia.com/gpu request (fixed)
  VLLM_TENSOR_PARALLEL_SIZE    vLLM --tensor-parallel-size, must equal GPU_PER_POD (fixed)
  MAX_REPLICAS                 HPA spec.maxReplicas (HPA scales pods up to this)
  MAX_GPUS                     chart autoscaling.maxGpus (the node GPU count)

  Minimum GPUs per model = ceiling(checkpoint size ÷ GPU memory)
  Maximum replicas = floor(available GPUs ÷ GPUs per pod)

Usage:
  ./scripts/scale-across-gpus.sh --model-size-gb 247 --gpu-memory-gb 192 --node-gpus 8
  ./scripts/scale-across-gpus.sh --model super --gpu-type b200 --node-gpus 8
  ./scripts/scale-across-gpus.sh --model ultra --gpu-type b200 --node-gpus 8
  ./scripts/scale-across-gpus.sh --gpus-per-replica 2 --node-gpus 8

eval "$(./scripts/scale-across-gpus.sh ...)" then run ./scripts/install-hpa.sh.
EOF
}

LAYOUT_MODEL="${LAYOUT_MODEL:-}"
MODEL_SIZE_GB="${MODEL_SIZE_GB:-}"
GPU_MEMORY_GB="${GPU_MEMORY_GB:-}"
GPU_TYPE="${GPU_TYPE:-}"
NODE_GPUS="${NODE_GPUS:-}"
GPUS_PER_REPLICA="${GPUS_PER_REPLICA:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --model)
      LAYOUT_MODEL="${2:-}"
      shift 2
      ;;
    --model-size-gb)
      MODEL_SIZE_GB="${2:-}"
      shift 2
      ;;
    --gpu-memory-gb)
      GPU_MEMORY_GB="${2:-}"
      shift 2
      ;;
    --gpu-type)
      GPU_TYPE="${2:-}"
      shift 2
      ;;
    --node-gpus)
      NODE_GPUS="${2:-}"
      shift 2
      ;;
    --gpus-per-replica)
      GPUS_PER_REPLICA="${2:-}"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "unknown flag '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

export LAYOUT_MODEL MODEL_SIZE_GB GPU_MEMORY_GB GPU_TYPE NODE_GPUS GPUS_PER_REPLICA CHART_DIR
hpa_common_scale_across_gpus
