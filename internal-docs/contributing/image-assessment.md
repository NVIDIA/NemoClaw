<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Assessing Saved Image Inventories

Use `nemoclaw-build release-assess` to scan saved release SBOMs with pinned Grype 0.121.3.
It reads local inputs and a prepared Grype database, runs Grype with native ignore rules and SARIF output, and prints a report without pulling images, updating the database, or authorizing publication.

## Running an Assessment

From the repository root, pass absolute paths to the saved inputs, Grype 0.121.3 binary, and prepared database cache:

```sh
cargo run --locked -p nemoclaw-build --no-default-features -- release-assess \
  --inventory /path/to/inventory.json \
  --sboms /path/to/sboms.json \
  --sbom-directory /path/to/sboms \
  --grype /path/to/grype \
  --database /path/to/grype-database \
  --max-db-age-hours 72 \
  --ignore-config .github/security/grype-ignore.yaml
```

Use `--timeout-seconds` to change the per-process timeout from its 120-second default.
Use `--format json` for structured output, `--format sarif` for merged native Grype SARIF 2.1.0 output, or omit `--format` for text.

## Interpreting the Result

| Result | Exit code | Action |
|---|---|---|
| Assessment passed | `0` | No blocking finding in complete, valid inputs. Only the release workflow can proceed to promotion and publication. |
| Assessment blocked | `2` | Update the affected dependency or base-image pin and reassess the new image digest. |
| Assessment incomplete | `3` | Repair invalid or missing inputs, refresh the database, or review an unsupported severity, then rerun. |

High and Critical findings with a published fix block publication unless matched by an ignore rule in `.github/security/grype-ignore.yaml`.
High and Critical findings without a fix, and Medium/Low/Negligible/Unknown findings, are reported without blocking.
All outputs report `publication_authorized: false`.

## Ignore Rules

`.github/security/grype-ignore.yaml` uses Grype's native `ignore:` configuration syntax and can be passed directly to `grype -c .github/security/grype-ignore.yaml` or via `--ignore-config`.
Only the top-level `ignore:` key is accepted; scanner database and offline settings remain enforced by `nemoclaw-build`.
Each rule must match an exact advisory ID, package name, and package version so newer advisories on the same package remain blocking.
Record the upstream source, tracking issue, and reassessment expiry in comments above each group.

## Release Gate and Code Scanning

`release-gate` scans saved SBOMs anew with `--ignore-config` and verifies its SHA-256 against `--reviewed-policy-sha256`.
It writes `assessment.json`, `assessment.sarif`, and `gate.json` into a fresh absolute `--output-directory`.
`assessment.sarif` merges Grype's native SARIF runs, retaining High and Critical findings (`level == "error"`) to stay within GitHub Code Scanning's 5,000-result limit, scoping `artifactLocation.uri` with each subject's SBOM filename, and setting `automationDetails.id` to `nemoclaw-v1-images/<tag>/`.

- **Pull requests** (`CI / Images`): `.github/scripts/assess-pr-images.sh` verifies every SBOM matches its built image ID and compares blocking findings against the latest published stable release's SBOMs using the same database. Pre-existing baseline findings do not deadlock unrelated PRs; any newly introduced blocking finding, extra copy, new image with blocking findings, or incomplete scan fails the check.
- **Release candidates** (`release.yml`): `candidate-security` runs report-only and attaches `assessment.json`, `assessment.sarif`, and `gate.json` to the private draft. At 07:37 UTC each day, `rescan` checks the newest numbered candidate of each patch without a final tag. Maintainers also [rescan the approved candidate before tagging](releases.md#publishing).
- **Before signing a final release** (`release.yml`), `rescan` must pass for the highest numbered RC of that version at the final commit. The preflight checks the candidate's registry inventory against the scanned inventory before signing.
- **Final releases** (`release.yml`) require the exact inventory scanned before signing. After staging, `assess` scans again with current `v1` policy and a fresh database, uploads `assessment.sarif` to GitHub Code Scanning, requires exit code `0`, and verifies staged digests with `release-verify-promotion`. Publication stops if assessment assets are attached to the final draft.
- **Daily monitoring** (`v1-vulnerability-monitor.yml`): runs daily at 07:13 UTC (or via `workflow_dispatch`) on `v1`, selects the latest published stable `v0.1.N` release via `release-monitor-plan`, verifies public GHCR packages and release asset digests, scans with `release-gate`, and uploads `assessment.sarif` to Code Scanning.

## Optional Real-Tool Acceptance Test

With verified Syft 1.57.1, Grype 0.121.3, and a fresh database cache:

```sh
cargo test --locked -p nemoclaw-build --no-default-features --test integration \
  release_assessment::real_image_catalogs_retain_four_ecosystems_and_targeted_fixes \
  -- --ignored --exact
```
