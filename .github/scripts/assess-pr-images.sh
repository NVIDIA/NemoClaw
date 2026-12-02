#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

sboms="$RUNNER_TEMP/pr-sboms"
dir=$(mktemp -d "$RUNNER_TEMP/pr-assessment.XXXXXXXX")
jq -ner --argjson agents "$AGENTS" --argjson runtimes "$RUNTIMES" \
  '($agents + $runtimes) | select(length > 0 and length == (unique | length) and
     all(.[]; type == "string" and test("^[a-z0-9][a-z0-9-]{0,63}$"))) | .[]' > "$dir/expected"
while read -r name; do
  repository="ghcr.io/nvidia/nemoclaw/v1/$name"
  for arch in amd64 arm64; do
    asset="$name-$arch.spdx.json"
    if [[ ! -s "$sboms/$asset" ]]; then
      echo "::error::Missing expected SBOM for $name on linux/$arch" >&2
      exit 3
    fi
    # Syft records the manifest it read on the SPDX document's image subject.
    digest=$(jq -er '
      [.relationships[] | select(.spdxElementId == "SPDXRef-DOCUMENT" and .relationshipType == "DESCRIBES").relatedSpdxElement] as $ids |
      [.packages[] | select(.SPDXID as $id | $ids | index($id)) | .checksums[] | select(.algorithm == "SHA256").checksumValue] |
      select(length == 1) | .[0] | select(test("^[a-f0-9]{64}$")) | "sha256:" + .' "$sboms/$asset")
    checksum=$(sha256sum "$sboms/$asset" | cut -d' ' -f1)
    jq -cn --arg digest "$digest" --arg arch "$arch" '{digest:$digest,platform:{os:"linux",architecture:$arch}}' \
      >> "$dir/$name.manifests"
    jq -cn --arg reference "$repository@$digest" --arg platform "linux/$arch" --arg asset "$asset" --arg sha256 "$checksum" \
      '{reference:$reference,platform:$platform,asset:$asset,sha256:$sha256}' >> "$dir/mapping"
  done
  jq -sc --arg repository "$repository" --arg name "$name" '{name:$name,repository:$repository,manifests:{manifests:.}}' \
    "$dir/$name.manifests" >> "$dir/images"
done < "$dir/expected"
jq -s . "$dir/images" > "$dir/inventory.json"
jq -s . "$dir/mapping" > "$dir/sboms.json"
cargo run --locked -q -p nemoclaw-build --no-default-features -- release-assess \
  --inventory "$dir/inventory.json" --sboms "$dir/sboms.json" --sbom-directory "$sboms" \
  --grype "$RUNNER_TEMP/grype-tool/grype" --database "$RUNNER_TEMP/grype-db" --max-db-age-hours 72 \
  --exception-policy .github/security/v1-vulnerability-exceptions.json
