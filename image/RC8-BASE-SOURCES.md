<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Base-image sources for v0.1.0-rc.8

This inventory covers both Linux architectures of the draft candidate. Its staging revision is `e58712c43400fa56df31e9d32790e6ca6f003943`. The ten agent images inherit the official Python 3.14.10 slim Trixie image. The three inference images inherit the vLLM, Ollama, and llama.cpp publishers’ images. The Ollama proxy starts from scratch.

## NVIDIA CUDA ancestors

| RC8 runtime | Verified CUDA ancestor | NVIDIA source location |
| --- | --- | --- |
| vLLM | `nvidia/cuda:13.0.2-base-ubuntu24.04@sha256:2ab6381d970b211fb93853796dc6707eb8a72575a375c422b17cf4d8b2641701` | [CUDA 13.0.2 source directory](https://developer.download.nvidia.com/compute/cuda/opensource/image/13.0.2/) |
| llama.cpp | `nvidia/cuda:13.5.0-runtime-ubuntu24.04@sha256:ba4d4e8475ced890fb26f9661daf8dae7cce9827613682eb8b8379c5ecd94eba` | [CUDA 13.5.0 source directory](https://developer.download.nvidia.com/compute/cuda/opensource/image/13.5.0/) |

Both architectures share all five CUDA root filesystem layers in vLLM and all eleven in llama.cpp with their respective CUDA ancestors. The CUDA directories each contain an Ubuntu 24.04 **base x86_64** source archive with a package manifest, Debian source control files and source payloads. In each archive, the payloads referenced by 167 Debian source descriptors passed every recorded SHA-256 check. Comparing exact source names and versions with the shipped package records gives 70 matches on each llama.cpp architecture, 70 on vLLM AMD64 and 74 on vLLM ARM64. Each verified payload is under `sources/NAME/VERSION/`. The directories list only x86_64 base archives. Reuse a source package across architectures when its source name, version and payload match. Architecture-specific or later runtime additions need their own source or supplier classification.

NVIDIA also distributes [DLFW base sources](https://developer.download.nvidia.com/assets/dlfw/). The RC8 layer comparison established the CUDA ancestors above. It did not establish a DLFW ancestor for these runtimes or an NVIDIA CUDA ancestor for Ollama.

## Supplier packages

The table maps the [31 supplier records and six previously investigated source versions](https://github.com/NVIDIA/NemoClaw/issues/14815#issuecomment-7144628106) using installed package databases and image layer ancestry. Of the 31, 22 were already present in CUDA. The other nine entered in the upstream vLLM image after its CUDA base. Both platforms carry each row unless indicated. A missing Ubuntu archive entry does not classify the component or establish a missing source obligation.

| Source package | Source version | Earliest verified image | Investigation |
| --- | --- | --- | --- |
| `aws-ofi-nccl` | `1.22.0-1` | Upstream vLLM | Exact supplier descriptor and archive verified |
| `cuda-cccl` | `13.0.85-1` | Upstream vLLM | Installed CUB, Thrust and libcu++ headers and notices |
| `cuda-compat-orin` | `13.5.47659993-1` | llama.cpp CUDA ancestor (arm64) | Supplier classification open |
| `cuda-crt` | `13.0.88-1` | Upstream vLLM | Supplier classification open |
| `cuda-cudart` | `13.0.96-1` | vLLM CUDA ancestor | Supplier classification open |
| `cuda-cudart` | `13.5.37-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `cuda-culibos` | `13.0.85-1` | Upstream vLLM | Supplier classification open |
| `cuda-cuobjdump` | `13.0.85-1` | Upstream vLLM | Supplier classification open |
| `cuda-keyring` | `1.1-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `cuda-libraries-13-5` | `13.5.0-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `cuda-nvcc` | `13.0.88-1` | Upstream vLLM | Supplier classification open |
| `cuda-nvrtc` | `13.0.88-1` | Upstream vLLM | Supplier classification open |
| `cuda-nvrtc` | `13.5.37-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `cuda-nvtx` | `13.5.25-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `cuda-opencl` | `13.5.25-1` | llama.cpp CUDA ancestor (amd64) | Supplier classification open |
| `libcublas` | `13.1.1.3-1` | Upstream vLLM | Supplier classification open |
| `libcublas` | `13.10.0.20-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libcudla` | `13.5.25-1` | llama.cpp CUDA ancestor (arm64) | Supplier classification open |
| `libcufft` | `12.5.0.14-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libcufile` | `1.20.0.107-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libcuobjclient` | `1.4.0.107-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libcurand` | `10.4.0.35-1` | Upstream vLLM | Supplier classification open |
| `libcurand` | `10.4.5.25-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libcusolver` | `12.4.1.2-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libcusparse` | `12.9.4.2-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libfabric` | `2.7.0amzn2.0` | Upstream vLLM | Supplier original release recovered |
| `libgdrapi` | `2.5.1` | Upstream vLLM | Supplier userspace source and Debian packaging recovered |
| `libnpp` | `13.2.0.93-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libnvfatbin` | `13.5.37-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libnvjitlink` | `13.5.37-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libnvjpeg` | `13.3.2.43-1` | llama.cpp CUDA ancestor | Supplier classification open |
| `libnvptxcompiler` | `13.0.88-1` | Upstream vLLM | Supplier classification open |
| `libnvvm` | `13.0.88-1` | Upstream vLLM | Supplier classification open |
| `nccl` | `2.32.3-1+cuda13.4` | llama.cpp CUDA ancestor | Supplier source recovered for upstream version |
| `nvidia-graphics-drivers` | `620.70.06-1ubuntu1` | llama.cpp CUDA ancestor | Supplier classification open |
| `nvidia-graphics-drivers-580` | `580.95.05-0ubuntu1` | vLLM CUDA ancestor | Supplier classification open |
| `nvidia-settings` | `620.70.06-1ubuntu1` | Upstream vLLM | Supplier XNVCtrl library source recovered |

The nine later vLLM rows require supplier identification of the corresponding OSS inputs, including embedded dependencies where applicable, or a component-specific disposition. The same classification is open for the 22 CUDA rows. Refer inherited open-source packages to the matching base source entry once verified. A CUDA package name alone does not establish its license.

## Verified sources added by NemoClaw

On both architectures, all ten agent images contain the Fabric source at `/opt/nemoclaw/source/fabric.tar.gz`. Its SHA-256 matches the upstream source archive for commit `76bde16c40747062001bd6ea5f5d13cadab3d706`. The adjacent `fabric-vendor.tar.gz` and `native-dependency-sources.tar.gz` contain the vendored Cargo tree and native package sources. Their coverage and the proxy and supervisor rebuild commands are in the [container source guide](SOURCES.md).

The RC8 vLLM image carries uv 0.13.8 at `/opt/nemoclaw/source/uv-source.tar.gz` with `uv-cargo-source.tar.gz` beside it. Its Tokenizers and orjson source distributions are under `/opt/nemoclaw/source/tokenizers/` and `/opt/nemoclaw/source/orjson/`. These paths identify specific retained components. Further static and bundled dependencies need release-matched verification.

## Other source locations to establish

- For the ten Python-based agents, 36 distinct Debian source versions occur in packages added to or upgraded over the pinned Python base. They account for 504 binary and architecture placements. Deliver the exact source control files and their referenced source archives in the image or through a versioned NVIDIA download.
- Across the three Ubuntu-based runtimes, 346 of 389 source versions match an earlier upstream source locator. Another 37 are the supplier records above. Six have new versions relative to that lookup: `alsa-ucm-conf 1.2.10-1ubuntu5.16`, `apt 2.8.4ubuntu0.1`, `libssh 0.10.6-2ubuntu0.6`, `mesa 25.2.8-0ubuntu0.24.04.5`, `systemd 255.4-1ubuntu8.19`, `tzdata 2026f-0ubuntu0.24.04.1`. Verify the matching publisher archive or supply the files for each affected version.
- The OpenCode Bun recipe and the retained Rust and native dependency archives have separate coverage. Sources for the Node.js 26.13.1 executable copied into Hermes, OpenClaw and Pi, the linked Rust standard libraries, and the remaining embedded dependencies still require release-matched delivery evidence.

Internal staging assets and upstream package indexes do not provide an NVIDIA-hosted source download to image recipients.
