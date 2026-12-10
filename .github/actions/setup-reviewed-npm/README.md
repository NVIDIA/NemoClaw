<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Reviewed runner npm

The installer authenticates the official npm archive with the committed SHA-512
and SHA-256 in `ci/reviewed-npm-audit.json`. Before changing global npm, Linux setup
validates that archive with the POSIX validator and its interpreter. It then replaces npm's bundled
tar with the reviewed tar 8.1.0 and applies the existing managed caller migration.
Setup fails if replacement, source verification, or migration fails. Callers must
stop on that failure before running dependency commands. Setup removes its download
directory on either outcome; a failed migration does not roll back global npm.

macOS and native Windows retain the official npm installation. The managed archive
validator requires POSIX Python features, including `resource` and `O_NOFOLLOW`.
This Linux repair does not port that validator or claim remediation on those hosts.

## PR and main consumers

Both workflows use this setup for static checks, compilation, type checking,
installer integration, reviewed graph audits, the real OpenClaw distribution
harness, CLI coverage shards and merging, and plugin coverage. PR also uses it for
docs-only checks, Hugging Face model verification, and SDK archive verification.
Main uses it for SDK packaging and through the reusable sandbox-image workflow.
Some consumers invoke composite actions or the installer script directly.

Trusted consumers use the base checkout or an immutable action commit. Keep the
migration helpers in sparse checkouts alongside the installer. Advance immutable
action references together with their invariant tests. A PR run using base-trusted
actions cannot prove adoption of its own changes; verify those consumers after merge.

## Archive inputs and integrity

`npm ci`, `npm install`, and fetching `npx` commands can extract registry, local,
or cached packages through pacote. Packing local directories creates archives.
Package listing, diff, and explicit node-gyp header installation also read archives.
Lifecycle scripts remain disabled during dependency installation; an explicit
header-install proof exercises node-gyp separately.

The bootstrap processes only the reviewed npm and replacement tar artifacts.
The npm archive identity and tar identity come from the same trusted source as the
installer, rather than candidate lockfiles. The tar replacement helper verifies
its committed SHA-512 and checks the reviewed installed package files.

PR manifests and lockfiles can select archive locations and expected integrity.
Registry metadata can supply integrity when a command has no committed pin.
Caches supply bytes and metadata, but do not make them trusted. Integrity matching
therefore does not replace archive validation, especially when the archive and
expected digest share an owner.

The PR and main distribution-harness jobs run `ci-npm-archive-proof.mts` after setup
and before dependency installation. It traces actual pacote tar loads through a
valid offline `npm ci`, a malformed archive with matching integrity, and recovery.
`managed-npm-archive-proof.mts` covers extraction, listing, diff, creation, headers,
concurrency, and cleanup through the installed npm callers. Job logs retain the
versions, parser trace, and results. These proofs require no inference credential.
