<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Authoring and Launching a Deployment With Onboarding

Use `nemoclaw onboard` to author deployment YAML, preview the plan, and optionally launch the deployment in one flow.
Onboarding assigns a fresh `metadata.uid`, even when you start from a template.
Pass `--write-only` to save YAML without running `plan` or `apply`, loading a runtime bundle, or creating deployment state.

## Starting Onboarding

After you [install the CLI and verify its version](install.md), run onboarding in an interactive terminal.
Onboarding requires a terminal on standard input and standard error.
With `--write-only`, it does not load OpenTofu or need a deployment state directory.

If you plan to use a managed Docker or Podman gateway, start the engine so onboarding can check it.
To deploy OpenClaw or Hermes from a release bundle with local Docker, follow [Deploying Your First Agent](first-deployment.md).
To build from a checkout, follow [Onboarding From Source](from-source.md) on Apple silicon or WSL2.

1. Choose an unused output path in an existing directory.
   The default is `deployment.yaml` in the current directory.
   Onboarding never overwrites an existing file.
2. Start onboarding with one of these commands.
   Without a template, suggestions start with OpenClaw, a managed Docker gateway, and NVIDIA Endpoints inference.

   ```sh
   nemoclaw onboard --output my-deployment.yaml
   ```

   With a template, its values become suggestions for a new deployment.
   The file must describe exactly one sandbox.
   Onboarding does not edit the template or preserve its comments and formatting.

   ```sh
   nemoclaw onboard single-sandbox-template.yaml --output my-deployment.yaml
   ```

