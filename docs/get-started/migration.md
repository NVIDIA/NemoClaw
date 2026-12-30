<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Evaluating NemoClaw Agent Configs Alongside NemoClaw v0

Choose how to prepare YAML for a separate deployment. Leave your NemoClaw v0 tools, configuration, and state untouched.

- [Author fresh YAML](onboard.md) if you want to start from CLI suggestions or do not have the report-capable v0 exporter.
- [Start from a configuration export](#starting-from-the-earlier-export) if your v0 CLI supports the report-capable exporter and you want to compare settings.

Neither path adopts the earlier deployment, upgrades it in place, or transfers native data.
The harness owns its data format, and the platform owns its storage. NemoClaw provides no data rollback between the two deployments.

This guide and [current limits](../resources/limits.md) describe current support.
The [roadmap milestones](https://github.com/NVIDIA/NemoClaw/milestones) track planned work, including [planned NemoClaw v0 features for Agent Configs](https://github.com/NVIDIA/NemoClaw/milestone/14).
Milestone placement alone does not promise a delivery date.

## Mapping the User Task

Choose the current owner of the task rather than translating earlier CLI commands literally.

| Earlier task | Current destination |
|---|---|
| Install with npm | [Install the v0.1.0 native bundle](install.md) |
| Interactive onboarding and agent-specific aliases | `nemoclaw onboard` writes deployment YAML for the one `nemoclaw` CLI; see the [onboarding guide](onboard.md) |
| `launch`, `status`, `doctor`, `backup-all`, or `rebuild` | No equivalent commands; the [CLI reference](../reference/cli.md) lists the current ones |
| Imperative inference or sandbox changes | [Desired-state lifecycle](../build-deploy/usage.md), with explicit update/replacement limits |
| Export configuration (`config export`) | `nemoclaw export`; see [CLI reference](../reference/cli.md) and [state](../build-deploy/state.md) |
| Configure agents, dashboards, or tools | [Agent runtimes](../agents-inference/agents.md) and [interfaces](../agents-inference/interfaces.md) |
| Configure heartbeats | No equivalent: the OpenClaw image runs OpenClaw 2026.11.13, which retired `agents.defaults.heartbeat`; an agent that sets `harness.settings.agents.defaults.heartbeat` fails to start with `openclaw_unsupported_heartbeat` |
| Run custom tools and applications used by the agent inside its sandbox | Package tools and dependencies in a [derived agent image](../build-deploy/derived-images.md); use [mounted volumes](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes) for scripts and persistent data. Configure and verify background-service startup and restart separately. |
| Integrate the TypeScript lifecycle package | [Rust SDK](../reference/sdk.md); no compatible TypeScript package is provided |
| Install policy presets, approve network requests interactively, or explain policy to an agent | Choose a [network tier](onboard.md#choosing-a-network-tier) and portable network presets during `nemoclaw onboard` for OpenClaw or Hermes, or declare [named grants or an explicit policy](../security/sandbox-network.md#choosing-a-policy); managed approval and explanation aren't planned ([#12651](https://github.com/NVIDIA/NemoClaw/issues/12651)); OpenShell's policy advisor owns both |
| Use Okta/Entra runtime identity and OAuth refresh | [Register an OpenShell OAuth-refresh provider](../agents-inference/oauth-refresh.md); its manual attachments and refresh material are outside exported deployment YAML |
| Snapshot, restore, upload/download, or transfer history | The platform owns backup and transfer of [mounted agent-data volumes](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes); [carry workspace files forward](#carrying-workspace-files-forward) through the platform operator; native conversation continuity has harness-specific limits |
| Manage messaging, MCP servers, or arbitrary plugins | Messaging: [connect Slack, Discord, Telegram, or Microsoft Teams](../agents-inference/messaging.md), with other channels in [#12037](https://github.com/NVIDIA/NemoClaw/issues/12037); NemoClaw doesn't manage MCP servers; see [additional agent integrations](../agents-inference/agents.md#additional-agent-integrations) |
| Provision a model router, managed NIM/llama.cpp, or distributed inference | Managed [llama.cpp](../agents-inference/models.md#serving-a-pinned-gguf-with-llamacpp) and [native NIM candidate with qualification limits](../agents-inference/models.md#native-nim-candidate): [#14556](https://github.com/NVIDIA/NemoClaw/issues/14556), which onboarding offers as [Local NVIDIA NIM](onboard.md#running-a-local-nvidia-nim) ([#15378](https://github.com/NVIDIA/NemoClaw/issues/15378)); distributed inference: [#12641](https://github.com/NVIDIA/NemoClaw/issues/12641); the Model Router was retired ([#14066](https://github.com/NVIDIA/NemoClaw/issues/14066)), so configure Switchyard routing through [Hermes Relay](../agents-inference/agents.md#hermes-relay-tracing) |
| Trust private endpoint hosts with `NEMOCLAW_TRUSTED_PRIVATE_HOSTS` | No equivalent: OpenShell's network policy decides which private destinations a sandbox can reach; see [preparing an external endpoint](../agents-inference/inference.md#preparing-an-external-endpoint) |
| Install a telemetry collector or reuse Deep Agents trace-export setup | NemoClaw doesn't provision collectors or export Deep Agents traces; [Hermes Relay tracing](../agents-inference/agents.md#hermes-relay-tracing) writes trace artifacts in the sandbox |

## Keeping Deployment Identities Separate

Use a fresh deployment UUID, separate state directory, and resource names/endpoints that don't collide with the earlier deployment.
Copying YAML doesn't migrate native settings or conversations, and reusing names doesn't transfer ownership.
Use the [field reference](../reference/configuration.md) from the bundle's source revision with its matching schema and images built for the selected features.

The [validator](../../crates/nemoclaw-sdk/src/config/validation.rs) rejects unsupported combinations, and [state validation](../../crates/nemoclaw-sdk/src/state/mod.rs) rejects incompatible retained intent.
These checks aren't a conversion mechanism.

## Starting From the Earlier Export

NemoClaw v0's `nemoclaw config export` writes NemoClaw Agent Configs YAML for one sandbox.
The report-capable exporter assigns a new UUID but keeps the earlier gateway port and writes an image placeholder.
If your version of NemoClaw v0 does not include the report-capable exporter, skip export and [author separate deployment YAML](onboard.md) using the settings you can carry over.
Work from a copy of the export, not the running deployment's files.
The [detailed field mappings](../../.agents/skills/nemoclaw-v0-migration/SKILL.md#5-handle-each-report-entry) cover settings that need harness-specific decisions.

1. On the NemoClaw v0 host, export the sandbox using a CLI that includes the [report-capable exporter](https://github.com/NVIDIA/NemoClaw/pull/14602) from revision `7892283831683e8b8b7a167b5cf1006d7bc262a5`:

   ```sh
   nemoclaw config export SANDBOX --output v0-export.yaml
   ```

   File output requires Linux; on other hosts use `--output -` and redirect it.
   A refused export writes no YAML and prints one `<field> (<category>): <reason>` line per capability it cannot carry, such as messaging.
   An exporter without host mount reporting also refuses a sandbox with read-only host mounts; [Choosing the Files](#choosing-the-files) shows how to find those mounts instead.
   If export refuses, use the [task map](#mapping-the-user-task) to decide whether a fresh configuration meets your needs.
2. Check the first line for `# nemoclaw-export-report: 1`. If the marker is absent, stop and [author fresh YAML](onboard.md) instead.

### Separating the Exported Configuration

Use a separate copy, identity, and state directory so the earlier deployment stays untouched.

1. Copy the export to a new `deployment.yaml`. Edit only this copy.
2. Set `metadata.uid` to a fresh UUID from `uuidgen`.
3. Choose a state directory for the new deployment only.
4. Set a free gateway port in the gateway's compute target. The export keeps the earlier gateway's port.
5. Check the gateway subnet for overlap. If it overlaps, set an unused `networkCIDR` in the target. Any managed service names and published ports also need to avoid collisions.

### Adapting the Image and Settings

Use the report to decide which settings make sense for the new image and deployment.

1. Replace the sandbox's `image.ref` placeholder with a digest from the matching release or [build the image](../build-deploy/build.md#building-agent-images) from the bundle's revision.
2. Match `harness.kind` to the selected image's exact adapter ID. For example, use `nvidia.fabric.openclaw` for the release OpenClaw image.
3. Adapt any explicit policy to the selected image. Use its runtime settings for `filesystem_policy`, `process`, and `landlock`. Keep intended egress rules only where the paths and endpoints still match the new image and deployment. Refer to [image-specific policy checks](../../.agents/skills/nemoclaw-v0-migration/SKILL.md#6-check-the-rest-of-the-document).
4. Review each report entry. Use the [field mappings](../../.agents/skills/nemoclaw-v0-migration/SKILL.md#5-handle-each-report-entry) and the selected image's adapter descriptor to identify settings you can carry over. For example, do not copy v0 sandbox proxy settings or OpenClaw reasoning overrides into Agent Configs. Export does not carry native data or manually attached OAuth refresh material.
5. Record the settings you cannot carry over. If you need any of those settings, keep the earlier deployment available.
6. To keep files from NemoClaw v0, prepare their storage as [Carrying Workspace Files Forward](#carrying-workspace-files-forward) describes.
7. [Evaluate the new deployment](#evaluating-v1-beside-the-existing-deployment) with its own YAML and state directory.

The skill lists the harnesses and revisions it has been run with.
Deep Agents exports and exports with managed inference services are untested.

## Carrying Workspace Files Forward

Export copies no files.
To keep OpenClaw workspace and memory files, scripts, and skills from NemoClaw v0, ask the platform operator to copy them to storage that the new deployment mounts.
Conversations, session databases, pairing state, Hermes's persona and memory, and credential stores [stay in NemoClaw v0](#leaving-native-data-in-nemoclaw-v0).
This section covers OpenClaw and Hermes sandboxes.

### Choosing the Files

Start from the known locations for the earlier sandbox's harness.
Then decide which other files the work needs, such as scripts, data, or project folders under `/sandbox`.

| NemoClaw v0 location | Contents | Destination in Agent Configs |
|---|---|---|
| OpenClaw `/sandbox/.openclaw/workspace/` | `SOUL.md`, `USER.md`, `IDENTITY.md`, `AGENTS.md`, `TOOLS.md`, `MEMORY.md`, the `memory/` notes, and the `skills/` that `nemoclaw <name> skill install` added | The workspace volume at `/sandbox/workspace`, which the OpenClaw adapter sets as OpenClaw's workspace; OpenClaw loads its `skills/` as workspace skills |
| OpenClaw `/sandbox/.openclaw/workspace-<name>/` | A named agent's workspace files | The workspace volume of the sandbox that runs that agent |
| Hermes `/sandbox/.hermes/skills/<name>/` | A skill that `nemoclaw <name> skill install` added; Hermes's bundled skills in the same folder stay | A volume of skills that the agent lists, as [skills on a mounted volume](../agents-inference/agents.md#skills-on-a-mounted-volume) describes |
| A host directory from `nemoclaw onboard --host-mount` | Host files that the sandbox read live, read-only | A volume or PVC mounted read-only at the same target |
| Paths that you choose | Scripts and data | The workspace volume or another mounted volume |

Leave out `POLICY.md`: NemoClaw v0 writes it from its network policy.
If the agent sets `instructions.system`, the pinned OpenClaw adapter [sets](https://github.com/NVIDIA/NeMo-Fabric/blob/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/adapters/python/openclaw/src/nemo_fabric_adapters/openclaw/adapter.py#L1622-L1623) OpenClaw's `contextInjection` to `never`.
OpenClaw then doesn't add the workspace files to the prompt, but the agent can still read them with its tools.

To find host mounts, read the export report's `omitted hostMounts` line, which lists each host directory, its target in the sandbox, and `readOnly: true`.
If your exporter refuses the sandbox because of host mounts instead, run `nemoclaw <name> status` on the NemoClaw v0 host: its `Host mounts` section lists each source and target.

### Declaring the Destination Storage

Declare each volume in the sandbox's `driverConfig`, and allow driver configuration on the gateway.
If the YAML already lists `driverConfig.docker.mounts`, such as the search plugin volume that an export can write, add the new entries to that list.
In this fragment for a managed Docker gateway, `assistant-workspace` holds the workspace files and `assistant-reference` replaces a host mount at `/sandbox/reference`:

```yaml
gateway:
  management: managed
  config:
    openshell.drivers.docker:
      allow_driver_config: true
sandboxes:
  assistant:
    driverConfig:
      docker:
        mounts:
          - type: volume
            source: assistant-workspace
            target: /sandbox/workspace
            read_only: false
          - type: volume
            source: assistant-reference
            target: /sandbox/reference
            read_only: true
```

Mount the workspace writable so that the agent can update its files.
To also keep the new deployment's native state across sandbox replacement, mount `/sandbox/artifacts` as [mounted volumes](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes) describes.
Mount storage that replaces a host mount read-only at the same target, as NemoClaw v0 did.
If that target is `/sandbox/workspace`, `/sandbox/artifacts`, or `/sandbox/plugins`, which the deployment can already mount, choose another target or copy the files into a subfolder of the writable workspace volume.
The copy is a snapshot: unlike a host mount, it doesn't show later changes to the host directory.
The deployment YAML names only the volumes; keep file contents and credential values out of it.

The platform operator must create each volume before you apply the deployment.
Each volume needs the approval labels for the deployment's OpenShell workspace, and the sandbox's identity must be able to use its files: `10001:10001` for the bundled images, with write access on writable mounts.
[Mounted volumes](../build-deploy/state.md#keeping-agent-files-on-mounted-volumes) describes these requirements.
On Kubernetes, declare a PVC with `sub_path` mounts in `driverConfig.kubernetes`, as the [Kubernetes example](../../examples/platforms/kubernetes/hosted-inference/hosted-nvidia.yaml) does; the operator fills it with the cluster's own tools.

### Copying and Checking the Files

Give the platform operator one entry for each chosen location: the NemoClaw v0 path, the destination volume or PVC and its target, whether the mount is read-only or writable, the owner, and the checks in this section.
For a managed Docker gateway, you run steps 1, 2, and 6 to 8, and the operator runs steps 3 to 5 on the gateway's Docker host.
If the NemoClaw v0 host is another machine, move the downloaded folder to the Docker host first.

1. On the NemoClaw v0 host, download each chosen path into a private folder with the NemoClaw v0 CLI, as the [NemoClaw v0 documentation](#finding-earlier-documentation) describes:

   ```sh
   mkdir -p -m 700 v0-files
   nemoclaw SANDBOX download /sandbox/.openclaw/workspace/ v0-files/workspace/
   ```

   The command refuses a folder that contains a symbolic link or another special file.
   Remove `v0-files/workspace/POLICY.md`, and review the files before you hand them over: they can hold credentials or private data.
   A host mount's directory is already on the host.
2. After you set the deployment's final `metadata.uid`, run `nemoclaw plan` with the Agent Configs CLI and note the OpenShell workspace that it prints, such as `nc-0123456789abcdef`.
   The name comes from `metadata.uid`, and Docker can't change a volume's labels later.
   If NemoClaw v0's `nemoclaw` comes first on `PATH`, run the Agent Configs CLI by its full path; `type -a nemoclaw` lists both.
3. Create each volume with the approval labels for that workspace:

   ```sh
   docker volume create \
     --label openshell.ai/sandbox-attachable=true \
     --label openshell.ai/sandbox-attachable-workspace=WORKSPACE \
     assistant-workspace
   ```

4. Fill the volume from the downloaded folder with the deployment's agent image, `IMAGE`, and give the files to the sandbox's identity:

   ```sh
   docker run --rm --network none --user 0 --entrypoint /bin/sh \
     -v "$PWD/v0-files/workspace:/from:ro" -v assistant-workspace:/to IMAGE -c '
       set -e
       cp -R /from/. /to/
       chown -R 10001:10001 /to'
   ```

   For a read-only volume, such as the copy of a host directory, use its folder and volume name, and run `chmod -R u=rwX,go=rX /to` instead of `chown`, so that the sandbox can read the files but not change them.
5. Record a checksum of each file in the folder.
   On Linux, `sha256sum` can replace `shasum -a 256`:

   ```sh
   (cd v0-files/workspace && find . -type f -exec shasum -a 256 {} + | sort -k 2) > workspace.sha256
   ```

   The operator hands the checksum files back to you for step 6.

6. [Apply the deployment](#reviewing-and-applying-the-evaluation-plan), then, before the first agent request, compare the files in the sandbox with the record:

   ```sh
   nemoclaw osh --state-dir STATE -- sandbox exec -n assistant --no-tty --no-login-shell -- sh -c \
     'cd /sandbox/workspace && sha256sum -c --quiet' < workspace.sha256
   ```

   Expect no output and exit status zero.
   A changed or missing file prints `FAILED` or an error.
   Repeat steps 5 and 6 for each other volume with its folder and target, such as `v0-files/reference` and `/sandbox/reference`.
7. Check that the sandbox's identity owns every workspace file and that the read-only volume is mounted read-only:

   ```sh
   nemoclaw osh --state-dir STATE -- sandbox exec -n assistant --no-tty --no-login-shell -- find /sandbox/workspace ! -user 10001
   nemoclaw osh --state-dir STATE -- sandbox exec -n assistant --no-tty --no-login-shell -- grep ' /sandbox/reference ' /proc/mounts
   ```

   Expect no output from the first command, and `ro` as the first mount option from the second.
8. Run the [retention check](../build-deploy/state.md#verifying-retention-before-relying-on-it) on each writable mount before relying on the volumes.

After every check passes, delete `v0-files` and the checksum files on each host that holds a copy.

If a check fails, keep `v0-files`, the NemoClaw v0 deployment, the volumes, and the state directory.
Correct the copy, ownership, labels, or mount settings, then rerun the checks.
Don't delete a volume as a recovery step.

### Leaving Native Data in NemoClaw v0

The handoff carries files, not native data.
These stay with the NemoClaw v0 sandbox and its gateway:

- Native conversations, such as OpenClaw's under `/sandbox/.openclaw/agents/<agent-id>/sessions/`.
- Session databases, such as Hermes's `/sandbox/.hermes/state.db`.
- Pairing state, such as messaging sessions under Hermes's `/sandbox/.hermes/platforms/`.
- Hermes's persona and memory in its native home, `/sandbox/.hermes/`.
- Credential stores: the provider credentials that the NemoClaw v0 OpenShell gateway holds, OpenClaw's `auth-profiles.json` files, and generated files such as Hermes's `/sandbox/.hermes/.env`.

Export YAML names credential environment variables, never their values, and neither the YAML nor its report includes file contents.
Agent Configs keeps each harness's native data in its own locations; see [what to retain for each harness](../build-deploy/state.md#choosing-what-to-retain-for-each-harness).
Copied files don't resume a native conversation.

<a name="evaluating-v1-beside-the-existing-deployment"></a>

## Evaluating NemoClaw Agent Configs Beside the Existing Deployment

Use a separate identity and state directory so the comparison doesn't mutate an earlier deployment.

1. Record the earlier deployment's version, tooling, configuration, state, endpoints, and native data you need to retain.
   Use that version's documentation and tools to inspect it.
2. Check the task mapping above for workflows you rely on.
   If a workflow you need is in [current limits](../resources/limits.md) or [Out of Scope](../resources/out-of-scope.md), keep the earlier deployment available rather than assuming feature parity.
3. [Install the v0.1.0 bundle](install.md).
4. Confirm that the new deployment has a fresh UUID and dedicated state directory.
5. Check resource names, exposed ports, model capacity, and credential scope for conflicts with the original deployment.

### Reviewing and Applying the Evaluation Plan

Use only the new YAML and state directory for the evaluation deployment.

1. [Preview changes](../build-deploy/usage.md#planning-and-applying).
2. Review the changes, deferred checks, and unverified advisories. Stop for unexpected changes or deferrals you cannot explain or resolve during apply.
3. Apply the reviewed configuration to the new deployment.

### Validating the Evaluation Deployment

Check the new deployment against the workflows you need to keep.

1. [Verify an agent reply](../agents-inference/agents.md#running-one-agent-request).
2. Check [configuration export](../build-deploy/state.md).
3. Check [unchanged reapply](../build-deploy/usage.md#verifying-an-unchanged-reapply).
4. Validate each required task before switching to Agent Configs.
    An agent reply alone doesn't validate tools, channels, history continuity, or workload quality.

If evaluation fails, the earlier deployment remains available. Diagnose Agent Configs with its own bundle and state.

1. Preserve data needed for investigation before removing the evaluation deployment.
2. Follow the [teardown procedure](../build-deploy/usage.md#destroying) for the evaluation deployment only.

Continuing to use an untouched earlier deployment isn't a rollback of data written in NemoClaw Agent Configs.
NemoClaw has no procedure to transfer those changes back to the earlier runtime.
Don't retire the old deployment when the required native-data backup, transfer, or return path is unverified.

## Preserving Data Before Retirement

Export is a configuration operation.
It doesn't back up agent files or history.
**Destroy deletes sandbox writable layers and in-memory conversations.**
Caller-supplied mounted volumes remain under platform control.
File retention doesn't establish native conversation continuity.
Read [state and retention](../build-deploy/state.md) before retiring either deployment.

The platform owns backup, restore, and transfer of mounted native data.
See the [per-harness retention limits](../build-deploy/state.md#choosing-what-to-retain-for-each-harness).
Retain the earlier deployment until the required continuity has been verified.

## Finding Earlier Documentation

The staging site has separate guides for the two products:

- [NemoClaw Agent Configs](https://nvidia-nemoclaw-staging.docs.buildwithfern.com/nemoclaw/v1/overview) covers the desired-state architecture and workflows.
- [NemoClaw v0](https://nvidia-nemoclaw-staging.docs.buildwithfern.com/nemoclaw/v0/user-guide/openclaw/home) covers the previous version and its release history.

Use the earlier deployment's actual version when selecting commands or assessing historical qualification.

If you ran llama.cpp with NemoClaw v0, [the managed GGUF contract](../agents-inference/models.md#serving-a-pinned-gguf-with-llamacpp) uses the repository, revision, file, and SHA-256 to identify the model in NemoClaw Agent Configs.
Revalidate each model, host, and required agent task against the [qualified configuration and its limits](../agents-inference/models.md#serving-a-pinned-gguf-with-llamacpp).
