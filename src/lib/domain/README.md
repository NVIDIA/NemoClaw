<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Domain helpers

Domain modules contain pure policy and decision logic. They should not import oclif, spawn processes, read host state directly, or call Docker/OpenShell.

Preferred layout:

```text
src/lib/domain/<area>/<topic>.ts
src/lib/domain/<area>/<topic>.test.ts
```

Flat files are acceptable for small cross-cutting helpers, but workflow-specific logic should live under an area directory that matches the command/action stack when practical:

```text
src/commands/internal/<area>/<verb>.ts
src/lib/actions/<area>/<verb>.ts
src/lib/domain/<area>/<topic>.ts
```

Configuration export represents retained startup intent from a validated managed-image receipt.
Preserve image authority and full residual profile comparison when admitting a supported setting.
Export leaves out the source image's `filesystem_policy`, `process`, and `landlock` sections and reports each one.

Web-search export preserves Brave for OpenClaw and admits Tavily for OpenClaw and Hermes.
The verifier checks the registered provider, its actual profile binding, credential names, and sandbox attachments.
Hermes source deployments use the `tavily-hermes-v1` profile; both Tavily profiles export as one Tavily `kind: api` integration.
Each search integration keeps its source profile's endpoint, key placement, and allowed requests, and a test compares the mapping with the shipped profiles.
Only the primary agent receives the named integration grant. Disabled search creates no grant, and
Deep Agents keeps its explicitly disabled export baseline. Missing or mismatched provider evidence
must prevent publication. Export does not read provider credential values.

Messaging export verifies the persisted plan against the built plan and the attached providers.
It writes Telegram, Discord, Slack, and Microsoft Teams for OpenClaw and Hermes.
It reports every other channel with the reason it is left out.

V1alpha1 configuration export omits corporate CA material and its digest. An otherwise supported
managed sandbox with an imported CA remains exportable after its retained bundle and startup-profile
digest pass workload authority validation. CA state still participates in stable observation.
Missing, malformed, or mismatched CA state must prevent publication. Export does not change sandbox trust or transfer
source-host trust to another deployment; review destination trust separately.
Verification carries only the CA omission flag to the CLI, outside the exported source values.
After successful export, the CLI reports that omission on stderr, including with `--json`.
The notice leaves YAML and the version 1 JSON result unchanged.

Read-only host mounts are reported, not exported. The verifier checks the retained declarations again
with `retainedReadOnlyHostMountDeclarations`, which applies onboarding's declaration rules that need no
host access and requires each host directory in the resolved form that onboarding stores. It then
repeats each host directory, sandbox target, and read-only flag in one `omitted hostMounts` report
entry. Invalid declarations prevent publication. The report never carries the captured source
identity or any file contents.

Managed OpenClaw exports `agents[].tools.disclosure: direct` only when the registry selection agrees with
the validated startup profile. Absent or explicit `progressive` selection keeps
the canonical omission. Model compatibility can still downgrade runtime tool
behavior. Preserve managed-image authority and full residual profile equality;
admitting disclosure must not admit extra tool gateways or minimal-bootstrap settings.
Hermes keeps its canonical export without `tools`; a retained direct selection or
profile is unsupported even when those two sources agree.

One or more uniquely named read-only secondary OpenClaw agents can share the primary hosted route
on Docker and export in runtime order. Runtime `main` remains the sole default and exports as
`primary`; each secondary keeps its compatible, nonreserved ID and exports
`tools: {allow: [read]}`. Execution, interfaces, authentication, and observability remain primary-owned. The
generator and exporter use the same manifest normalizer in `src/lib/extra-agents-validation.ts`.
Canonical workspace paths stay implicit. Verify the whole retained manifest before
admitting that leaf in the residual profile comparison; other agent settings still
need their own supported projection. Apply the roster and route constraints only
to documents using `tools.allow`, preserving existing v1 agent shapes.

The attached-Ollama source model admits the same roster constraints, but this does not authorize
v1alpha1 publication. `config/verify-export-source.ts` rejects Ollama sources at the compatibility
gate, and `config/export-document.ts` rejects local serving providers. Successful publication
depends on the named-service contract in #11928 and the exporter mapping in #12012.
The source checks retain the selected model, shared tuning, external daemon ownership, and
NemoClaw-managed proxy ownership. Export does not change either resource.

Managed OpenClaw exports `harness.settings.interfaces.dashboard.port` when the retained port agrees
with the registry, remote bind agrees with recorded preparation, and the port satisfies v1's
`nvidia.fabric.openclaw` loopback range (`1024`–`65425`). Loopback bind remains implicit, while
`0.0.0.0` remote bind and ports above `65425` are reported in the export report. Legacy registry
entries may omit the port only for the canonical loopback/default-port profile. Retained WSL
host-exposure provenance has no container-config effect and is omitted from portable v1 export.
Custom URLs and device-auth changes remain unsupported. Export does not establish that a dashboard
listener is currently running.

`config/verify-agent-interfaces.ts` owns retained dashboard and API checks for OpenClaw and Hermes,
and `config/export-interfaces.ts` maps verified OpenClaw (`interfaces.dashboard.port`) and Hermes
(`interfaces.terminal.port: 9119`, keeping SDK execution enabled) terminal UI settings while
`config/export-document.ts` merges them with plugin and messaging settings. Hermes's Classic
`dashboard.tui` flag describes browser Chat tab behavior rather than the native terminal. Enabled
Hermes dashboards still require matching registry settings and an allocated API port during source
verification before export writes `interfaces.terminal.port: 9119`.

OpenClaw telemetry supports an enabled local OTLP/HTTP collector at
`http://host.openshell.internal:4318`, a printable ASCII service name of 1–256 characters without
edge spaces, and a sample rate from 0 to 1. Canonical disabled telemetry is omitted. Other disabled
settings, Unicode service names, remote collectors, headers, and credentials remain unsupported.
Export preserves the observed effective policy, including local collector rules, without adding
permissions or claiming collector health.
