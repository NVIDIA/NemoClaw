#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Usage: release-pins.sh VERSIONS INVENTORY TAG METADATA > PINS
#
# Write the version pins the trusted controller expects for release TAG: from
# the candidate's VERSIONS file, the images that INVENTORY lists, and the agent
# metadata bundles in the METADATA directory. Final assessment checks a draft's
# version-pins.json with it, and the release preflight runs it before anything
# is signed, so both run the same command.
#
# Verifying image metadata needs the SDK, and so the pinned protoc. This
# installs the pinned tools itself and ignores a PROTOC the caller set: the
# repository's Cargo configuration names the one `cargo ci tools` installs.
set -euo pipefail

versions=$1
inventory=$2
tag=$3
metadata=$4

cargo ci tools >&2
unset PROTOC
cargo run --locked -q -p nemoclaw-build -- release-pins \
  --versions "$versions" --inventory "$inventory" --tag "$tag" --agent-metadata "$metadata"
