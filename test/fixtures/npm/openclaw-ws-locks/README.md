<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# OpenClaw WebSocket repair lock fixtures

These gzip files preserve the complete lockfile bytes reviewed in
[NemoClaw #14973](https://github.com/NVIDIA/NemoClaw/pull/14973), commit
`b720c88b364975c14db1c0acb3f578ba0d020343`.
Compression uses gzip with timestamp zero. Decompression requires no network or package installation.

`test/automation/releases/reviewed-npm-ws-lock-artifacts.test.ts` passes these bytes through the production
identity selector and strict lock verifier. Each graph must select its reviewed identity and reject
one-byte lock drift. Tests retain the historical replacement digests listed below when production adopts a newer lock.

The fixtures contain dependency metadata only. Tests do not execute package scripts.
Registry metadata uses the existing deterministic test stub; these cases do not claim a live registry audit.

| Fixture | Source path at the reviewed commit | Uncompressed SHA-256 | Gzip SHA-256 |
| --- | --- | --- | --- |
| `openclaw-runtime.json.gz` | `agents/openclaw/openclaw-runtime/package-lock.json` | `4a70b6aa6b7be9aa37a16e891814a6a85d5e187885bb8b8a8fd4495a083b6ce6` | `b0ad9507a26f3d603abd02c787b30ba424f9f3374cd907604a7f05f3a01fbf8b` |
| `openclaw-migration-2026.9.5-runtime.json.gz` | `agents/openclaw/openclaw-migration-2026.9.5-runtime/package-lock.json` | `a49f02c2ccb341c13e61c73d70eee1541e17f37f6d2b43f3e2eb037b09cf6e1e` | `97d07d7e02f9c2f2c6634c05645febdda6695ef2ebf514ae480c1fa2aecbeef8` |
| `openclaw-migration-2026.9.7-runtime.json.gz` | `agents/openclaw/openclaw-migration-2026.9.7-runtime/package-lock.json` | `8d2e2b054ccd293edb6d23a7e0411ee643ab51afc831ef88b505d2df2ffe96a0` | `c466e19b4d8f1e4d454efd8116e2b041145a6f73496ed2c7e16bac5b60e746fd` |
