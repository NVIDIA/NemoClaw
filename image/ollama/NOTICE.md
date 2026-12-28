<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Managed Ollama Runtime Sources

This artifact extends the upstream Ollama 0.40.25 image, pinned by the multi-platform manifest digest in its Dockerfile.
The overlay updates Ubuntu's glibc, `login`, and `passwd` packages to the security versions pinned in the Dockerfile.
The overlay retains the unmodified Ollama MIT license at `/opt/nemoclaw/source/ollama-LICENSE`, downloaded with the pinned SHA-256 in `versions.json`.
It preserves the base image filesystem and does not replace existing upstream notices.
[Ollama 0.40.25](https://github.com/ollama/ollama/tree/v0.40.25) is distributed under its [MIT license](https://github.com/ollama/ollama/blob/v0.40.25/LICENSE).

The NemoClaw integration added on 2026-09-18 supplies the shared supervisor and selects it as the entrypoint.
It does not patch Ollama source.
The upstream source revision is `8a71c43b48a2f3adc89651b62d0ee95060f08cea`.
The runtime uses the upstream pull, show, and inventory APIs, environment configuration, the load-only generate API, and the process inventory API.
The process inventory reports GPU residency using the same total/VRAM comparison as the upstream `ollama ps` command.

The retained supervisor archive contains the exact Rust sources, vendored dependency sources and notices, and the build instructions used by this artifact.
`/opt/nemoclaw/source/rust-COPYRIGHT-library.html` retains the notices of the Rust standard library the supervisor links.
The upstream image keeps the Go, llama.cpp, and cpp-httplib licenses in `/usr/lib/ollama`.
The NVIDIA CUDA libraries in `cuda_v12` and `cuda_v13` under that directory are covered by the CUDA Toolkit End User License Agreements for [12.8.1](https://docs.nvidia.com/cuda/archive/12.8.1/eula/index.html) and [13.0.2](https://docs.nvidia.com/cuda/archive/13.0.2/eula/index.html), respectively.
On ARM64, the NVIDIA CUDA libraries in `cuda_jetpack6` are covered by the [CUDA Toolkit 12.6.1 agreement](https://docs.nvidia.com/cuda/archive/12.6.1/eula/index.html).
The runtime verifies pinned model manifests and blobs in persistent storage before starting Ollama.
Model licenses remain with the registry snapshot; they are not replaced by the supervisor license.

Deterministic tests cover the adapter and shared lifecycle.
Ollama downloads and stores the model itself; the runtime serves it only when Ollama reports the authored name and digest.
Live GPU inference qualification of this artifact remains TBD; an upstream image pin and successful build alone do not qualify a GPU or model.
