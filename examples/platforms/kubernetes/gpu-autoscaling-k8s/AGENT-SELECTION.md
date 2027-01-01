<!--
  SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
  SPDX-License-Identifier: Apache-2.0
-->

# Agent selection

The [README quick start](README.md#quick-start-guide) can apply one pairing ([6a](README.md#6a-openclaw-with-ollama), [6b](README.md#6b-hermes-with-vllm), [6c](README.md#6c-deep-agents-with-nim)) or OpenClaw and Hermes together ([6d](README.md#6d-apply-the-mixed-sandboxes)). Each pairing file in this directory is the template for that harness: a managed OpenShell gateway (`spec.gateway.target.kubernetes`), Fabric sandboxes, and an attached GPU `/v1` (`/v1/models` and `/v1/chat/completions`). [`render-sandboxes.sh`](scripts/render-sandboxes.sh) expands one file. `ENABLE_ENVOY_LB=1` is the documented path: it points that `/v1` at Envoy LeastRequest so every Ready GPU can receive chats. `ENABLE_ENVOY_LB=0` skips Envoy; chats stay on the first GPUs. [`render-mixed-sandboxes.sh`](scripts/render-mixed-sandboxes.sh) combines OpenClaw and Hermes.

| | OpenClaw + Ollama | Hermes + vLLM | Deep Agents + NIM |
| --- | --- | --- | --- |
| File | [`openclaw-ollama.yaml`](openclaw-ollama.yaml) | [`hermes-vllm.yaml`](hermes-vllm.yaml) | [`deepagents-nim.yaml`](deepagents-nim.yaml) |
| `harness.kind` | `nvidia.fabric.openclaw` | `nvidia.fabric.hermes` | `nvidia.fabric.langchain.deepagents` |
| Chart `INFERENCE_RUNTIME` | `ollama` | `vllm` | `nim` |
| GPU Deployment / HPA | `openclaw-ollama` | `hermes-vllm` | `deepagents-nim` |
| Sandboxes in mixed apply (6d) | `user-0000`–`user-0003` | `user-0004`–`user-0007` | not in 6d |
| Single-pairing namespace | `nemoclaw-v1-gpu-autoscaling-openclaw` | `nemoclaw-v1-gpu-autoscaling` | `nemoclaw-v1-gpu-autoscaling-dagent` |
| Client | [`client-openclaw.sh`](scripts/client-openclaw.sh) | [`client-hermes.sh`](scripts/client-hermes.sh) | [`client-deepagents.sh`](scripts/client-deepagents.sh) |

Step 6d agents run in namespace `nemoclaw-v1-gpu-autoscaling-mixed`. [`install-two-runtimes.sh`](scripts/install-two-runtimes.sh) installs Helm releases `nemoclaw-gpu-ollama` and `nemoclaw-gpu-vllm` in namespaces of the same names, each with `maxReplicas` 8. Watch both with [`get-hpa.sh -w`](scripts/get-hpa.sh). Load one pairing with its client, or both with [`client.sh`](scripts/client.sh). Deep Agents stays a 6c-only pairing; [`install-runtimes.sh`](scripts/install-runtimes.sh) is the installer for 6a, 6b, and 6c in namespace `nemoclaw-gpu`.

GPU utilization and LLM latency use the same client. Switch the chart metric with [`set-hpa-metric.sh`](scripts/set-hpa-metric.sh). Recorded Hermes and Deep Agents runs are in [`RESULTS-6b.md`](RESULTS-6b.md) and [`RESULTS-6c.md`](RESULTS-6c.md).
