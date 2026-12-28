<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Agent Runtime Sources

[The shared Dockerfile](fabric/Dockerfile) pins Fabric source and base images.
Fabric owns the adapter implementations, native schemas, and configuration mapping installed by these recipes.
NemoClaw preserves the upstream descriptors.
NemoClaw doesn't patch the Fabric runtime or its adapter implementations.
Upstream notices remain in installed wheels and the retained source archive under `/opt/nemoclaw/source/`.
`fabric-vendor.tar.gz` retains Fabric's locked Cargo dependency sources and their original notices beside `fabric.tar.gz`.
The native Python wheel compiles with Cargo offline against that vendor tree.
`rust-COPYRIGHT-library.html` retains the standard-library notices from the Rust toolchain that compiles the wheel.
Refer to [Retained Rust Sources](SOURCES.md), retained at `/opt/nemoclaw/source/local/SOURCES.md`, for extraction and rebuild instructions.
See [Fabric's license](fabric/FABRIC-LICENSE) and the notices beside its adapter sources.

Image dependency installation exports Fabric's pinned root `uv.lock` with `uv export --frozen --no-default-groups --no-emit-local`, selecting the Python adapter's extra when present.
These images install Fabric's locally built wheels alongside the export without independently resolving dependency versions.
Fabric's Hermes extra doesn't install Hermes Agent, so the Hermes image then installs Hermes Agent's own `uv.lock` with its `mcp` extra, which MCP servers configured through Fabric need, and Hermes from its release source.
From the lock's `messaging` extra, the image installs only `aiohttp` and its dependencies, which Hermes's API server needs; it prunes the messaging platform clients.
Hermes's lock settles the packages it shares with Fabric; [the Hermes source notice](fabric/HERMES-NOTICE.md) records the release.
The image installs the lock's exported packages as resolved, including the dependency overrides it records, such as Pillow 13.0.0 in place of browser-harness's Pillow 12.3.0 pin, and accepts only the dependency-check mismatches those overrides cause, using Hermes's own `pm.pip_check`.
The Hermes image copies Hermes's built dashboard and TUI bundle unmodified from Hermes's published image for the same release, after checking that every file that image shares with the release source matches it, apart from the `README.md` its build empties.
The Hermes image also installs the official [Switchyard Relay plugin 0.3.2](https://github.com/NVIDIA/NeMo-Relay-Plugins/releases/tag/switchyard-plugin-0.3.2) bundle for its target architecture.
The unmodified bundle retains its licenses, notices, attributions, schema, and manifest under `/opt/nemo-relay/plugins/switchyard/`.

Images that run Node.js retain its license, which carries the notices of the libraries its executable bundles, at `/usr/local/share/doc/node/LICENSE`.
OpenClaw's published image omits OpenClaw's MIT license, so the OpenClaw image retains the license from the pinned release's commit at `/opt/nemoclaw/source/openclaw-LICENSE`.
Its native UBJS and CUA component sources and CUA's runtime modification script are retained under `/opt/nemoclaw/source/openclaw/`; [OpenClaw Native Sources](fabric/OPENCLAW-SOURCES.md) records the revisions and extraction/build instructions.
Bun's image omits Bun's license, so the OpenCode image retains it at `/opt/nemoclaw/source/bun-LICENSE.md`; Bun statically links JavaScriptCore and TinyCC, which are under LGPL-2.1.
The Claude image installs claude-agent-sdk, whose wheels bundle the Claude Code CLI; Claude Code is Anthropic's proprietary software under [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance), not the SDK's MIT license.

The Codex image retains `codex-LICENSE` and `codex-NOTICE` from Codex 0.154.0, including its Ratatui attribution, under `/opt/nemoclaw/source/`.
[Codex Sources and Notices](fabric/CODEX-SOURCES.md) describes its retained source, Bubblewrap license, ripgrep/Zsh notices, and matching Rust standard-library notices.
The Deep Agents image retains `langsmith-LICENSE` from LangSmith 0.11.1 and `sqlite-vec-LICENSE-MIT` from sqlite-vec 0.1.9 there; sqlite-vec offers MIT as a license choice.
The Hermes image retains `anydoc-LICENSE` from firecrawl-anydoc 0.2.4, including the Sideguide Technologies copyright notice, and `xterm-LICENSE` from the dashboard's xterm.js 6.0.0 there.
It also retains `jetbrains-mono-OFL.txt` for the three JetBrains Mono terminal webfonts, matched to their upstream source revision by file hash.
These files are unmodified upstream copies whose exact source commits and SHA-256 values `versions.json` pins.
`/opt/nemoclaw/source/hermes/hermes-NOTICES.md` retains frontend dependency notices.
Move these notice pins with the corresponding versions in Fabric's or Hermes's dependency lock.
They supplement retained upstream attributions; they do not establish complete notice or source coverage for embedded native executables or frontend bundles.

The OpenClaw image also installs the official `nemo-relay-openclaw` 0.11.3 plugin and its `nemo-relay-node` 0.11.3 native binding for the target architecture under `/opt/nemo-relay/plugins/openclaw/`, retaining their Apache-2.0 `LICENSE` from `NVIDIA/NeMo-Relay` 0.11.3 and its matching source archive under `/opt/nemoclaw/source/openclaw/`.
The Deep Agents image also exports Fabric's `relay` extra (`nemo-relay` 0.11.0).
Pi's builder follows Fabric's focused installation recipe and packs its adapter, common, and contract packages; those pinned packages are not published on npm.
The runtime contains their packed code and npm's locked dependencies, including Pi's declared peers, without the Fabric source tests.
The Pi image also installs Fabric's locked `nemo-relay-cli-bin` 0.11.0 CLI and the matching Relay Pi extension from `NVIDIA/NeMo-Relay` 0.11.0 under `/opt/nemo-relay/plugins/pi-extension/`, retaining its Apache-2.0 license.
Fabric owns those source tests.

The [image metadata contract](../internal-docs/design/fabric-management.md#image-metadata) describes the catalog labels and runtime manifests these recipes produce.
