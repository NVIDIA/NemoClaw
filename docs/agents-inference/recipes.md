<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Using Inline Model Recipes

A [vLLM service without a recipe](../../examples/platforms/docker/vllm/dgx-spark/vllm.yaml) needs a pinned image and model snapshot.
Use [the vLLM runtime image build](../build-deploy/build.md#building-a-runtime-image).
When the model needs preparation or serving features supplied by its runtime image, declare `recipe` instead of `hardware` under `spec.services.<name>`.
The recipe supplies the hardware compatibility requirements.
A service can't declare both fields.

The CLI doesn't load recipe code.
Recipe authors package their executables, patches, licenses, and source notices in that image.
The YAML declares their contract.

NemoClaw ships no model-specific recipe images: preparation tools and runtime patches belong to the recipe's authors and to vLLM ([#13472](https://github.com/NVIDIA/NemoClaw/issues/13472)).
Use an image that packages the recipe and declares the contract below.
Model storage must use the [current manifest format](models.md#retained-model-files).
`reuse` doesn't migrate an older model manifest.
All vLLM services use `kind: vllm`.

## Declaration

The contract is inline, with `apiVersion: nemoclaw.nvidia.com/recipe/v1`.
It contains:

- `compatibility`: Target architecture, GPU name, minimum driver and host memory, and required image labels.
  Images must declare `org.nemoclaw.recipe.protocol: v1`.
  Other labels describe required features.
- `preparation` and `verification`: Absolute executable paths inside the image and SHA-256 hashes.
  These are executable files, not shell command strings.
- `resources`: Maximum prepared bytes, preparation memory in GiB, serving GPU budget in bytes, and startup headroom in GiB.
  The serving GPU budget includes the model, caches, and other GPU allocations.
- `serving`: Model name, parser names, cache dtypes, lazy loading, chunked prefill, optional typed compilation settings, the parallel layout, and `VLLM_` environment values.
  `preparedEnvironment` maps environment names to paths relative to the verified preparation directory.
  `.` selects that directory.
- `licenses` and `sourceNotices`: Paths to retained files inside the pinned image.

Recipe memory requirements are checked against measurements from the execution host.
`compatibility.gpu` must belong to the GPU family of a [hardware profile](models.md#choosing-a-hardware-profile).
Other names are rejected.
A recipe's `serving.tensorParallelSize` and `serving.pipelineParallelSize` name the layout its budget was measured on, as vLLM names it.
An omitted size gets vLLM's default of 1, whatever GPUs the service selects.
vLLM checks the layout when it starts, as for a [service without a recipe](models.md#setting-the-parallel-layout).
With a recipe, the service's `serving.speculativeTokens`, from 0 to 3, sets vLLM's MTP speculative decoding through `--speculative-config`.
Zero leaves it off, and services without a recipe must leave it zero.
That profile's memory architecture decides how the serving GPU budget, `resources.gpuMemoryBytes`, is checked.
On dedicated memory, the budget applies to each selected GPU:

| Memory architecture | GPU budget must fit | `--gpu-memory-utilization` | Host available memory at startup |
|---|---|---|---|
| Unified (GB10, RTX Spark N1X) | Host total memory, with `hostReserveGiB` | Budget over host total memory | Budget plus `startupHeadroomGiB` |
| Dedicated (every other profile GPU) | Each selected GPU's total memory, and its free memory at startup; host total memory must cover `hostReserveGiB` | Budget over the largest selected GPU's total memory | `hostReserveGiB` plus `startupHeadroomGiB` |

The runtime rechecks preparation and startup headroom.
The shared resident watchdog continues enforcing the service's memory protection policy after the CLI exits.

Declaring a new hardware combination doesn't constitute live qualification.

An optional `snapshot` carries the exact model file manifest, including sizes and hashes.
Otherwise, the shared downloader resolves the pinned repository and revision.
An optional `reuse` names an existing snapshot directory relative to `/data` and a previous preparation key.

The runtime verifies imported files again before recording the new preparation as complete.

## Execution Protocol

Package the preparation and runtime executables in the pinned image before selecting the recipe.
Both executables receive one JSON request on stdin:

```json
{
  "apiVersion": "nemoclaw.nvidia.com/recipe-execution/v1",
  "modelDirectory": "/data/models/selected-snapshot",
  "outputDirectory": "/data/prepared/KEY.preparing",
  "previousDirectory": null
}
```

`previousDirectory` is a candidate from `reuse`, if declared.
It might not exist.
Preparation owns how to resume its unpublished output.
It must leave previous published data intact.
If a retry changes output names, remove obsolete files or move them out of staging before verification.
The runtime checks only the listed files but publishes the entire staging directory.

Preparation exits successfully after producing candidate files.
Verification independently checks those candidates and returns JSON on stdout:

```json
{
  "files": [
    {
      "name": "packed.bin",
      "size": 12,
      "sha256": "REPLACE_WITH_64_HEX_DIGITS"
    }
  ]
}
```

Names are relative to the staging directory.
Duplicate names, traversal, symlinked output paths, incomplete hashes, and output beyond the declared byte budget fail verification.
The runtime independently hashes the listed files and writes `manifest.json` with the preparation key, file names, sizes, hashes, and modification times.
It then atomically renames the staging directory into place.
`manifest.json` is reserved for the runtime and can't be a recipe output path.

It limits protocol output to 1 MiB and each tool invocation to eight hours.
Tool logs belong on stderr.
Cancellation terminates the owned process group and retains staged data.

The preparation key includes the pinned model identity and inline recipe contract.
Unchanged apply checks the existing output manifest and file metadata without invoking the tools.
Changed or incomplete published data fails observation.
It isn't treated as absent or silently rebuilt.

## Plan, Apply, and Retention

Plan validates declarations and observes hardware, state, and retained files.
It never runs preparation or verification executables.
Apply checks the pinned image capabilities and packaged files, downloads or reuses the snapshot, prepares and verifies data, then starts vLLM through the shared supervisor.

Model-specific recovery, such as reusing earlier prepared files, belongs to the recipe's own tools, not the shared preparation lifecycle.

Changing to a recipe-capable image can replace the inference container.
Existing ownership, generation, and storage checks still apply.
This doesn't authorize adopting another deployment's volume.
Destroy retains model and prepared storage as before.

Recipe execution adds no exception to the distinction between failed observation and confirmed resource absence.

Old model-specific backend configurations and native-agent state are unsupported.
The current container limits and live hardware qualification still target NVIDIA DGX Spark.
Removing model-specific code doesn't qualify another GPU.

Recipe declarations are trusted deployment input, and the pinned runtime image must be reviewed with its tools and dependencies.
The executable hash is an additional identity check, not a sandbox for recipe code.
Recipe authors must version the contract when preparation semantics change, including changes to helper code used by their executable.

The complete declaration participates in the preparation key, so even serving-only edits currently change that key.
