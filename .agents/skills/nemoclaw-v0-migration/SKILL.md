---
name: nemoclaw-v0-migration
description: Use a report-capable NemoClaw v0 configuration export to prepare YAML for a separate OpenClaw or Hermes deployment with NemoClaw Agent Configs. Check settings against the matching documentation and Fabric adapter schema, and explain which settings cannot carry over. This skill does not move the existing deployment or its data.
---

<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Preparing a Separate Deployment From a NemoClaw v0 Export

Use the YAML from NemoClaw v0's `nemoclaw config export` to prepare and review a plan for a separate NemoClaw Agent Configs deployment. Follow the [evaluation guide](../../../docs/get-started/migration.md) before applying that plan.

## Boundaries

- **Leave the NemoClaw v0 deployment untouched.** Use its read-only commands, such as `nemoclaw <sandbox> status` and `nemoclaw config export`. Never stop, rebuild, reconfigure, or destroy it, and never edit its files.
- **No native data moves.** Conversations, session databases, pairing state, Hermes's persona and memory, and credentials stay in NemoClaw v0. OpenClaw workspace and memory files, scripts, and skills move only when the platform operator copies them (step 7). Never open, download, or copy them yourself; see [state and retention](../../../docs/build-deploy/state.md).
- **No guessed settings.** Write a setting only after this checkout's docs and the selected image's Fabric adapter schema confirm what it means. Otherwise tell the user it is lost.
- **Ask first** before sudo, before building images, and before `apply`, which pulls images, starts containers, and can incur inference charges.
- This skill grants no permission to destroy anything, revoke credentials, or send agent requests.

Use the docs in this checkout and a bundle built from the same revision; the [user guide skill](../nemoclaw-user-guide/SKILL.md) explains how to match them.

## 1. Get the Export

This skill requires an export from a NemoClaw v0 CLI that supports the export report. The first line of the file is `# nemoclaw-export-report: 1`.

1. Ask the user for the export file.
2. If the user hasn't exported the file, direct them to the `config export` reference for their installed NemoClaw v0 revision. This command belongs to NemoClaw v0, not Agent Configs.
3. If the installed CLI supports the export report, have the user run the export on the NemoClaw v0 host:

   ```sh
   nemoclaw config export SANDBOX --output v0-export.yaml
   ```

   File output requires Linux. On other hosts, use `--output -` and redirect it.
   If the CLI doesn't support the report, [author separate deployment YAML](../../../docs/get-started/onboard.md) instead.

### Refused Exports

A refused export writes no YAML.
NemoClaw v0 prints `Config export failed (<categories>).` and then one line per finding:

```text
<field> (<category>): <diagnostic>
```

Each finding names a NemoClaw v0 capability the export cannot carry, such as messaging, sandbox GPU, custom or locally built images, OpenClaw image input, or Hermes OAuth. Don't change the existing deployment to make the export pass.
An exporter without host mount reporting also refuses read-only host mounts; a newer one lists them on the report's `omitted hostMounts` line instead.

