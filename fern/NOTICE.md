<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Fern Integration Sources

The v1 integration adapts NVIDIA NemoClaw's Apache-2.0 documentation configuration and publishing workflows from [main revision f5c05a0e6a59bd5133c50e31becbff25af274c33], now on the `v0` branch,(https://github.com/NVIDIA/NemoClaw/tree/f5c05a0e6a59bd5133c50e31becbff25af274c33).
Upstream NVIDIA copyright notices remain in adapted files.
`assets/NVIDIA_symbol.svg` is copied unchanged from that revision; it contains the NVIDIA brand mark.

Modifications on 2026-09-15:

- Extend `fern/docs.yml` with Latest (main) and v1 version entries, retaining main's routes, redirects, components, styling, and Fern CLI pin.
- Darken the light-mode accent to satisfy Fern's contrast check; retain NVIDIA green in dark mode.
- Adapt PR preview, staging, release publishing, and preview cleanup behavior into `.github/workflows/docs.yml` and `crates/nemoclaw-build/src/fern.rs`; on 2026-10-05 that publisher moved from `tools/docs/fern.py` to Rust without changing its behavior.
- Generate v1 pages through Cargo and preserve main's generators in an isolated import pinned by `main-source.json`.
- Use a separate locked npm manifest containing only `yaml` for the imported generators, executed with Node's built-in TypeScript support.
- Rewrite imported absolute Markdown snippet paths from `/../docs/` to `/_main/docs/`; retain the original content and notices.
- Isolate previews with `nemoclaw-v1` IDs and gate shared-site release publication on explicit enablement after publisher coordination.
- Reuse the reviewed-npm setup action at main revision `4e9f579183477b984c009cce0f47a1361e5eddef`; its upstream notice and audited npm identity remain in that action's repository checkout.

Modifications on 2026-12-08, after `main` became `v0`: rename the pin to `v0-source.json`, the import to `fern/_v0/` (snippet paths now rewrite to `/_v0/docs/`), the generator manifest to `tools/docs/v0`, and the page flag to `from-v0`.

NemoClaw Agent Configs reuses the home, header, and layout builder from the [pinned v0 source](./v0-source.json), starting with the [NemoClaw v0 product selector](https://github.com/NVIDIA/NemoClaw/commit/4649634639d2ddcb26b84cb34db63b2d4176a8a1).
The v1 publisher scopes both official instances to `/nemoclaw/v1`.

The generator, its tests, and the publisher's tests under `crates/nemoclaw-build` are original NemoClaw code; `src/fern.rs` adapts main's publishing workflow as listed above.