3. Select a harness. The menu offers OpenClaw, Hermes, Pi, and any other harness named in your template. A menu entry does not establish qualification.
   OpenClaw images built from this checkout save selected preferences and decisions locally by default.
   Review [local memory and how to disable it](../agents-inference/agents.md#local-memory-in-openclaw) before applying the deployment.
   Pi starts with its [terminal UI](../agents-inference/interfaces.md#pis-terminal-ui), and onboarding asks for the model's maximum response tokens and context window, which Pi needs for a model it doesn't ship.
   A release or release candidate CLI selects the harness's image from its release, so onboarding does not ask for an image.
   To change the image, choose another harness, or name the image for that harness in your template.
4. Answer the remaining questions. Each screen lists its keys: **Enter** accepts suggested text, **Tab** copies it for editing, and **Ctrl+O** omits an optional answer.
   On menus with nine or fewer entries, press **1**–**9** to choose an entry and continue (or toggle it in a checklist).
   On longer single-choice menus, press **/** to filter choices by text and **Esc** to close the filter.
   When typing an answer, **Left Arrow** moves the cursor through your text (with nothing typed, it goes back); press **Shift+Tab** or **Alt+Left Arrow** to return to the previous question while typing.
   As an alternative, press **Ctrl+D** after harness selection to try the remaining suggestions. If onboarding cannot confirm them, it explains why and leaves the remaining questions open.
   Ctrl+D confirms the image only when the image is already on the engine, and a release image usually is not pulled yet.
   While you type a custom answer, **Esc** leaves the text field.
   Before you answer anything, **Esc** quits when no filter is open. After you answer a question, **Esc** asks you to confirm first. Either way, onboarding exits without saving and says that nothing was saved.

Set `REDUCED_MOTION` or `CI` to a non-empty value other than `0` or `false` to disable TUI animations.
Set `NO_COLOR` to any non-empty value to disable terminal colors and inline terminal logo graphics; an empty `NO_COLOR` behaves like unset.

## Using Express on DGX Spark and DGX Station

On a DGX Spark or DGX Station, onboarding without a template can offer Express, which writes the OpenClaw deployment that CI applies and checks for an agent reply on that platform, as the `SPARK-OPENCLAW` and `STATION-OPENCLAW` rows of the [deployment scenarios](../../examples/scenarios.md) describe.
Express uses [managed vLLM](../agents-inference/models.md) with NVIDIA Nemotron 3 Super 120B-A12B NVFP4 on DGX Spark and NVIDIA Nemotron 3.5 Super VL 120B-A12B NVFP4 on DGX Station.
It doesn't install drivers, Docker, or the NVIDIA Container Toolkit; prepare the host first, as the [Nemotron Super guide](../../examples/guides/nemotron-super.md#prepare-the-target-host) describes.

Onboarding offers Express when all of the following are true:

- The machine's firmware identifies it as a DGX Spark or DGX Station, and it runs Linux on ARM64.
- A local Docker engine answers on a Unix socket.
- `nvidia-smi` shows exactly one GPU of the platform's family: a GB10 on DGX Spark, or a GB300 on DGX Station.
- That GPU and the host meet the platform's [hardware profile](../agents-inference/models.md#choosing-a-hardware-profile), including the driver version and, on DGX Spark, host memory.

On a DGX Spark or DGX Station that doesn't qualify, the welcome screen names the check that failed, and onboarding continues step by step.

1. Start onboarding without a template.

   ```sh
   nemoclaw onboard --output my-deployment.yaml
   ```

2. On the welcome screen, press **Enter** for Express, or **G** to choose step by step.
3. Choose an image if prompted. On a release or release candidate CLI, onboarding selects the release's OpenClaw image when the release lists exactly one. For the vLLM runtime image, or for OpenClaw on a non-release build, onboarding selects a sole matching image on the Docker engine, asks you to choose when the engine holds several, or falls back to the release's vLLM runtime image when the engine holds none.
4. Review the summary and press **Enter** to save.

The saved file targets the Docker engine that answered, leaves ports and the gateway network at their defaults, and adds the [Balanced network tier](#choosing-a-network-tier).
On a DGX Station that also shows a display GPU, the file selects the GB300 by UUID in the model service's `container.gpuDevices`, so it is specific to that machine.
The first apply downloads the model weights before the agent starts.
To skip the offer, run `nemoclaw onboard --no-express`; to start Express without the offer, or learn why the machine doesn't qualify, run `nemoclaw onboard --express`.
With `--no-express`, onboarding still reads the GPUs to decide whether to offer a [local NVIDIA NIM](#running-a-local-nvidia-nim); press Esc to skip that read.

## Running a Local NVIDIA NIM

The provider question can offer **Local NVIDIA NIM**, which serves the model from a [native NIM](../agents-inference/models.md#native-nim-candidate) on this machine's GPU instead of a hosted endpoint, as NemoClaw v0's experimental local NIM choice did.
It is offered for OpenClaw, the harness its models are qualified with, when the gateway is managed and runs on this machine's local Docker engine; Podman, a remote engine, and a cluster don't run it.

Onboarding reads the machine's GPUs with `nvidia-smi` and offers each qualified model that one GPU runs:

| Model | Requirements |
|---|---|
| Nemotron 3 Nano 30B, FP8 (default) | Linux on AMD64 with at least 32 GiB of memory; one NVIDIA GPU with 40 GiB of memory, compute capability 8.9 or later, and driver 580 or later |
| Llama 3.1 8B Instruct, BF16 | The same |

Onboarding checks only these.
When the service starts, it also needs the following, and apply stops before the model download if they're missing:

- 40 GiB of free memory on the GPU and 52 GiB of available host memory.
- Free disk where Docker keeps its volumes: 56 GiB for Nemotron 3 Nano and 48 GiB for Llama 3.1 8B, which is the model cache plus 16 GiB.
- The NVIDIA Container Toolkit, so Docker can give the container the GPU.

If the GPUs can't be read, you skip the GPU check with Esc, or no model fits, the provider question doesn't offer Local NVIDIA NIM and says why, and it names each model that doesn't fit.
On a machine with several GPUs, the saved file selects the GPU that was checked by UUID in the service's `container.gpuDevices`, so the file is specific to that machine.

Choosing Local NVIDIA NIM does the following:

- Replaces the route's hosted provider with a `local-nim` service and a provider that refers to it.
- Writes the model's qualified service settings, and the agent settings it was qualified with: only the read and write tools, no bundled skills, tool search, or Code Mode, a 2,048-token output limit, and temperature 0.
- Asks for the absolute path of a file on the Docker host that holds your NGC API key, readable by UID 1000. NIM reads the key to download the model; the YAML holds only the path. Onboarding refuses a file that doesn't exist, doesn't hold a single key, or that UID 1000 can't read, and says how to fix it; it doesn't check that NGC accepts the key.
It accepts a file it can't look at itself, such as one under `/root`, since Docker mounts the file as root.
With rootless Docker, or Docker that remaps user namespaces, UID 1000 in the container is another user on the host, so make the file readable by that user.
Onboarding skips the owner check for a rootless Docker socket under `/run/user/`, and can't tell when Docker remaps user namespaces.
- Asks for the NIM image. Releases don't publish NIM images, so [build the image for the model](../build-deploy/build.md#building-a-runtime-image) with NGC access. Onboarding offers only images built for the chosen model.

Choosing a hosted provider afterwards restores the provider and agent settings that Local NVIDIA NIM replaced, except settings you changed while it was chosen.
Switching the agent away from OpenClaw does the same, and then asks for the provider again; if another route has since made that provider a managed vLLM or Ollama service, the route uses that service and its model.
Choosing a managed vLLM or Ollama service afterwards also removes the NIM, and choosing Local NVIDIA NIM after one of them replaces that service.
Choosing another NIM model keeps the NGC key file and asks for an image built for that model.
If you choose Local NVIDIA NIM again, onboarding keeps the NGC key file you gave it, and the image too if the model is the same.
While Local NVIDIA NIM is chosen, onboarding refuses a gateway it can't run beside; choose another provider first.
Ctrl+D doesn't fill in the rest while Local NVIDIA NIM is chosen, because NIM has no model catalog to confirm the suggestions against; answer the remaining questions instead.
A template that already defines a NIM keeps its model and service settings as written; changing its model to a qualified one rewrites only the service's model settings and asks for an image built for it.
Onboarding doesn't ask for that route's provider, because replacing a template's NIM means editing the template.
One local NIM serves one route; choosing it on one route leaves the others as they were, except that routes sharing a managed vLLM or Ollama service with it go back to the hosted NVIDIA provider and ask for their provider again.
A template that already runs a NIM on any route isn't offered a second one, since each needs its own GPU budget.
Choosing the local NIM again after switching away keeps the model chosen before, when this machine still runs it.
The first apply downloads the model into the service's cache before the agent starts.

NemoClaw v0 also listed the following NIM models, which v1 doesn't offer:

| NemoClaw v0 model | In v1 |
|---|---|
| Nemotron 3 Super 120B | Use [Express](#using-express-on-dgx-spark-and-dgx-station) with managed vLLM on DGX Spark or DGX Station |
| Llama 3.3 Nemotron Super 49B | Not offered |
| Llama 3.1 Nemotron 70B | Not offered |

NemoClaw v0 listed Nemotron 3 Nano with 8 GB of GPU memory, which is its need per GPU when split across eight GPUs; on one GPU, its FP8 profile needs 34 GB.

## Choosing a Network Tier

For OpenClaw and Hermes, onboarding first asks for a network tier, which picks the presets the checklist starts with:

| Tier | Starting presets |
|---|---|
| Restricted | None; adds no access beyond what the template supplies |
| Balanced (default) | `npm`, `pypi`, `huggingface`, `brave` |
| Custom | None; choose each preset on the next step |

The tier only fills in the checklist. Review names the tier while the checklist still holds its presets. The saved file holds the resulting grants and no tier name, so editing grants later works the same whichever tier you chose.
When the template already supplies grants, the suggested tier is Custom so its access is kept as is, and a tier never adds a preset whose grant name the template already uses.

Restricted and Balanced match the NemoClaw v0 tiers of the same names, except that Balanced leaves out Homebrew, which the v1 images do not include.
The Open tier is not offered yet, because its presets exceed the policy size limit described below.
NemoClaw v0's Personal tier needs an OpenShell change to allow any public host, and messaging access is set up with messaging channels.
Express onboarding applies Balanced without asking, as NemoClaw v0's non-interactive onboarding did; run `nemoclaw onboard --no-express` to choose another tier.

## Selecting Network Presets

For OpenClaw and Hermes, the network checklist offers `github`, `npm`, `pypi`, `huggingface`, `brave`, `weather`, and `public-reference`.
Use **Up/Down** to move, **Space** to toggle selections, and **Enter** to continue.
The checklist starts with the chosen tier's presets checked. Leaving all presets unchecked preserves the existing access.
The Brave preset permits network access; it does not configure search or credentials.

Large selections can currently fail during apply because NemoClaw stores the policy input in an OpenShell annotation with an 8,192-byte value limit.
Selecting all seven presets exceeded that limit in testing; GitHub, npm, and PyPI together passed on both harnesses.
The limit depends on the complete policy input, including supplied grants, rather than a fixed number of presets.
Select fewer presets until [the provider snapshot storage fix](https://github.com/NVIDIA/NemoClaw/issues/15363) is delivered.
If apply fails, it can retain deployment resources; follow [deployment recovery](../build-deploy/usage.md#updates-and-recovery) with the original state directory.

Each selection writes two ordinary named grants: `<preset>` for the agent and `<preset>-tools` for the preset's command line tools.
Both grants use the same endpoint restrictions.
Review lists the grants in the **Internet** row, and export retains them.
The executable paths match the shipped OpenClaw and Hermes images; review them before switching to an image with a different layout.

Supplied grants are preserved. If either generated grant name already exists, including in `grantRefs`, that preset is unavailable; rename the supplied grant or edit network access manually.
Deselecting a preset removes only the grants added by the current authoring session.
When you reopen saved YAML as a template, its grants are supplied configuration; onboarding does not infer earlier preset selections.
Templates with an explicit policy or `policyRef`, and gateways whose policy is managed by APF, skip the checklist and retain their policy.

## Target Checks

Onboarding checks responding Docker and Podman engines, the selected image and its harness metadata, and the selected route's model catalog.
For a managed gateway, it also checks engine prerequisites.
These reads do not change the target.
Without a template, when another deployment or program already holds the gateway's default port, 17681, on this machine, onboarding sets the managed gateway's `port` to the first free port above it, so a second deployment's first plan doesn't fail on the port.
If a template uses an external Docker or Podman gateway, specify the image inspection engine in `spec.gateway.target.docker.engine` or `spec.gateway.target.podman.engine`.
Without it, onboarding cannot verify the image on the selected engine.

Release and release candidate CLIs read the agent images of their release from its `version-pins.json` on GitHub.
When the release lists one image for the selected harness, onboarding selects it. A template's own image for the harness it names is suggested instead, so you can keep it.
Onboarding asks for the image when the CLI is not a release build, when the pins are unavailable or name another release or Fabric revision, or when the release lists several images for the harness.
The question offers the template's own image for the harness and the engine's images that install the harness. When it has no images to offer, it accepts a typed digest.
A release image has not been pulled or validated on your engine. Apply can pull the digest and check it.

For a managed vLLM, Ollama, Ollama proxy (`ollamaProxy`), llama.cpp, or NIM service on a managed Docker gateway, onboarding also lists the engine's [runtime images](../build-deploy/build.md#building-a-runtime-image) for that service, newest first, by their `org.nemoclaw.backend` label and repository digest.
On a Linux host with a managed Docker gateway, guided onboarding also offers **Managed vLLM (local GPU)** and **Managed Ollama (local GPU)** in the provider menu when the host's GPU and memory match a qualified catalog entry, and **Reuse local Ollama (existing daemon)** when a local loopback Ollama daemon reports installed models on `/api/tags`.
An image is listed only if it also carries the labels the service requires, such as the bearer authentication labels for a service with `authentication`. When the engine holds images it cannot list, the question says why.
When the engine holds none, a release or release candidate CLI offers the release's runtime image from `version-pins.json`.
If the template already names a non-placeholder image digest, onboarding keeps it as the default choice; otherwise it selects a sole image, unless the engine holds images it cannot list, and names it on the next question, where pressing **Left Arrow** returns to the image menu and **Type another image** lets you enter a custom digest.
A service with SSH placement runs on another host, so onboarding doesn't list images for it.
Refer to [provider discovery](../reference/provider.md#engine-and-fabric-discovery) for the read contracts.

## Reviewing and Saving the YAML

Review shows the agent, model and provider per route, credential variable names and availability, placement, image and target checks, network access, any web search, and the output path.
The file names credential variables, not values.

1. Review the summary for conflicts and unverified checks.
   A confirmed conflict blocks saving. An unverified check can leave an advisory that allows saving, but does not establish that the deployment will run.
   If an image that onboarding selected conflicts with the configuration, onboarding asks for another image. If you chose the image, the conflict stays in review.
2. Press **Left Arrow** to return to the questions if an answer needs to change.
3. Correct any answer that caused a conflict.
4. Press **Tab** on the review screen to expand **Show YAML** and see the complete file.
5. Inspect the YAML.
   Onboarding can omit settings that the deployment uses by default, such as `network.tier: isolated`.
   The summary describes the resulting default network access.
6. Press **Enter** on the review screen to save.
   - By default, onboarding runs `plan` against the saved file, shows a concise summary of what will start, and asks `Launch NAME now? [y/N]` before running `apply`.
   - Confirming runs `apply` and prompts with hidden terminal input for any credentials missing from the environment. The prompt shows where to get the key when the provider has a key page, and asks again on an empty answer. Onboarding then prints interactive access commands (terminal UI, dashboard, and sandbox shell), and offers to open the terminal UI or start a foreground dashboard port forward.
   - Declining keeps the saved YAML and prints the `nemoclaw apply` command for later.
   - If `plan` or `apply` fails or is interrupted after saving, the YAML stays on disk, the output names the saved file and retry command, and `nemoclaw diagnostics` captures the failed setup.
   - Pass `--write-only` to save the YAML and exit without running `plan` or `apply`, and pass `--verbose` to show full `plan` and `apply` resource details.

## Planning and Applying Separately

When you use `--write-only` or decline `apply` after previewing, the saved file describes a deployment without creating it.

1. Choose a state directory that no other deployment uses.
2. Provide the [credentials that plan requires](../reference/cli.md#credential-resolution) through a protected environment facility.
   Plan can defer missing credentials that only apply requires.
   Keep credential values out of YAML.
3. Follow [planning and applying a deployment](../build-deploy/usage.md#planning-and-applying) with the saved YAML.

For command syntax, refer to the [CLI reference](../reference/cli.md).
