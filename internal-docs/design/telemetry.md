<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Telemetry Design

The `nemoclaw` CLI sends one flat record when a command that changes a deployment or its configuration finishes.
This page defines that record: when it is sent, every field with its values and source, and what is never sent.
[Usage telemetry](../../docs/security/security.md#usage-telemetry) tells users what is sent and how to turn it off.

## Goals

The record has these goals:

- Send only the fields that the product questions in [Parameters](#parameters) need.
- Count unique installs, not only commands.
- Send nothing from CI, and label QA runs and source builds so that reports can exclude them.
- Let the record change without breaking the queries and charts that read it.

## When a Record Is Sent

The CLI sends one record when one of these commands finishes:

- `apply`
- `destroy`
- `onboard`, only when it writes the configuration

`plan` and `export` send nothing.
No separate install or upgrade event exists.
The `firstRun` and `previousVersion` fields, which come from the [install ID file](#install-id-file), carry that information.

The CLI sends nothing in these cases:

- `NEMOCLAW_DISABLE_TELEMETRY` is set.
- One of these CI variables is set: `CI`, `GITHUB_ACTIONS`, `TF_BUILD`, `BUILD_ID`, `TEAMCITY_VERSION`, `CODEBUILD_BUILD_ID`.
- `NEMOCLAW_TELEMETRY_TEST_LABEL` is set but is not a valid test label (refer to [Field Rules](#field-rules)).
- The sender is a unit-test build (`cfg(test)`).
  Tests that run the built CLI set `NEMOCLAW_DISABLE_TELEMETRY=1` or a loopback endpoint through the shared test helper, and a guard test proves that the test suite posts nowhere else.

`NEMOCLAW_DISABLE_TELEMETRY` and the CI variables count as set when they are present, not empty, and not `false` or `0` in any letter case.
For example, `NEMOCLAW_DISABLE_TELEMETRY=1`, `NEMOCLAW_DISABLE_TELEMETRY=yes`, `NEMOCLAW_DISABLE_TELEMETRY=TRUE`, `CI=true`, and `BUILD_ID=8812` stop the record; `NEMOCLAW_DISABLE_TELEMETRY=false` and `CI=0` do not.
Someone who sets the off switch wants telemetry off, so any other value, including a typo, turns it off.

Telemetry is on by default, and the CLI does not prompt for consent.

The sender makes one HTTP POST request with a 3-second timeout.
It ignores every send error and never changes the command's output or exit code.
It never retries, and in particular never retries after an HTTP 400, because the collector can store a record and still answer 400.
It posts only to the fixed collector endpoint, `https://events.telemetry.data.nvidia.com/v1.1/events/json`, which is a constant in the sender and the same endpoint NemoClaw v0 uses.
For tests, `NEMOCLAW_TELEMETRY_ENDPOINT` can point the sender at a local receiver.
The sender honors it only when it is `http://127.0.0.1:<port>` or `http://[::1]:<port>` and ignores any other value.

## Envelope

Each record has these envelope keys:

| Key | Value | Source |
|---|---|---|
| Event name | `nemoclaw_deployment_finished` | Constant |
| `clientId` | `2247027956751513` | Constant |
| `eventSchemaVer` | `6.0` | Constant |
| `eventSysVer` | `nemoclaw-telemetry/6.0` | Constant |
| `eventProtocol` | `1.6` | Constant |
| `clientVer` | The `version` value | Bundle version stamp |
| `clientVariant` | `Release` | Constant |
| `deviceOS` | The `os` value in the collector's spelling: `linux` is `Linux`, `macos` is `MacOS`, `windows` is `Windows`, and any other value is `undefined` | Command host |
| `cpuArchitecture` | The `arch` value | Command host |
| `deviceId` | Always `undefined`; the collector refuses device details for this anonymous record, and `installId` carries the install ID | Constant |
| Other identity keys | The collector's placeholder; the TEST signup, [#14676](https://github.com/NVIDIA/NemoClaw/issues/14676), records the collector's list of these keys | Constant |

## Parameters

All parameters are top-level keys.
Every parameter is present in every record; the collector refuses a record that lacks one.
The registered schema lists no values: every text field takes any text up to 128 characters, and `harnesses` and `models` items up to 64.
The Values column says what the sender sends.
The Purpose column names the product question that each field answers.

| Field | Type | Values | Source | Purpose |
|---|---|---|---|---|
| `nvidiaSource` | String | `nemoclaw` | Constant | Which product sent the record? |
| `installId` | String | Lowercase random UUID (v4), or `unknown` | Install ID file; refer to [Install ID File](#install-id-file) | How many unique installs are there? |
| `firstRun` | Boolean | `true` or `false` | `true` only when this run created the install ID file | How many new installs are there? |
| `testLabel` | String | Empty, or `qa-<run>:<case>:attempt-<n>` | `NEMOCLAW_TELEMETRY_TEST_LABEL` | Is the record from a QA run rather than other use? |
| `buildKind` | String | `release`, `dev`, or `other` | Bundle version stamp; a build from a commit that is not exactly a release tag, or that has local changes, is stamped and sent as `dev` | Is the record from a release or a source build? |
| `version` | String | For example, `1.0.0-412`; up to 128 characters | Bundle version stamp (`NEMOCLAW_BUNDLE_VERSION` at build time) | Which versions are in use? |
| `previousVersion` | String | A version, `none`, or `unknown`; up to 128 characters; refer to [Field Rules](#field-rules) | Install ID file: the version of the last run that sent a record if it differs from `version`, otherwise `none` | Which upgrade paths do users take? |
| `operation` | String | `onboard`, `apply`, `destroy`, or `other` | The command | Which commands run, and how often? |
| `outcome` | String | `succeeded`, `failed`, `cancelled`, or `other` | The command result | Do commands succeed? |
| `effect` | String | `initial`, `update`, `none`, `teardown`, `authored`, or `other` | `OperationResult.changes`; `authored` for `onboard` | Does a run create, update, or tear down a deployment? |
| `failureStage` | String | `none`, `validate`, `initialize`, `plan`, `apply`, `finish`, `destroy`, or `other` | The last progress event before the failure; refer to [Field Rules](#field-rules) | Where do commands fail? |
| `durationMs` | Integer | Milliseconds, 0 or more | Progress events | How long do commands take? |
| `os` | String | As the platform names it, for example `linux`, `macos`, or `windows` | `std::env::consts::OS` | Which operating systems must be supported and tested? |
| `arch` | String | As the platform names it, for example `x86_64`; `aarch64` is sent as `arm64`, as 5.x sent it | `std::env::consts::ARCH` | Which chip architectures must be supported and tested? |
| `hostContext` | String | `native`, `wsl`, `other`, or `unknown` | Kernel release string; `unknown` when it cannot be read | Does NemoClaw run natively or under WSL? |
| `deploymentSource` | String | The marker as read, for example `brev`, or `none` | Image marker; refer to [Deployment Source Marker](#deployment-source-marker) | Which NVIDIA platform image does NemoClaw run on? |
| `cloud` | String | `gcp`, `aws`, `azure`, `oracle`, else the DMI vendor as read, or `unknown`; refer to [Field Rules](#field-rules) | DMI vendor string; refer to [Field Rules](#field-rules) | Which cloud does NemoClaw run on? |
| `hardware` | String | `dgx-spark`, `dgx-station`, `rtx-spark`, `jetson`, `nvidia-gpu`, `mac`, `other`, else the DMI product name as read, or `unknown`; refer to [Field Rules](#field-rules) | DMI product name, devicetree, and PCI devices | Which machines run NemoClaw? |
| `harnesses` | List of strings | Fabric catalog harness IDs, else `other`; each up to 64 characters | Configuration | Which agent harnesses are used? |
| `models` | List of strings | Model names as written, or `unknown`; refer to [Field Rules](#field-rules) | Configuration, default route of each sandbox | Which model families are used? |
| `inferenceHosts` | List of strings | The endpoint's main domain, or its full host name on a shared platform domain; `local`, `ip-address`, or `other`; refer to [Field Rules](#field-rules) | Configuration endpoint host, read on the machine | Is inference local or hosted, and from which provider? |
| `computeDriver` | String | `docker`, `podman`, `kubernetes`, `openshift`, `other`, or `unknown` | Configuration | Which runtime runs the sandboxes? |
| `sandboxCount` | Integer | 0 or more | Configuration | How large are deployments? |
| `agentCount` | Integer | 0 or more | Configuration | How large are deployments? |
| `webSearch` | String | The search service as named, for example `brave`; several are sorted and joined with `,`; `none` or `unknown` | Configuration | Which optional features are used? |
| `mcpConfigured` | Boolean | `true` or `false` | Configuration | Which optional features are used? |

## Field Rules

- For `models`, the sender sends each name as written, up to 64 characters.
  A name that could hold a path or an address is sent as `unknown`: one that contains `://`, `\`, or `@`, starts with `/`, `~`, or `.`, or whose part before the first `/` is an IP address or a `host:port`, or one longer than 64 characters.
  For example, `/home/alice/llama-3-8b` and `10.0.0.5:8000/llama` are `unknown`, and `meta/llama-3.1-8b-instruct` and `llama3.1:8b` are sent as written.
  Only the default route of each sandbox is read.
- For `previousVersion`, a stored version that does not look like a version (digits and dots, with an optional part after `-` or `+` made of letters, digits, `.`, `-`, and `+`) is sent as `unknown`.
- For `testLabel`, a valid label matches `^qa-[a-z0-9][a-z0-9-]{0,31}:[a-z0-9][a-z0-9-]{0,39}:attempt-[1-9][0-9]{0,2}$`, the same rule NemoClaw v0 uses.
  `<run>` is 1 to 32 characters and `<case>` is 1 to 40, each made of lowercase letters, digits, and `-`.
  `<n>` is 1 to 999.
  For example, `qa-1120a:onboard-hermes:attempt-2` is valid, and a label that holds a path is not.
- For `webSearch`, the sender reads the host of each endpoint of the `api` integrations the agents attach: `api.search.brave.com` is `brave` and `api.tavily.com` is `tavily`.
  Other hosts don't count, and a deployment that uses both services sends `other`.
- For `harnesses`, the sender sends an ID in the bundled Fabric catalog as written and sends any other ID as `other`.
  An ID is up to 64 characters.
- Harness IDs have no format rule beyond their length.
- A value sent as read is trimmed, lowercased, and cut to 128 characters.
  A firmware value that holds a control character is not read.
- For `inferenceHosts`, the sender reads the endpoint's host on the machine and never sends the path, port, or an IP address.
  - A provider that uses a managed service, a loopback or private address, or a name with no dot or under `localhost`, `local`, or `internal` is `local`.
  - Any other IP address is `ip-address`.
  - A host under `nvidia.com`, `amazonaws.com`, `azure.com`, or `googleapis.com` is sent as its full host name, because several services share each of those domains.
    For example, `integrate.api.nvidia.com` (build.nvidia.com) and `inference-api.nvidia.com` (inference.nvidia.com) stay apart.
  - Any other host is sent as its main domain: the name one level below its public suffix, from the Public Suffix List.
    For example, `https://api.x.ai/v1` is `x.ai`, and `https://llm-prod.eng.acme.com/v1` is `acme.com`.
    A new service therefore needs no code change.
  - Only an endpoint that cannot be read as a URL with a host is `other`.
  - 5.1's words map to 6.0 values as follows: `build.nvidia.com` is `integrate.api.nvidia.com` or `build.nvidia.com`; `inference.nvidia.com` is `inference-api.nvidia.com` or `inference.nvidia.com`; `openai` is `openai.com`; `anthropic` is `anthropic.com`; `openrouter` is `openrouter.ai`; `gemini` is `generativelanguage.googleapis.com`; `nous` is `nousresearch.com`; `custom-openai` and `custom-anthropic` are the host's own domain, or `ip-address` for a public IP address.
- For `effect`, the sender reads the OpenTofu actions in `OperationResult.changes` (`create`, `update`, `delete`, `read`, or `no-op`).
  A replace shows as `delete` and `create`.
  The sender maps them to one word:

  | Command | Changes | `effect` |
  |---|---|---|
  | `apply` | Every change is `no-op` or `read` | `none` |
  | `apply` | Every change is `create` only, and one creates the deployment's workspace (`openshell_workspace.deployment`) | `initial` |
  | `apply` | Any other set of changes | `update` |
  | `destroy` | Any | `teardown` |
  | `onboard` | Not read, because `onboard` wrote the configuration | `authored` |
  | `apply` or `destroy` that fails or is cancelled | None returned | `other` |

  Only an apply that creates the deployment sends `initial`.
  An apply that creates resources again in a deployment whose workspace is already there, such as after a failed replacement removed the sandbox, sends `update`.
  So does a retry after a first apply that failed once it had created the workspace.
- For `failureStage`, the sender uses the last progress event that the command emitted before it failed:

  | Last event | `failureStage` |
  |---|---|
  | None | `validate` |
  | `Validating` (OpenTofu `init` is running) | `initialize` |
  | `Planning` | `plan` |
  | `Applying` | `apply` |
  | `Readiness` | `finish` |
  | `Destroying` | `destroy` |

  A command that succeeds sends `none`.
  `onboard` always sends `none`, because it sends a record only after it writes the configuration.
- For `cloud`, the sender names four clouds that the DMI vendor alone cannot show reliably: `gcp` (vendor `Google`), `aws` (`Amazon EC2`), `azure` (`Microsoft Corporation` with Azure's chassis asset tag; a local Hyper-V VM has the same vendor), and `oracle` (Oracle's chassis asset tag).
  Any other vendor is sent as read, for example `digitalocean` or `dell inc.`, so a machine outside a cloud sends its maker.
  `unknown` means the vendor cannot be read.
- For `hardware`, the sender names NVIDIA machines from their firmware and PCI devices, as 5.x did; `other` means firmware that names two conflicting NVIDIA machines.
  Any other Linux machine sends its DMI product name as read, for example `poweredge r760xa`.
- `deploymentSource` and `cloud` are independent.
  For example, a Brev machine on GCP sends `brev` and `gcp`.
- For `destroy`, the configuration fields come from the saved document `<state-dir>/intent.json`.
- If the sender cannot read the configuration, for example when `apply` fails at `validate` or `intent.json` is missing on `destroy`, it sends these values:
  - `computeDriver` and `webSearch`: `unknown`
  - `harnesses`, `models`, and `inferenceHosts`: empty lists
  - `sandboxCount` and `agentCount`: `0`
  - `mcpConfigured`: `false`

  Configuration charts must leave out records where `computeDriver` is `unknown`.

## Deployment Source Marker

`deploymentSource` reads a marker that the machine image sets.
NemoClaw does not detect the platform itself.

The marker is sent as read, for example `brev`, `omnistation`, or `colossus`.
`none` means no marker is present, or it is empty or cannot be read.
A host without a marker is never counted as Brev.
The image owners must set the marker.
For Brev, the owners of the [brevdev/nemoclaw-image](https://github.com/brevdev/nemoclaw-image) repository set it.

The marker is the file `/etc/nemoclaw/deployment-source`.
It holds one word on one line, such as `brev`.

## Record Rules

- The fields NemoClaw names itself (`operation`, `outcome`, `effect`, `failureStage`, `buildKind`, `hostContext`, `computeDriver`) keep `other` for a value the code does not know.
  The fields read from the machine or the configuration send the value as read, except where [Field Rules](#field-rules) say otherwise.
- A value the sender cannot read is sent as `unknown`.
  No field has a separate status field.
  These are the exceptions: `deploymentSource` sends `none`, and an unread configuration sends the values in [Field Rules](#field-rules).
- For `harnesses`, `models`, and `inferenceHosts`, the sender first replaces each value as the field rules say (with `other` or `unknown`), then removes duplicates, then sorts the list.
  The collector does not enforce unique list items, so the sender must.
  The collector stores each list item as a separate value, so each value can be counted.
  An empty list stays empty; the collector then stores no value for that field.
- Within a major version, changes are additive only.
  A 6.x minor version can add fields.
  It never renames a field, removes a field, or changes a field's type.
- Version 6.0 keeps 5.1's fields and types and lists no values, so a new value needs no schema change.
  It sends machine and configuration values as read and inference endpoints as domains; refer to [Field Rules](#field-rules).
- Version 6.0 has no messaging or tool fields.
  A later 6.x minor version is planned to add them.
- The record does not cover people who run OpenTofu directly without the `nemoclaw` CLI.

## Never Sent

The record never carries any of these:

- Deployment, sandbox, service, agent, or user names, or the machine's host name
- File paths
- URLs, endpoint paths, and ports; an inference endpoint is sent only as its domain, as [Field Rules](#field-rules) say
- IP addresses and resource addresses
- Image names
- Credentials, keys, and tokens
- Prompts
- Error text

## Install ID File

The sender keeps `telemetry.json` in a `nemoclaw` directory under the user configuration directory of the operating system:

| OS | Directory |
|---|---|
| Linux | `$XDG_CONFIG_HOME/nemoclaw`, or `~/.config/nemoclaw` when `XDG_CONFIG_HOME` is not set |
| macOS | `~/Library/Application Support/nemoclaw` |
| Windows | `%APPDATA%\nemoclaw` |

The file is per user, not per deployment, so it is never in the `--state-dir` directory.
The file holds these values:

- The install ID, a random UUID created on first run and not derived from the machine
- The version of the last run that sent a record

Deleting the file creates a new install ID on the next run.

If the file is missing or invalid and the directory is writable, the sender writes a fresh lowercase UUID (v4) and sends `firstRun: true`.
If the file cannot be written, the sender sends `installId: unknown` and `firstRun: false`.
Unique-install counts leave out `unknown`.

## OpenShell Telemetry

The OpenShell gateway that NemoClaw manages has its own telemetry, separate from this record.
When NemoClaw manages the gateway, the gateway's telemetry follows NemoClaw's: it is off when `NEMOCLAW_DISABLE_TELEMETRY` or one of the CI variables above is set, by the same rule as for the record, and on otherwise.
NemoClaw sets `OPENSHELL_TELEMETRY_ENABLED` for Docker and Podman, and `server.telemetryEnabled` on Kubernetes.
NemoClaw decides the setting when it plans the deployment and records it with the gateway, so the provider never reads the caller's environment for it.
A plan run with the other switch value replaces a Docker or Podman gateway, keeping its storage, and upgrades a Kubernetes gateway's release; it never reports the gateway as drifted.
NemoClaw leaves an external gateway's telemetry alone.
The OpenShell library inside the CLI is built without telemetry.

## NemoClaw v0 Schema

NemoClaw v0 sends schema 4.x under the same client ID.
This record is schema 6.0.
The two schemas run side by side under that client ID.
