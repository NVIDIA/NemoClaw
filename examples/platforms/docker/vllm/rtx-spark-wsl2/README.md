<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Windows WSL2 RTX Spark Examples

These files select the ARM64 N1X `rtx-spark` hardware profile and a managed Qwen3.6 35B-A3B NVFP4 vLLM service inside WSL2.
Each creates one managed Docker gateway, one authenticated model service, and one agent sandbox.

| Agent | Configuration |
|---|---|
| Hermes | [hermes-windows-wsl2-rtx-spark.yaml](hermes-windows-wsl2-rtx-spark.yaml) |
| OpenClaw | [openclaw-windows-wsl2-rtx-spark.yaml](openclaw-windows-wsl2-rtx-spark.yaml) |
| Deep Agents | [deepagents-windows-wsl2-rtx-spark.yaml](deepagents-windows-wsl2-rtx-spark.yaml) |

## Model and Serving Settings

All three configurations select [NVIDIA Qwen3.6 35B-A3B NVFP4](https://huggingface.co/nvidia/Qwen3.6-35B-A3B-NVFP4/tree/1355db6a052410cfd62085d94b58866fd0f2c3c5), pinned to commit `1355db6a052410cfd62085d94b58866fd0f2c3c5`.
The checkpoint uses NVIDIA ModelOpt mixed-precision quantization (NVFP4 experts and FP8 attention projections) with approximately 21.8 GiB of safetensors weights.
Because `serving.modelName` is omitted, vLLM advertises the model as `nvidia/Qwen3.6-35B-A3B-NVFP4`.

| Setting | Value |
|---|---|
| Context length | 65,536 tokens for Hermes; 32,768 for OpenClaw and Deep Agents |
| Concurrency | 1 sequence, 1,024 max batched tokens |
| Parsers | `qwen3_coder` tool parser with auto tool choice; `qwen3` reasoning parser |
| Execution | Eager mode (`enforceEager: true`), no speculative decoding, 1,800 s startup timeout |
| Memory budget | 32 GiB GPU budget, 28 GiB host reserve, 4 GiB KV cache |
| Output limit | 8,192 max tokens, 300 s agent timeout |

Hermes requires at least 64,000 context tokens, so its server exposes 65,536 while keeping the same GPU and KV-cache budgets.

This configuration follows V0's Qwen3.6 35B-A3B NVFP4 model choice using only settings V1's managed vLLM schema supports.
It does not select backend-specific flags from V0's vLLM recipes that V1 does not expose, including FP8 KV-cache dtype, explicit FlashInfer/Marlin backend flags, prefix caching, async scheduling, lazy loading, or `fastsafetensors`.
vLLM reads the checkpoint's ModelOpt quantization metadata from `config.json` and uses `safetensors` loading.
This model choice aligns with V0 parity and does not claim that Qwen3.6 35B-A3B is the largest model RTX Spark hardware can sustain.

## Prepare and Run in WSL2

Run the Linux ARM64 tools inside an Ubuntu 24.04 WSL2 distribution with Docker, NVIDIA GPU access, and the containerd image store.
Under WSL2, CUDA uses the Windows NVIDIA driver, which appears inside the distribution as a stub `libcuda.so`; do not install a Linux GPU driver there ([CUDA on WSL](https://docs.nvidia.com/cuda/wsl-user-guide/index.html)).
NemoClaw's [pinned system-readiness reference](https://github.com/NVIDIA/NemoClaw/blob/4ce30c292c0a518ee713f2d10460d473bb904637/docs/reference/system-readiness.mdx) qualifies Docker Desktop's WSL integration and treats Docker Engine installed inside WSL as unqualified; neither has run these V1 templates.

Check GPU identity, compute capability (at least 12.1), and driver major version (at least 580) before applying:

```sh
nvidia-smi --query-gpu=name,compute_cap,driver_version --format=csv,noheader
```

The 32 GiB serving budget must fit the dedicated GPU carveout reported by `nvidia-smi`, with at least 32 GiB free before startup. WSL2 must separately expose at least 28 GiB total guest RAM for the host reserve and 20 GiB available for startup. The runtime uses CUDA total memory, including the shared GPU budget, to calculate vLLM's utilization fraction; it does not use guest RAM or the smaller NVML total as that denominator. Missing GPU or CUDA counters stop startup. These checks do not establish peak model-loading memory or successful inference.
See [hardware admission and memory checks](../../../../../docs/agents-inference/models.md#choosing-a-hardware-profile) and [platform limits](../../../../../docs/resources/limits.md#platforms-models-and-placement).

Build the Linux ARM64 bundle, runtime image, and harness images inside WSL2 from the repository root:

```sh
cargo run --locked -p nemoclaw-build -- bundle --platform linux_arm64
cargo images fetch
docker buildx bake vllm
cargo images build --platform linux/arm64 hermes openclaw deepagents
docker image inspect nc-prototype-vllm:rust-v1 nc-fabric:hermes nc-fabric:openclaw nc-fabric:deepagents --format '{{index .RepoDigests 0}}'
```

Copy one configuration into a private deployment directory, assign a fresh `metadata.uid`, replace both zero-digest image references with references from your builds, and check that the gateway port (17907-17909), model port (19107-19109), and `/24` subnet (172.30.186.0/24-172.30.188.0/24) do not conflict with existing resources:

```sh
mkdir -p .local/rtx-spark
cp examples/platforms/docker/vllm/rtx-spark-wsl2/openclaw-windows-wsl2-rtx-spark.yaml .local/rtx-spark/deployment.yaml
dist/linux_arm64/bin/nemoclaw plan --state-dir .local/rtx-spark/state .local/rtx-spark/deployment.yaml
```

Follow [the deployment workflow](../../../../../docs/build-deploy/usage.md) for apply, recovery, and retained teardown, and verify [model and agent responses](../../../../../docs/agents-inference/inference.md#verifying-the-result) separately.

## Verification Status

All three configurations receive schema, round-trip, compiler, and OpenTofu integration plan checks.
OpenClaw and Hermes passed local-model inference and owned deployment cleanup
at canonical V1 commit `3bb3422e8e9de3dd5ea1d8f6ba623469a70c5a2e` with the settings
documented here. Deep Agents remains unqualified on RTX hardware. These
bounded results do not establish peak memory capacity, arbitrary workloads,
or model-cache reuse and recovery through WSL or Windows restarts.
