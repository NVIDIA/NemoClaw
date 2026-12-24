<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Selecting a Managed Model

Declare a named service under `spec.services` with `kind: vllm` for a public Hugging Face model that the pinned vLLM image can load natively.
Set its `model.repository` and an exact 40-character commit in `model.revision`.
Select it from an inference provider with `serviceRef: <name>`.
The fields below belong to that named service.
There is no repository allowlist.
For Ollama registry models, use [managed Ollama](inference.md#running-managed-ollama).
It shares the `service` hardware, placement, memory, and lifecycle contract described here.

## Serving a Pinned GGUF With llama.cpp

Use `kind: llamaCpp` for a public GGUF model.
Set `model.repository`, its exact 40-character `revision`, a safe relative `.gguf` `file`, lowercase `sha256`, and `sizeBytes`.
Set `serving.modelName` to the alias the agent route uses.
The runtime downloads only that file and checks its size and hash before publication.
Warm starts check the verified snapshot's size and modification time without rereading the weights.
A retained cache without a verification record is hashed once.
A failed acquisition can't become an accepted cache entry.
A changed size or modification time causes refusal and retains the cache for inspection.

Build the `llama-cpp` Bake target and use its resulting immutable digest as the service `image`.
It adds the v1 supervisor to llama.cpp's digest-pinned CUDA 13.5 server image from release v1.1.1.
See [build a runtime image](../build-deploy/build.md#building-a-runtime-image).
This operation publishes no image.

The [Qwen3-4B case](../../crates/nemoclaw-e2e/cases/docker-openclaw-llama-cpp.yaml) shows the complete desired-state shape with a pinned 2.50 GB Q4_K_M GGUF, 32,768 context tokens, and a 12 GiB GPU budget.
Its image references are CI placeholders.
Replace them with candidate-built digests.
Use a Linux host with GPU-enabled Docker, an NVIDIA driver compatible with the pinned image, and a kernel that passes NVIDIA OpenShell's sandbox capability checks.
Match the service's hardware and memory requirements to the selected host.
The [qualification record in #14556](https://github.com/NVIDIA/NemoClaw/issues/14556#issuecomment-7016789006) identifies tested source revisions, images, and host configurations.
Other GGUFs, general tool use, cross-host restoration, and host settings from NemoClaw v0 need separate qualification.

The first implementation serves one model on one CUDA GPU, with full GPU-layer offload requested, one slot, f16 KV, embedded Jinja, and no multimodal projector.
`serving.batchTokens` and `microBatchTokens` control batching.
`reasoningStrength` optionally supplies the native template argument.
There are no arbitrary launch flags or CPU-fallback controls.
A GPU budget is admission accounting, not a hard limit on llama.cpp's allocator.
Measure the chosen context, batching, and model on the actual host.
Host memory pressure protection remains active.

With `authentication: bearer`, the runtime generates and retains a key in separate credential storage and passes it to llama-server through a private file.
Plans and exported configuration carry the managed credential reference.
The child receives no key in argv.
The pinned native server leaves `/health` and `/v1/health` public and requires the bearer key on `/models`, `/v1/models`, and inference requests.
Readiness requires health and the declared model, using the configured credential.

The service uses the existing managed Docker placement and `Preserve` or `Recreate` update policy.
Unchanged apply keeps the running service.
Explicit recreation allows downtime.
Destroy retains its model and credential volumes.
Delete retained data separately only when you no longer need it.

## Native NIM Candidate

The `kind: nim` implementation under [#14556](https://github.com/NVIDIA/NemoClaw/issues/14556) remains a candidate.
Two configurations are maintained, each with a 32K context and a 40 GiB GPU budget on one GPU, in an AMD64 host, with compute capability 8.9 or later and driver 580 or later:

| Model | NIM | Profile | Tool calls |
|---|---|---|---|
| Nemotron 3 Nano 30B (`nvidia/nemotron-3-nano`) | 2.1.8 | FP8 vLLM on one GPU, which needs 34 GB of GPU memory | The image's own `qwen3_coder` tool parser and `nano_v3` reasoning parser |
| Llama 3.1 8B Instruct (`meta/llama-3.1-8b-instruct`) | 2.1.7 | BF16 vLLM | `llama3_json`, with tools in the system message |

Both select a read/write file assistant, disable bundled skills and native tool search and Code Mode, and request deterministic sampling with a 2,048-token output limit.
[Onboarding](../get-started/onboard.md#running-a-local-nvidia-nim) writes either configuration for OpenClaw when the machine's GPU runs it.
The [qualification record in #14556](https://github.com/NVIDIA/NemoClaw/issues/14556#issuecomment-7016789006) contains the Llama 3.1 8B results and investigation, and [the pull request that added Nemotron 3 Nano](https://github.com/NVIDIA/NemoClaw/pull/15504) contains Nemotron 3 Nano's.
General task reliability, the full tool inventory, the default 8K context, other model and profile combinations, and cross-host restoration remain unqualified.
Native tool-call acceptance and successful transport don't establish reliable agent tool use.
Other FP8 and NVFP4 profiles are experimental and don't inherit these qualifications.
The pinned OpenClaw might also request its default OpenAI utility model, which a single-model local endpoint doesn't serve.
OpenClaw documents `utilityModel` for those auxiliary requests, but the pinned NVIDIA NeMo Fabric adapter's settings schema rejects it ([NVIDIA/NeMo-Fabric#679](https://github.com/NVIDIA/NeMo-Fabric/issues/679)).
Don't patch the native image or substitute a model alias to hide that mismatch.
Other NIM engines and distributed inference are unsupported.
Distributed inference is outside the scope of parity with NemoClaw v0.

Build the opt-in Bake target for the model, `nim-nemotron-3-nano` or `nim-llama-3-1-8b`, and select its resulting immutable image digest, as [building a runtime image](../build-deploy/build.md#building-a-runtime-image) describes.
It adds the supervisor to the pinned NIM image without modifying native scripts or nginx, and labels the image with the model it serves; a plan refuses an image built for another model, or one without the label, such as an image built before the per-model targets.
NGC image access and model entitlement remain operator prerequisites.
The NIM integration cases for [Nemotron 3 Nano](../../crates/nemoclaw-e2e/cases/docker-openclaw-nim-nano.yaml) and [Llama 3.1 8B](../../crates/nemoclaw-e2e/cases/docker-openclaw-nim.yaml) describe the fields.
Their placeholder image digests aren't deployable.

Each service requires `backend: vllm`, an embedded `model.profile` identifier, profile memory and cache allowances, and a dedicated `backendNetworkCIDR` (canonical private IPv4 /24).
The backend subnet must differ from gateway, publication, and other model networks on that engine, and must not contain a publication host address.
Native NIM has no published host ports.
Only the route-filter container joins both networks and publishes inference.
Docker bridge filtering must remain enabled.
Host administrators and Docker operators are trusted.
IPv4 and IPv6 forwarding are disabled inside the route-filter container.

For agents that send tools with `tool_choice: auto`, select a native parser compatible with the model and pinned image using `model.toolParser`.
A nonempty value forwards NIM's supported `--enable-auto-tool-choice --tool-call-parser <name>` options.
Omission leaves native defaults.
The Llama 3.1 8B case selects `llama3_json`; the Nemotron 3 Nano configuration leaves it unset, so the image's own parsers apply.
Without those options, the pinned Llama 3.1 8B server rejects auto-tool requests with HTTP 400; the Nemotron 3 Nano image enables its own parsers.
Parser acceptance doesn't establish reliable tool use or instruction following.

`model.chatTemplateKwargs` supplies native vLLM default chat-template arguments through `--default-chat-template-kwargs`.
Native request-level arguments take precedence.
Omitting this field retains the image's defaults.
The pinned Llama 3.1 template otherwise adds an instruction requesting a function call to the first user message whenever tools are present, including questions that need no tool.
To place the tool definitions in the native system message instead, configure:

```yaml
model:
  # Keep the model name, profile and capacity fields for the selected image.
  toolParser: llama3_json
  chatTemplateKwargs:
    tools_in_user_message: false
```

Qualify the resulting agent configuration with answer and tool-result checks.
Template selection alone doesn't establish task reliability.

Set `ngcCredential.file` to an existing regular file on the Docker engine host, readable by container UID 1000.
The file is mounted read-only at `/run/nemoclaw/ngc-api-key`.
Its value is passed only to the native child process, and is excluded from plans, state, exports, and container configuration.
The operator owns the file's permissions, lifetime, and removal.
Rotate by selecting a new versioned path and setting `updatePolicy: Recreate` for an explicit apply.
Changing file contents alone doesn't update the running process.

With `authentication: bearer`, the runtime retains its generated inference key in separate credential storage and supplies it through native `VLLM_API_KEY`.
OpenShell reads that key through the existing managed-service credential source.
Readiness checks both native status and the published proxy's exact authenticated model list.
An unauthenticated list rejects an authenticated configuration.
The provider running the probe must be able to reach the publication endpoint.
Qualify sandbox reachability for each deployment topology.

Destroy removes disposable model and proxy containers and their private network, retains model, cache, and credential storage, and leaves the operator's NGC file untouched.
Startup conservatively requires `model.cacheBytes` plus 16 GiB free disk even when a cache exists.
Same-host cache reuse is within the qualified configuration.
Restoring the retained cache on a new host and other model and platform combinations remain unqualified.

## Choosing a Model and Capacity

Check the model's identity and serving requirements against the selected host before applying.

| Decision | Check before apply |
|---|---|
| Request API and agent | The [harness and API combination](inference.md#choosing-the-request-api) accepts the model's serving protocol |
| Weights and format | Public repository, immutable revision, and files accepted by the resolver described below |
| Runtime compatibility | The pinned vLLM image can load the model without unsupported repository code or format conversion |
| Hardware and placement | The selected engine host satisfies the declared hardware contract; use [SSH placement](remote-service.md) when needed |
| Capacity and context | Weight size, runtime memory, KV cache, context length, and concurrency fit the configured host and GPU budget |
| Agent limits and tools | Native agent context, output, and reasoning settings agree with the server and model; parser acceptance isn't a tool-use qualification |

Start from a maintained example, then verify it against your current images and host.
A result for one revision doesn't establish support across a release.
For an external endpoint, its operator owns installation and capacity.
Use [external inference configuration](inference.md#preparing-an-external-endpoint) instead of the managed-model fields below.

## Pinning and Serving the Model

Mutable branches and tags are rejected so a later apply can't silently change weights.
The OpenShell route's model must match `serving.modelName` when declared, or the repository name when it's omitted.

Choose a scenario from the [NVIDIA DGX Spark examples](../../examples/platforms/docker/vllm/dgx-spark/README.md), including small Pi, multiple agents, shared inference, two local models, and a hosted model.
The original vLLM configuration without a preparation recipe is [vllm.yaml](../../examples/platforms/docker/vllm/dgx-spark/vllm.yaml).
For the exact single-GB300 configuration tested on DGX Station, use the [Station example](../../examples/platforms/docker/vllm/dgx-station/README.md) and preserve its qualification boundary.
The runtime image digest in each example refers to a locally built artifact, not a published registry image.
Build the runtime locally and use the digest reported by your build.

Follow [the runtime image build procedure](../build-deploy/build.md#building-a-runtime-image) and use the immutable OCI manifest digest from the build output.
This image contains the shared supervisor and unpatched vLLM, with retained source and license notices.
It contains no model weights or model-specific preparation tools.

The resolver reads the commit's inventory and verifies small files against Git blob hashes.
Weight downloads use the inventory's LFS SHA-256 hashes.
The native safetensors, configuration, tokenizer, license, and notice files at the repository root form the inference snapshot.

Python repository code isn't executed.
Gated repositories, custom remote-code models, GGUF, and nested checkpoint layouts are outside this first generic backend.

`memory.gpuMemoryGiB` budgets the model, runtime, and KV cache together on each GPU the service selects.
Its default is 16 GiB.
`kvCacheGiB` is part of that budget, and vLLM allocates it on each GPU.
Capacity checks reject snapshots whose weights can't fit the declared budget.
The check is a lower bound: each GPU's share of the weights, the safetensors bytes divided by tensor × pipeline parallel size, plus `kvCacheGiB` and 2 GiB, must fit the per-GPU budget.
vLLM can need more on a GPU than that share, so passing the check doesn't establish that the model loads.
Declare exactly one of `hardware` or `recipe`.
There is no implicit hardware profile.
For models without a recipe on DGX Spark, select the existing Linux ARM64 contract explicitly:

```yaml
# Under spec.services.<name>:
hardware:
  profile: dgx-spark
```

This profile requires one GPU [identified as GB10](#choosing-a-hardware-profile), with observed compute capability at least 12.1, at least 118 GiB host RAM, and driver major 580 or newer.
For other hardware, select a [named profile](#choosing-a-hardware-profile) or declare [dedicated GPU requirements](#configuring-nemotron-on-an-amd64-gpu-host).
An inline recipe supplies its own compatibility requirements and excludes `hardware`.

Backend startup still establishes actual model compatibility.

Optional `serving.toolParser` and `serving.reasoningParser` select native vLLM parsers.
NemoClaw checks only the name's form, lowercase letters, digits, and underscores.
vLLM rejects an unknown parser when it starts, and the runtime stops with vLLM's error in its [stop detail](#diagnosing-and-recovering-a-stopped-runtime).
`serving.mambaBackend: flashinfer` selects the native FlashInfer Mamba backend.
`serving.enforceEager: false` leaves compilation and CUDA graphs at vLLM's native defaults.
Omission retains eager execution.
Inline recipes supply their own model name and execution settings and reject these overrides.
There are no shell hooks, extra command arguments, or implicit model-specific settings.

### Setting the Parallel Layout

`serving.tensorParallelSize` and `serving.pipelineParallelSize` set vLLM's `--tensor-parallel-size` and `--pipeline-parallel-size`.
Each is a positive integer.
The schema accepts up to 16 as an input bound, not a hardware limit:

```yaml
# Under spec.services.<name>:
serving:
  tensorParallelSize: 2
  pipelineParallelSize: 1
```

- Without a recipe, when both are omitted, tensor parallelism defaults to the number of [`container.gpuDevices`](inference.md#setting-container-limits-and-update-policy) entries, or 1 without them.
- When only `pipelineParallelSize` is set, tensor parallelism stays at vLLM's default of 1, so `pipelineParallelSize: 2` with two GPUs uses both GPUs as pipeline stages.
- Pipeline parallelism defaults to 1.
- vLLM uses tensor × pipeline parallel size GPUs.
  Selected GPUs that the layout doesn't use stay reserved but idle.
- The memory budget, `kvCacheGiB`, and `hardware.minGpuMemoryBytes` apply to each selected GPU, and each selected GPU must match the hardware profile and have room for the budget.
  Selected GPUs don't need to be identical.
  - `gpuMemoryUtilization` is a fraction of each GPU's own total, as vLLM's `--gpu-memory-utilization` is.
  - With a fixed `gpuMemoryGiB`, vLLM sizes the KV cache from `kvCacheGiB` (`--kv-cache-memory-bytes`), and NemoClaw passes the budget over the largest selected GPU's total as `--gpu-memory-utilization`, because vLLM requires that fraction of each GPU's total to be free when it starts.
    Every GPU then gets the same budget.
- The host reserve applies once for the service, and the container's memory limit covers all of vLLM's worker processes.
- NemoClaw passes the layout as written.
  When vLLM starts, it rejects a layout that needs more GPUs than the container sees, or that the model doesn't support, such as a tensor size that doesn't divide the model's attention heads.
  The runtime then stops, and the [container log](#diagnosing-and-recovering-a-stopped-runtime) keeps vLLM's error.
- [vLLM's parallelism guide](https://github.com/vllm-project/vllm/blob/v0.34.0/docs/serving/parallelism_scaling.md) recommends pipeline parallelism when the GPU count doesn't divide the model evenly, and when the GPUs have no NVLink.
- An inline recipe sets its own layout, whose omitted sizes get vLLM's default of 1, and rejects these settings.
  See [recipes](recipes.md#declaration).

`container.gpuDevices` takes one entry until serving one model across several GPUs is implemented ([#14384](https://github.com/NVIDIA/NemoClaw/issues/14384)), so vLLM refuses a layout larger than one GPU.
The statements above about several selected GPUs apply once that limit is lifted.

### Retained Model Files

Snapshot directories include both repository and revision in their identity.
Each directory stores one `.nemoclaw-manifest.json` with format `version: 1`, repository, revision, and expected files.
Each file entry contains its name, size, SHA-256, and a `modified` timestamp recorded once Hugging Face's client has downloaded it and its size matches.
`null` means unfinished.
Download progress doesn't change the model's identity.

The runtime saves the manifest atomically once the download completes.
Interrupted downloads retain partial files for explicit apply to resume.
If a file was renamed before its manifest update was saved, apply verifies its checksum again without downloading it.
There are no separate per-file verification records or completion files.

The hosted runtime checks the manifest and file metadata during preparation and recovery without refetching verified weights.
These size and timestamp checks reuse earlier verification.
They don't rehash all model data.
A missing or changed verified file stops runtime preparation without silently replacing an established artifact.
SDK plan and export don't inspect model-file inventories.
Apply consumes the runtime's current readiness result.

The model volume also keeps vLLM's caches in `/data/vllm-cache`: its compile cache, the kernels that FlashInfer and Triton compile, and, in `flashinfer-autotune`, FlashInfer's autotune results, so a replaced container reuses them instead of compiling and tuning again.
FlashInfer reuses autotune results only while FlashInfer, its CUDA libraries, and the GPU model stay the same.
A vLLM image with other FlashInfer or Triton versions compiles its own kernels and keeps them beside the earlier ones.

The model and recipe metadata formats require a matching CLI and provider bundle and runtime image built from this checkout.
Use a fresh deployment for these formats.
Older model manifests without a version and recipe `complete.json` files aren't migrated automatically.
Keep the original bundle, runtime image, and state for existing deployments.
Don't delete metadata to bypass a format error.

Model changes replace the inference process while preserving its storage volume and previous snapshots.
Failed provider observation stops planning.
Failed startup retains model data and provider state.
Explicit recovery can recreate the container using that retained data.
A watchdog stop requires [explicit recovery](#diagnosing-and-recovering-a-stopped-runtime).

For models requiring preparation or patches, keep `kind: vllm` and declare an [inline recipe](recipes.md).
Package the recipe's tools in the pinned runtime image.
There are no built-in model-specific backends.

## Choosing a Hardware Profile

The hosted runtime checks named profiles against its GPU family, CPU architecture, driver, and memory.
Configuration parsing validates the profile declaration without collecting host measurements.
They don't choose a model, runtime image, or GPU count.
Every profile currently requires Linux, driver major 580 or newer, which the runtime image's CUDA 13.0 needs, and exactly one GPU visible to `nvidia-smi` in the model container.
Multi-GPU and multi-host serving aren't implemented.
Without [`container.gpuDevices`](inference.md#setting-container-limits-and-update-policy), the model container sees every GPU, so the runtime stops on a host with two or more, such as a DGX Station with an additional RTX or display GPU.
`CUDA_VISIBLE_DEVICES` doesn't select one, because `nvidia-smi` ignores it.
`container.gpuDevices` asks Docker for the one GPU it lists, as `docker run --gpus device=` does, so the model container sees only that GPU.
With one GPU, the [parallel layout](#setting-the-parallel-layout) defaults to tensor and pipeline parallel size 1.
GB200 and GB300 profiles describe one observed GPU in a Grace Blackwell system.
They don't enable a full compute tray or NVL72 rack.

| Profile | Hardware identity | Host architecture |
|---|---|---|
| `dgx-spark` | GB10 with unified host and GPU memory | ARM64 |
| `rtx-spark` | RTX Spark N1X with unified host and GPU memory | ARM64 |
| `dgx-station` | GB300 GPU on ARM64; intended for current DGX Station | ARM64 |
| `gb200`, `gb300`, `gh200` | Corresponding Grace Blackwell or Grace Hopper GPU family | ARM64 |
| `h100`, `h200`, `a100`, `a10`, `a10g`, `a40` | Corresponding NVIDIA GPU family | Explicit `amd64` or `arm64` |
| `l4`, `l40`, `l40s`, `t4` | Corresponding NVIDIA GPU family | Explicit `amd64` or `arm64` |
| `rtx-6000-ada`, `rtx-pro-6000-blackwell` | RTX 6000 Ada or RTX PRO 6000 Blackwell | Explicit `amd64` or `arm64` |
| `rtx-3090`, `rtx-4090`, `rtx-5090` | Corresponding GeForce RTX GPU family | Explicit `amd64` or `arm64` |

System profiles fix ARM64.
An optional `architecture` must agree.
They check GPU family and CPU architecture. Spark firmware can identify a placeholder GPU as described below.
`dgx-station` shares the `gb300` checks and excludes earlier Volta and A100 Stations.
GPU-only profiles require `architecture` because GPU identity doesn't determine the host CPU.
There are no `spark`, `gb100`, or B100/B200/B300 profile names.

The runtime reads the GPU family from the name that `nvidia-smi --query-gpu=name` reports in the model container.
`dgx-spark` accepts `NVIDIA GB10`, and `rtx-spark` requires one of the N1X names below.
The other profiles accept a name that starts with their family, such as `NVIDIA H100 80GB HBM3` for `h100`.
An `NVIDIA JMJWOA-Generic-*` placeholder qualifies as GB10 only when the execution host's firmware identifies DGX Spark, exactly one GPU is observed, and its compute capability is 12.1.
This applies to both hardware profiles and recipes requiring `NVIDIA GB10`.
The collector reads `/sys/class/dmi/id/{product_name,product_family,board_name}` and `/sys/firmware/devicetree/base/model` on the execution host, including inside the model container and over SSH.
At least one value must identify DGX Spark; missing or conflicting firmware identities do not qualify a placeholder.
Check the identity before applying, on the host whose Docker engine runs the service:

```sh
nvidia-smi --query-gpu=name,compute_cap,driver_version --format=csv,noheader
cat /sys/class/dmi/id/product_name
```

The named GPU must report `NVIDIA GB10`, or the placeholder with the firmware identity above, and driver major 580 or newer.
The profile's architecture, compute, and memory checks still apply.

The `rtx-spark` profile accepts the base `NVIDIA RTX Spark N1X` identity and the documented 5120-core and 6144-core GPU names from NVIDIA's [GPU identification guide](https://docs.nvidia.com/rtx-spark/rtx-spark-porting-guide/latest/gpu-identification.html) and [pinned system-readiness reference](https://github.com/NVIDIA/NemoClaw/blob/4ce30c292c0a518ee713f2d10460d473bb904637/docs/reference/system-readiness.mdx).
An N1X development GPU reporting `NVIDIA JMJWOA-Generic-GPU` qualifies only on an ARM64 WSL2 execution host with exactly one observed GPU, PCI vendor/device identity `10de:2e2a`, and compute capability 12.1.
The observed name remains unchanged. Driver minimums and host-memory budgets still apply; GPU identification does not establish that a model fits.
Its compute-capability minimum is 12.1, as listed in NVIDIA's [CUDA GPU table](https://developer.nvidia.com/cuda/gpus).
The profile doesn't assume that every N1X configuration has 128 GB of memory.
On native Linux, the serving budget and host reserve must fit observed RAM. On WSL2, the GPU carveout and guest RAM are checked separately.
Accepting this hardware contract doesn't qualify a Windows/WSL deployment or establish successful model inference.

For example, declare an H100 on an AMD64 host and a fixed serving budget:

```yaml
# Under spec.services.<name>:
hardware:
  profile: h100
  architecture: amd64
memory:
  gpuMemoryGiB: 48
```

Every named profile requires an observed compute capability that meets its catalog minimum, including 12.1 for `dgx-spark` and `rtx-spark`.
The runtime queries compute capability independently of GPU memory counters on its execution host.
Missing, unsupported, or malformed compute capability stops the operation.

The profile's memory architecture determines capacity accounting:

| Memory architecture | Serving budget and observations |
|---|---|
| Unified on native Linux (`dgx-spark`, `rtx-spark`) | CPU and GPU share system RAM; use host total and available memory and preserve the host reserve, `memory.hostReserveGiB`, of at least 28 GiB. Dedicated framebuffer counters can report `N/A`. |
| RTX Spark on WSL2 | Admit the fixed serving budget against GPU total and free counters, which report the GPU-only carveout. Require at least the declared host reserve in guest total RAM and 20 GiB available at startup. GPU allocations within the carveout do not count against guest RAM. Missing GPU counters reject startup. |
| Dedicated (the other current profiles) | Use GPU total and free counters for serving and measure host RAM separately, including on ARM64 Grace systems. Unsupported GPU counters reject the configuration; host RAM is never substituted. The host reserve is at least 6 GiB, and startup needs the reserve plus 20 GiB available: 26 GiB at the minimum, 52 GiB at the default of 32. |

On RTX Spark WSL2, the serving image separately queries CUDA total memory using its installed PyTorch before launch. This total, including the shared GPU budget, determines vLLM's `--gpu-memory-utilization` fraction. It does not increase the admitted GPU budget beyond the carveout. Missing, inconsistent, or failed CUDA observations stop startup; host RAM and NVML totals are not substituted. NVIDIA documents these [distinct memory views](https://docs.nvidia.com/rtx-spark/rtx-spark-porting-guide/latest/uma/umacuda.html#memory-reporting). The host-memory watchdog remains active, and combined service capacity sums GPU budgets against the carveout without adding the host reserve again.

The collectors preserve an explicit unsupported-counter result.
They don't infer unified memory from `N/A` or from a GPU name.
Failed queries and malformed or partial counter responses stop the operation for either memory architecture.
NVIDIA documents why [DGX Spark has no dedicated framebuffer memory](https://docs.nvidia.com/dgx/dgx-spark/known-issues.html#nvidia-smi-reports-memory-usage-not-supported).
DGX Station's coherent CPU/GPU address space isn't treated as a combined serving budget.
Its [memory mode](https://docs.nvidia.com/dgx/dgx-station-development-guide/coherency.html) must expose the dedicated counters.
NemoClaw doesn't change the host's driver or memory mode.

Dedicated-memory profiles require at least 4 GiB of GPU memory, but don't assume a SKU's advertised capacity.
Set `hardware.minGpuMemoryBytes` to require more.
This field is required with fractional allocation so snapshot validation has a declared minimum:

```yaml
# Under spec.services.<name>:
hardware:
  profile: h100
  architecture: amd64
  minGpuMemoryBytes: 68719476736 # 64 GiB
memory:
  gpuMemoryUtilization: 0.75
```

This example checks weights against a 48 GiB budget derived from the declared minimum, then uses 75% of each selected GPU's observed capacity for serving.
It rejects a selected GPU below the declared 64 GiB minimum.
Omit fixed GPU and KV-cache budgets in fractional mode.
Unified-memory profiles reject both `minGpuMemoryBytes` and fractional allocation and retain host-memory reserve checks.
All profiles retain the resident host-memory watchdog.

The [profile catalog](../../crates/nemoclaw-runtime/src/vllm/hardware_profile.rs) uses NVIDIA's [compute-capability table](https://developer.nvidia.com/cuda/gpus) and current [DGX Station specification](https://www.nvidia.com/en-us/products/workstations/dgx-station/), checked on 2026-09-18.
[Profile tests](../../crates/nemoclaw-sdk/tests/hardware_profiles.rs) cover schema and parser agreement, GPU-family mismatches, architecture selection, and memory checks using fixtures.
Inference hasn't been tested for every candidate, model, agent, GPU count, and host ([#12641](https://github.com/NVIDIA/NemoClaw/issues/12641)).

## Diagnosing and Recovering a Stopped Runtime

The managed vLLM supervisor continues checking host memory after the CLI exits.
It stops its inference process on sustained pressure, failed memory observations, startup timeout, or an operator stop, and doesn't automatically restart inference.
The container also stays stopped after a host reboot.
See [host reboot recovery](../build-deploy/usage.md#recovering-after-a-host-reboot).
A native process exit also ends supervision of that process.
When vLLM exits, the stop detail and the apply error include the end of vLLM's output, up to 4 KiB, with the inference key replaced by `[redacted]`.
When one command's OpenTofu diagnostics together exceed 16 KiB, as several failed services' excerpts can, the apply error lists the whole diagnostics that fit, the next one's summary, and how many it left out.
The stop detail stays in `/data/status.json`.
If the cause isn't in the excerpt, read it in the container log.
The model volume retains `/data/status.json` with `phase`, `detail`, `updated` (UTC timestamp), and `pid`.
Phases are `initializing`, `downloading`, `preparing`, `loading`, `ready`, and `stopped`.
Read `detail` with the timestamp.
A `ready` file from an earlier container start doesn't prove current readiness.

Collect diagnostics on the execution host using Docker access to the same engine selected by the deployment.
For SSH placement, connect to that host using the already configured SSH identity.
Don't substitute the client's local Docker daemon.
From any directory, set the engine socket and container name for this deployment:

```sh
model_engine=unix:///var/run/docker.sock
model_container=REPLACE_WITH_WORKSPACE-inference-SERVICE_NAME
docker --host "$model_engine" inspect "$model_container" --format '{{.Id}} {{json .Config.Labels}}'
```

Replace the socket when your selected daemon uses another path, and use the [UID-derived workspace](interfaces.md#selecting-the-gateway-and-workspace) and the service name in the container name.
Confirm the `nemoclaw.nvidia.com/uid` label matches your YAML before collecting its output.
This name and label check helps select diagnostics.
It doesn't authorize manual mutation or adoption of persistent data.

```sh
diagnostic_dir=$(mktemp -d)
docker --host "$model_engine" cp "$model_container:/data/status.json" "$diagnostic_dir/status.json"
docker --host "$model_engine" logs --tail 100 "$model_container" > "$diagnostic_dir/runtime.log" 2>&1
printf 'Diagnostics: %s\n' "$diagnostic_dir"
```

These commands read the selected container, including a stopped container, and write local diagnostic files.
The container log includes supervisor diagnostics and native process output.
vLLM's standard output and error both appear on the container's standard error.
Inspect the log privately before sharing.
If status is missing or the engine is unreachable, retain the original apply error and deployment state.
Failed observation doesn't prove resource absence.

| Stop detail | Recovery decision |
|---|---|
| Host memory pressure | Restore host headroom; reduce only workloads you own or ask the host operator; don't disable protection |
| Memory observation failed or sample stream closed | Restore the host observation prerequisites; increasing a timeout doesn't fix an unreadable memory source |
| Loading exceeded startup budget | Inspect backend output for loading or capacity errors before considering a supported startup-budget change |
| Inference process exited | Diagnose the native error in the detail's final vLLM output or the runtime log, using the selected model and image and the recipe configuration |
| Operator stop or protection trip | Establish why the stop was requested before explicitly resuming inference |

After correcting the conditions, follow [interrupted-operation recovery](../build-deploy/usage.md#recovering-an-interrupted-operation) from the client with the original YAML, bundle, and state directory.
An unfinished OpenShell mutation must first reconcile that exact intent.
A failed runtime apply can accept corrected model or serving settings subject to normal validation, replacement, and durable-storage checks.
For a completed deployment, preview any proposed configuration change and follow the normal runtime replacement rules.
Successful recovery must pass configuration and service readiness checks.
Verify a native agent reply separately using [inference verification](inference.md#verifying-the-result).
No recovery step requires deleting manifests, keys, volumes, or ownership bindings.

The [runtime reporter](../../crates/nemoclaw-runtime/src/vllm/runtime/mod.rs), [supervisor](../../crates/nemoclaw-runtime/src/execution/supervisor.rs), and [provider status reader](../../crates/nemoclaw-provider/src/services/status.rs) define these diagnostics and failure boundaries.

## Configuring Nemotron on an AMD64 GPU Host

[The Nemotron example](../../examples/platforms/podman/vllm/remote/amd64/nemotron-amd64.yaml) declares the pinned NVIDIA Nemotron 3.5 Lightning 30B-A3B NVFP4 model, served name, native parsers, 65,536-token context, one sequence, and 4,096-token batch.
Its source pins and adaptation are recorded in the [vLLM runtime notice](../../image/vllm/NOTICE.md).
It uses `kind: vllm` serving with no preparation recipe.

The example requires an existing OpenShell gateway and a Linux AMD64 Docker host reached through SSH.
The model container must see exactly one NVIDIA GPU, so the host must have one or the service must select one with [`container.gpuDevices`](inference.md#setting-container-limits-and-update-policy).
That GPU needs compute capability at least 9.0, at least 96,000,000,000 bytes of dedicated memory, and driver major 580 or newer.
Follow the [SSH placement prerequisites](remote-service.md), build the [AMD64 runtime image](../build-deploy/build.md#building-a-runtime-image) on a matching host, and load it into the selected Docker daemon.
Replace the zero image digest, SSH alias, gateway endpoint, private publication address, and deployment UID before applying.
Build a compatible OpenClaw sandbox image using the [agent image procedure](../build-deploy/build.md#building-agent-images), replace `sandboxes.<name>.image.ref` with its immutable digest, and load that image into the gateway's Podman daemon.

`hardware` declares the dedicated-GPU requirements.
`memory.gpuMemoryUtilization: 0.75` allocates a fraction of the observed GPU memory and leaves KV-cache sizing to vLLM.
Omit `gpuMemoryGiB` and `kvCacheGiB` in this mode.
Nonzero fixed budgets are rejected.
The hosted runtime checks snapshot weight size against the fraction of the declared minimum GPU memory and checks startup allocation against observed total and free GPU memory.
Host RAM is measured separately: the host reserve (32 GiB by default, at least 6 GiB) plus 20 GiB startup headroom must be available, and the resident host-memory watchdog remains active.
A running service's allocation doesn't count as missing startup headroom during refresh.

The example selects `container.ipc: host`, sharing the execution host's IPC namespace.
Its declared 32 GiB shared-memory setting is retained in the container launch contract.
Host IPC uses the host's existing shared-memory mount.
Omitting `container` preserves private IPC with an 8 GiB shared-memory allocation.
The service uses [generated bearer authentication](inference.md#authenticating-a-managed-vllm-service).

Schema, argument, capacity, SSH observation, and build-platform tests cover these contracts.
They don't establish AMD64 image or GPU inference qualification.
Successful model loading and an agent response remain required on the target host.
