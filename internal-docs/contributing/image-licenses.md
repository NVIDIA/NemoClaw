<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Reviewing Image Licenses

Publishing a v1 image redistributes every component in it, so each image's licenses must allow that before a final release.
This page describes release review requirements, excluded images, and retained sources and notices.
A technical audit is evidence for a release decision; it does not authorize publication.

## Images Releases Don't Publish

Releases stage and publish only the public release set: `deepagents`, `hermes`, and `openclaw` from the Bake file's `release-agents` group, `vllm`, `ollama`, and `llama-cpp` from `runtimes`, and `ollama-proxy`.
A release doesn't push, list, assess, attest, or publish the other harnesses.
In particular, `claude` cannot be redistributed because its claude-agent-sdk wheels bundle the Claude Code CLI, which is Anthropic's proprietary software, "© Anthropic PBC. All rights reserved"; redistributing it needs Anthropic's permission, which NVIDIA doesn't have.
CI still builds and checks the other agent images, and users build them locally, as [Building Agent Images](../../docs/build-deploy/build.md#building-agent-images) describes.
The published release images proceed through the review below.

## When an Image Needs OSRB

An image needs no OSRB sign-off when every component's license allows redistribution with only its notices: MIT, Apache-2.0, BSD, ISC, and similar permissive licenses.
The image must still retain those notices.
An image needs OSRB sign-off when it contains any of these:

- a component under a third-party proprietary license;
- a component under a copyleft license, such as GPL, LGPL, AGPL, or MPL, whose source or notice terms apply;
- a component whose license is unknown or missing.

NVIDIA proprietary components, such as CUDA libraries, need no OSRB sign-off under this rule; their own license's redistribution terms still apply.

## Retained Sources and Notices

[Agent image sources](../../image/NOTICE.md) and the runtime image notice files describe retained dependency notices and source archives.
[Retained Rust Sources](../../image/SOURCES.md) and [OpenClaw Native Sources](../../image/fabric/OPENCLAW-SOURCES.md) provide extraction and rebuild instructions.

## Remaining Release Evidence

Reconcile retained notices and sources against every final platform artifact, including native executables and frontend bundles that package metadata can miss.
Retaining a source archive or notice does not establish complete coverage.
[#15077](https://github.com/NVIDIA/NemoClaw/issues/15077) tracks recipient-accessible source delivery and Bun relinking materials for the `v0.1.0` container images.

## Reviewing a Release

Before [publishing](releases.md#publishing), review the candidate whose images the final release will reuse. Repeat the review for any changed digest.

1. Download every platform's SPDX asset and `sboms.json` from the private candidate draft, as [SBOM assets](releases.md#sbom-assets) describes.
2. Classify each package by its declared license expression: take the most permissive choice of an `OR`, and the most restrictive term of an `AND`.
3. Resolve entries the SBOM marks `NOASSERTION` from their registry's metadata, such as [deps.dev](https://deps.dev) for Cargo, Go, npm, and PyPI packages, or from the upstream repository's license.
4. Inspect the image for components the SBOM can't see, such as executables bundled inside a package or libraries copied without package metadata.
5. Check that the image retains each component's license and notices, and record applicable source, relinking, and redistribution requirements.
6. Record the source delivery mechanism and applicable approval coverage against each final platform manifest digest.

No automated license gate establishes these release decisions; review each final release's images.
