<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Authoring Deployment YAML With Onboarding

Use `nemoclaw onboard` to write YAML for a separate deployment.
Onboarding assigns a fresh `metadata.uid`, even when you start from a template.
It does not plan, apply, pull images, or create deployment state.

## Starting Onboarding

After you [install the CLI and verify its version](install.md), run onboarding in an interactive terminal.
Onboarding requires a terminal on standard input and standard error.
It does not load OpenTofu or need a deployment state directory.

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
   Pi starts with its [terminal UI](../agents-inference/interfaces.md#pis-terminal-ui), and onboarding asks for the model's maximum response tokens and context window, which Pi needs for a model it doesn't ship.
   A release or release candidate CLI selects the harness's image from its release, so onboarding does not ask for an image.
   To change the image, choose another harness, or name the image for that harness in your template.
4. Answer the remaining questions. Each screen lists its keys: **Enter** accepts suggested text, **Tab** copies it for editing, and **Ctrl+O** omits an optional answer.
   As an alternative, press **Ctrl+D** after harness selection to try the remaining suggestions. If onboarding cannot confirm them, it explains why and leaves the remaining questions open.
   Ctrl+D confirms the image only when the image is already on the engine, and a release image usually is not pulled yet.
   **Esc** exits without saving.

## Selecting Network Presets

For OpenClaw and Hermes, the network checklist offers `github`, `npm`, `pypi`, `huggingface`, `brave`, `weather`, and `public-reference`.
Use **Up/Down** to move, **Space** to toggle selections, and **Enter** to continue.
All presets start unchecked. Leaving them unchecked preserves the existing access.
The Brave preset permits network access; it does not configure search or credentials.

Large selections can currently fail during apply because NemoClaw stores the policy input in an OpenShell annotation with an 8,192-byte value limit.
Selecting all seven presets exceeded that limit in testing; GitHub, npm, and PyPI together passed on both harnesses.
The limit depends on the complete policy input, including supplied grants, rather than a fixed number of presets.
Select fewer presets until [the provider snapshot storage fix](https://github.com/NVIDIA/NemoClaw/issues/15363) is delivered.
If apply fails, it can retain deployment resources; follow [deployment recovery](../build-deploy/usage.md#updates-and-recovery) with the original state directory.

Each selection writes two ordinary named grants: `<preset>` for the agent and `<preset>-tools` for the preset's command line tools.
Both grants use the same endpoint restrictions.
Review lists the grants in the **Network** row, and export retains them.
The executable paths match the shipped OpenClaw and Hermes images; review them before switching to an image with a different layout.

Supplied grants are preserved. If either generated grant name already exists, including in `grantRefs`, that preset is unavailable; rename the supplied grant or edit network access manually.
Deselecting a preset removes only the grants added by the current authoring session.
When you reopen saved YAML as a template, its grants are supplied configuration; onboarding does not infer earlier preset selections.
Templates with an explicit policy or `policyRef`, and gateways whose policy is managed by APF, skip the checklist and retain their policy.

## Target Checks

Onboarding checks responding Docker and Podman engines, the selected image and its harness metadata, and the selected route's model catalog.
For a managed gateway, it also checks engine prerequisites.
These reads do not change the target.
If a template uses an external Docker or Podman gateway, specify the image inspection engine in `spec.gateway.target.docker.engine` or `spec.gateway.target.podman.engine`.
Without it, onboarding cannot verify the image on the selected engine.

Release and release candidate CLIs read the agent images of their release from its `version-pins.json` on GitHub.
When the release lists one image for the selected harness, onboarding selects it. A template's own image for the harness it names is suggested instead, so you can keep it.
Onboarding asks for the image when the CLI is not a release build, when the pins are unavailable or name another release or Fabric revision, or when the release lists several images for the harness.
The question offers the template's own image for the harness and the engine's images that install the harness. When it has no images to offer, it accepts a typed digest.
A release image has not been pulled or validated on your engine. Apply can pull the digest and check it.

For a managed vLLM, Ollama, llama.cpp, or NIM service on a managed Docker gateway, onboarding also lists the engine's [runtime images](../build-deploy/build.md#building-a-runtime-image) for that service, newest first, by their `org.nemoclaw.backend` label and repository digest.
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
4. Press **Tab** on the review screen to show the complete YAML under **Configuration file**.
5. Inspect the YAML.
   Onboarding can omit settings that the deployment uses by default, such as the network tier.
   The summary describes the resulting default network access.
6. Press **Enter** on the review screen to save.
   Saving runs neither `plan` nor `apply`. The CLI prints commands for the saved path so you can run them separately.
   It repeats missing credential references and names the first operation that needs each one.
   Interactive apply prompts for missing required values with hidden terminal input; non-interactive runs require them in the environment.

## Planning the Saved Configuration

The new file describes a deployment but does not create it.

1. Choose a state directory that no other deployment uses.
2. Provide the [credentials that plan requires](../reference/cli.md#credential-resolution) through a protected environment facility.
   Plan can defer missing credentials that only apply requires.
   Keep credential values out of YAML.
3. Follow [planning and applying a deployment](../build-deploy/usage.md#planning-and-applying) with the saved YAML.

For command syntax, refer to the [CLI reference](../reference/cli.md).