1. Explain each finding using the [Agent Configs task map](../../../docs/get-started/migration.md#mapping-the-user-task) and [limits](../../../docs/resources/limits.md).
2. Relay any option the diagnostic suggests, such as onboarding a new NemoClaw v0 sandbox without the capability. Let the user decide whether to use those different settings as the starting point.
3. If there's no export to work from, direct the user to [onboarding](../../../docs/get-started/onboard.md) or an [example](../../../examples) for a fresh deployment document.

## 2. Read the Report

The export's first line must be `# nemoclaw-export-report: 1`.
If the marker is missing or names another version, stop: this skill reads version 1 only.

The next comment lines each describe one setting:

```text
# <kind> <field> [value=<json>] [before=<json> after=<json|omitted>]: <reason>
```

- `omitted`: the export left the setting out. `value` comes from the earlier deployment.
- `placeholder`: the export wrote a stand-in to replace.
- `changed`: the export rewrote the value. `before` is the value in NemoClaw v0, `after` is the exported value, and `after=omitted` means the field was dropped.
- `review`: the export kept the value, but it may not apply in Agent Configs. `value` lists what to check.

The last line, `# gateway endpoint=... port=...`, gives the NemoClaw v0 gateway port, which the export reuses.

Copy the export to a new file, `deployment.yaml`, and edit only the copy.
Keep the report comments: they record the source settings.
List every report line in a working note and mark each one as you handle it in steps 3 to 7.

## 3. Give the Deployment Its Own Identity

The new deployment must not share an identity, port, network, or state with the NemoClaw v0 deployment or with any other deployment on the host.

1. Set `metadata.uid` to a fresh UUID from `uuidgen`, and change `metadata.name` if the user wants to tell them apart.
2. Choose a state directory that no deployment uses, such as `.local/v1-<name>/state`, and use it for every command.
3. Choose a free gateway port.
   Don't reuse the port from the `# gateway` line while the NemoClaw v0 gateway runs.
   On Linux, `ss -ltn` lists ports in use; on macOS, `lsof -nP -iTCP -sTCP:LISTEN`.
   If the export's `spec.gateway` has `runtime` and `endpoint`, the shape before `target`, `plan` refuses them; replace both with the managed `docker` target.
   Set the port in the target's `port`, such as `17921`:

   ```yaml
   gateway:
     management: managed
     target:
       docker:
         port: 17921
   ```

4. Check the gateway network.
   Without `networkCIDR` in the `docker` target, a managed gateway takes `172.30.N.0/24`, where `N` is the first byte of SHA-256 of `metadata.uid`; see the [field reference](../../../docs/reference/configuration.md).
   List the subnets on the engine:

   ```sh
   docker network ls -q | xargs docker network inspect --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'
   ```

   If another network holds that subnet, set the target's `networkCIDR` to a free `/24`.
5. If the export has `spec.services` entries, their names and published ports must not collide with those of the existing deployment.

## 4. Select an Agent Image

The export leaves `image.ref` as `REPLACE-ME@sha256:000…0`. Use an agent image that provides the selected Fabric adapter and matches the bundle's source revision.

1. Select a verified immutable reference for the harness from the **Images** list for the installed Agent Configs release, if available.
2. If you can't verify a matching release digest, follow the [source-build procedure](../../../docs/build-deploy/build.md#building-agent-images) at the bundle's source revision. Get the user's consent before building.
3. Set each sandbox's `image.ref` to its selected digest reference. The gateway's engine needs access to the image. [Plan doesn't pull images](../../../docs/build-deploy/usage.md#pulling-from-private-registries).
4. Set `harness.kind` to the selected image descriptor's exact `adapter_id`. Older exports can contain bare or outdated kinds:

   | Export says | Agent Configs adapter |
   |---|---|
   | `openclaw` | `nvidia.fabric.openclaw` |
   | `hermes` | `nvidia.fabric.hermes` |
   | `deepagents` or `nvidia.fabric.deepagents` | `nvidia.fabric.langchain.deepagents` |

5. Explain any adapter ID correction to the user.

The recorded evaluations don't cover Deep Agents.

## 5. Handle Each Report Entry

For each report entry, confirm that Agent Configs supports the setting in both sources before writing it:

- The linked Agent Configs guide in this checkout.
- the adapter's descriptor in the selected image. The image's `io.nemoclaw.fabric.catalog` label holds it, as the [image metadata contract](../../../internal-docs/design/fabric-management.md#image-metadata) describes:

  ```sh
  docker image inspect IMAGE --format '{{index .Config.Labels "io.nemoclaw.fabric.catalog"}}' \
    | jq '.adapters[].descriptor | select(.adapter_id == "nvidia.fabric.openclaw") | {settings_schema, model_schema}'
  ```

  `settings_schema` holds what `harness.settings` accepts, and `model_schema` holds what a route's `overrides.settings` accepts.

If the schema lacks the field, or its meaning differs from the meaning in NemoClaw v0, don't write it: tell the user the setting is lost.
Check the image's descriptor alongside the native-runtime limitations in the [migration guide](../../../docs/get-started/migration.md#mapping-the-user-task); schema acceptance alone does not establish runtime support.

| Report field | Agent Configs setting | Notes |
|---|---|---|
| `image.ref` (placeholder) | `sandboxes.<name>.image.ref` | Step 4 |
| `execution.heartbeatEvery` | Follow the [current migration guidance](../../../docs/get-started/migration.md#mapping-the-user-task) | Report when no supported equivalent exists; do not generate an unsupported setting. |
| `tools.disclosure` | `progressive`: OpenClaw `harness.settings.tools.toolSearch: true`; Hermes `harness.settings.tools.tool_search.enabled: on`. `direct`: `false` and `off` | In NemoClaw v0, `progressive` uses the agent's native tool search and `direct` shows every tool, which matches these fields' descriptions in the adapters' `settings_schema`. Write the value explicitly: when it's omitted, the adapters keep the native release's default, which neither the schema nor Fabric's adapter docs state. Tell the user the setting is now explicit. See [agent tool restrictions](../../../docs/agents-inference/agents.md#agent-tool-restrictions). |
| `interfaces` | `harness.settings.interfaces`: OpenClaw `dashboard`; Hermes `api`, `dashboard` | Write each interface that was enabled in NemoClaw v0, with its `port`, after the user confirms; skip one with `enabled: false`. The port is inside the sandbox; when forwarding it, choose a local port that the existing port forward doesn't hold. See [native interfaces](../../../docs/agents-inference/agents.md#native-interfaces) and [interfaces](../../../docs/agents-inference/interfaces.md). |
| `inference.reasoning`, `inference.reasoningEffort` | None for OpenClaw | The OpenClaw adapter's model schema has no reasoning field. Hermes's `harness.settings.reasoning_config` exists, but NemoClaw v0 reports these only for OpenClaw. |
| `inference.contextWindow` | None for OpenClaw or Hermes | Neither adapter's model schema has one. |
| `proxy` | None | Agent Configs has no sandbox proxy setting. Egress goes through the sandbox's network policy. |
| `observability` | None confirmed | OpenClaw's adapter has no telemetry. Hermes has [Relay tracing](../../../docs/agents-inference/agents.md#hermes-relay-tracing), which isn't the NemoClaw v0 OTLP export. |
| `network.policy.explicit.filesystem_policy`, `.process`, `.landlock` | The image's runtime policy | Step 6. `value` is the original section, for the user's reference. |
| `network_policies.<key>` | None needed | OpenShell generated the entry from a NemoClaw v0 provider and generates it again for the new deployment's providers. |
| `network_policies[].binaries` (`review`) | Same rules, with paths from the selected image | Step 6. |
| `network_policies[].endpoints[].tls` (`changed`) | Already written | `skip` selects a raw TLS tunnel; omitted `tls` is automatic termination. Tell the user, and see [sandbox network](../../../docs/security/sandbox-network.md). |
| `hostMounts` | A volume or PVC from the platform operator, mounted read-only at each target | Step 7. `value` lists each host directory, its target, and `readOnly: true`. |

Report a line that isn't in this table to the user unchanged, without guessing a home.

## 6. Check the Rest of the Document

- **Credentials.** `credential.env` names an environment variable. The user exports it before `plan`; never ask for the value in chat or write it to YAML.
- **Managed services.** An exported `spec.services` entry has a placeholder image, reported as `# placeholder services.<name>.image`; older exports wrote `image: null`. Build or select its image as [models](../../../docs/agents-inference/models.md) or [inference](../../../docs/agents-inference/inference.md) describes, and check the vLLM `hardware.architecture` against the host. The recorded evaluations don't cover managed services.
- **Policy.** Agent Configs needs the selected image's user and writable directories, and `plan` checks neither.
  With the NemoClaw v0 policy sections, apply fails at agent start with `start_failed`; without any, an explicit policy gets OpenShell's defaults, which the recorded evaluations haven't shown to start an agent.
  Read the image's runtime policy:

  ```sh
  docker image inspect IMAGE --format '{{index .Config.Labels "io.nemoclaw.fabric.catalog"}}' \
    | jq '.runtime.policy | {filesystem_policy, process, landlock}'
  ```

  Put its three sections in `network.policy.explicit`, and tell the user what changed from the earlier policy:
  - A current export reports the earlier sections as `omitted network.policy.explicit.<section>` lines and has none in the YAML; add them.
  - An older export carries the earlier sections, with `process.run_as_user` such as `"1000"`; replace them.

  Keep the `network_policies` entries: they are the user's egress rules.
  Review them with the user against [sandbox network](../../../docs/security/sandbox-network.md); the export doesn't prove they have the same effect in the new deployment.
  Each rule's `binaries` name executable paths from the NemoClaw v0 image; the `review network_policies[].binaries` line lists them, and an older export has no such line.
  Check each path in the selected image without starting the agent:

  ```sh
  printf '%s\n' PATH... | docker run --rm -i --network none --entrypoint /bin/sh IMAGE \
    -c 'while read -r p; do if ls -d $p >/dev/null 2>&1; then echo "found $p"; else echo "missing $p"; fi; done'
  ```

  Quote each path on the host, as `printf` does here, so that patterns such as `/usr/bin/python3*` expand inside the image and not on the host.

  A rule grants access only to the executables it names ([sandbox network](../../../docs/security/sandbox-network.md)), so a rule whose paths are all missing doesn't serve the agent in the new deployment. Show the user each missing path and the image's executable of the same name, if any, and change it only when they agree.
  An older export also carries entries whose key starts with `_provider_`; remove them and tell the user.
  OpenShell generates those entries from a sandbox's attached providers and rejects them in authored policy; `plan` accepts them, but `apply` fails at sandbox creation.
  Current exports leave them out and report each as `omitted network_policies.<key>`.

## 7. Prepare the Workspace Handoff

Export copies no files.
Help the user choose the files to carry, and leave the copying to the platform operator, as [Carrying Workspace Files Forward](../../../docs/get-started/migration.md#carrying-workspace-files-forward) describes.

1. List the known locations for the harness from [Choosing the Files](../../../docs/get-started/migration.md#choosing-the-files), and each mount on the report's `omitted hostMounts` line.
   If the export refused host mounts, have the user run `nemoclaw <sandbox> status` on the NemoClaw v0 host and read its `Host mounts` section.
2. Ask the user which OpenClaw workspace and memory files, scripts, and skills to keep, and whether other paths hold files that the work needs.
3. Write one handoff entry for each chosen location: the NemoClaw v0 path, the destination volume or PVC and its target, whether the mount is read-only or writable, the owner, and the checks from [Copying and Checking the Files](../../../docs/get-started/migration.md#copying-and-checking-the-files).
   Replace a host mount with a read-only mount at the same target.
   If that target is `/sandbox/workspace`, `/sandbox/artifacts`, or `/sandbox/plugins`, choose another target or copy the files into a subfolder of the writable workspace volume.
   Give the operator the OpenShell workspace that `nemoclaw plan` prints for the volume labels.
4. When the operator names the volumes, add them to the sandbox's `driverConfig`, after any mounts the export already wrote, and allow driver configuration on the gateway, as [Declaring the Destination Storage](../../../docs/get-started/migration.md#declaring-the-destination-storage) shows.
   Don't invent volume names.
5. Tell the user what stays in NemoClaw v0: native conversations, session databases, pairing state, Hermes's persona and memory, and credential stores.

## 8. Plan

Use the revision-matched bundle to review the separate deployment. Finish the configuration edits in steps 3 to 7 before applying, even if plan succeeds without them.

1. Put the bundle's `bin` directory on `PATH`.
2. Have the user set the referenced credential variables without sharing their values.
3. Preview the deployment:

   ```sh
   nemoclaw plan --state-dir STATE deployment.yaml
   ```

4. Review the changes, diagnostics, and deferred items. Exit status zero does not mean the plan is complete. In JSON output (`-o json`), `complete: false` means work is deferred. An `unverified` advisory alone does not make the plan incomplete.
5. Resolve operator prerequisites, such as missing credentials, invalid configuration, required image metadata, or an omitted inspection engine.
6. Rerun plan after corrections.
7. Identify the checks that must wait for apply. A new managed gateway can defer checks until it is reachable. An image absent from a configured Docker or Podman inspection engine can defer Fabric compatibility. On that pull path, apply [acquires and checks the image](../../../docs/build-deploy/usage.md#pulling-from-private-registries) before creating the gateway or configuring the deployment.
8. Give the user the review handoff:

   - The prepared YAML and a diff from the export.
   - Each report line and whether you wrote, retained, or could not carry over its setting.
   - The workspace handoff entries from step 7, the OpenShell workspace for their volume labels, and any volume that the operator hasn't created yet.
   - The state directory, gateway port, subnet, and image reference.
   - The plan's completeness and any apply-time checks still deferred.

9. Apply only at the user's request, after resolving operator prerequisites and reviewing any remaining apply-time checks. Follow the [evaluation guide](../../../docs/get-started/migration.md#evaluating-v1-beside-the-existing-deployment) for apply and verification.

If apply fails or is interrupted, preserve the state directory and original bundle. Follow [Recovering an Interrupted Operation](../../../docs/build-deploy/usage.md#recovering-an-interrupted-operation) before retrying or removing resources. If the user chooses to retire the deployment, that procedure explains when a destroy preview with the same state can proceed.

## Runs

These runs evaluated separate deployments using settings from NemoClaw v0 exports. The results apply only to the listed harnesses, revisions, and hosts.

| Harness | Export shape and exporter | Agent Configs revision | Host | Date | Result |
|---|---|---|---|---|---|
| OpenClaw | Policy sections reported, from v0.0.144 sandbox by `56fb96ebac` | `37d85995d6` | DGX Spark, managed Docker | 2026-11-19 | Plan, apply, agent reply, and unchanged plan |
| Hermes | Policy sections reported, from v0.0.144 sandbox by `56fb96ebac` | `37d85995d6` | DGX Spark, managed Docker | 2026-11-19 | Plan |
| OpenClaw | Policy sections carried, from v0.0.144 sandbox by `9e6033585f` | `37d85995d6` | DGX Spark, managed Docker | 2026-11-18 | Plan, apply, agent reply, and unchanged plan; plan again on 2026-11-19 after the step 6 changes |
| Hermes | Policy sections carried, from v0.0.144 sandbox by `9e6033585f` | `37d85995d6` | DGX Spark, managed Docker | 2026-11-18 | Plan, apply, agent reply, and unchanged plan; plan again on 2026-11-19 after the step 6 changes |
