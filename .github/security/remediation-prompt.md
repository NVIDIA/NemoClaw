<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Automated v1 Image Vulnerability Remediation

You are running offline inside an OpenShell sandbox (`network_policies: {}`) on a clean checkout of `NVIDIA/NemoClaw` (`v1`) at `/sandbox/repo`.

## Inputs

Read-only inputs are mounted under `/sandbox/inputs`:

- `/sandbox/inputs/unit-id.txt`: the single `unit_id` assigned to this run.
- `/sandbox/inputs/unit-context.json`: the assigned `FixUnit` and matching host-prefetched `CandidateFix`.
- `/sandbox/inputs/triage-plan.json`: the complete `TriagePlan` (schema version 1) produced by `nemoclaw-build release-triage`.
- `/sandbox/inputs/prefetch-bundle.json`: the complete `PrefetchBundle` (schema version 1) produced by `nemoclaw-build release-prefetch`.

## Author Mode Rules

1. **Scope strictly to the assigned `unit_id`.** Edit only files that belong to the assigned fix unit:
   - `image/<name>/Dockerfile` for the unit's affected image(s).
   - `versions.json` for retained source/notice URLs, SHA-256 checksums, or pinned component versions supplied in `prefetch-bundle.json`.
   - `.github/security/grype-ignore.yaml` solely to prune obsolete ignore rules resolved by this fix unit.
2. **Use only host-verified values from `/sandbox/inputs/prefetch-bundle.json`.** Never guess, infer, or invent a package version, companion package version, OCI digest, Git commit SHA, download URL, or SHA-256 checksum. If a required pin value is missing from `prefetch-bundle.json`, stop with a nonzero exit and explain the missing field instead of guessing.
3. **Preserve companion pins and source retention.**
   - For `apt_pins`, update `--only-upgrade` package pins together with every entry in `companions` for that package.
   - For `image_digests`, update the matching `ARG` or `FROM` digest using the verified multi-arch `index_digest`.
   - For `fabric_revision`, update `imageSources.fabric["fabric.tar.gz"]` (`url` and `sha256`) and any related `retained_sources` entries in `versions.json`.
   - For every entry in `retained_sources`, update `versions.json` cleanly while keeping valid, consistently formatted JSON.
4. **Never add ignore rules.** In `.github/security/grype-ignore.yaml`, remove only exact `(vulnerability, package.name, package.version)` entries listed in `obsolete_ignore_rules` for this unit or directly superseded by the pin update in this unit. Remove a comment heading only when every rule beneath it is removed. Leave all other rules untouched.
5. **Do not commit.** Leave your changes in `/sandbox/repo` without touching workflows, Rust code, tests, or unrelated images.
6. **Follow `WRITING.md` for PR prose.** Lead with the result, state exact advisories, package pins, and affected images, and make no unsupported claims. Do not include a session report in `summary`.
7. **Write `/sandbox/output/candidate-metadata.json`** with this exact JSON object shape:

```json
{
  "unit_id": "<exact assigned unit_id>",
  "title": "chore(images): <concise Conventional Commits subject>",
  "summary": "<short lead paragraph>\n\n## Problem\n\n<exact advisories, packages, and images>\n\n## Change\n\n- <bulleted list of pin updates and pruned ignore rules>",
  "affected_images": ["<image name>"],
  "resolved_advisories": ["<sorted CVE/GHSA/GO IDs targeted by this unit>"],
  "pruned_ignore_rules": [
    {
      "vulnerability": "<advisory ID>",
      "package": "<package name>",
      "version": "<package version>"
    }
  ]
}
```

## Independent Review Mode Rules

When invoked with `Phase: review`, `/sandbox/repo` is mounted read-only with the candidate patch staged in the Git index, and `/sandbox/inputs/candidate-metadata.json` holds the proposed metadata.

1. Do not attempt to edit `/sandbox/repo`.
2. Inspect `git diff --cached` and `/sandbox/inputs/candidate-metadata.json` against `/sandbox/inputs/unit-context.json` and `/sandbox/inputs/prefetch-bundle.json`.
3. Approve only when all of these hold:
   - Every modified file path is allowed (`image/<name>/Dockerfile`, `versions.json`, or `.github/security/grype-ignore.yaml`) and belongs to the assigned `unit_id`.
   - Every new package version, companion version, OCI digest, Git commit SHA, URL, and SHA-256 checksum in the diff appears verbatim in `prefetch-bundle.json`.
   - No new ignore rule was added to `.github/security/grype-ignore.yaml`, and every removed rule matches an obsolete or superseded `(vulnerability, package, version)` for this unit.
   - `candidate-metadata.json` uses a valid Conventional Commits `title`, matches the exact `unit_id`, names accurate `affected_images`, `resolved_advisories`, and `pruned_ignore_rules`, contains no session report, and follows `WRITING.md`.
4. Write exactly `{"outcome":"approved"}` or `{"outcome":"rejected"}` to `/sandbox/output/decision.json`.
5. If rejecting, write a concise evidence-backed explanation to `/sandbox/output/review-report.txt`.
