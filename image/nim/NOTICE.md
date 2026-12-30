<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Native NIM image

This image adds the NemoClaw supervisor and writable data directories to an NVIDIA NIM for LLMs image that serves one model, named in the image's `org.nemoclaw.nim.model` label. Each Bake target in `docker-bake.hcl` names its model's base at an index digest: NIM 2.1.8 `nvcr.io/nim/nvidia/nemotron-3-nano` for `nim-nemotron-3-nano`, which is also the Dockerfile's default, and NIM 2.1.7 `nvcr.io/nim/meta/llama-3.1-8b-instruct` for `nim-llama-3-1-8b`. Native launch scripts, nginx, model/profile handling, and upstream notices remain in the base image.

NemoClaw runs the native vLLM backend and preserves its authentication implementation. A separate container runs the image's nginx with an inference route allowlist. Docker bridges isolate native management listeners from gateway peers.

The Apache license applies to NemoClaw's additions. NIM, its dependencies, and model weights retain their own licenses and terms. Model downloads require an entitled NGC credential. Building this target does not grant model access or distribution rights.
