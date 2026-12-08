#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

dir=$(mktemp -d "$RUNNER_TEMP/pr-assessment.XXXXXXXX")
sboms="$dir/sboms"
mkdir "$sboms"
jq -ner --argjson agents "$AGENTS" --argjson runtimes "$RUNTIMES" \
  '($agents + $runtimes) | select(length > 0 and length == (unique | length) and
     all(.[]; type == "string" and test("^[a-z0-9][a-z0-9-]{0,63}$"))) | .[]' > "$dir/expected"
while read -r name; do
  repository="ghcr.io/nvidia/nemoclaw/v1/$name"
  group=$name
  if jq -e --arg name "$name" 'index($name) != null' <<< "$AGENTS" > /dev/null; then group=agents; fi
  for arch in amd64 arm64; do
    asset="$name-$arch.spdx.json"
    artifact="$RUNNER_TEMP/pr-sboms/pr-sboms-$group-linux_$arch"
    if [[ ! -s "$artifact/$asset" ]]; then
      echo "::error::Missing expected SBOM for $name on linux/$arch" >&2
      exit 3
    fi
    cp "$artifact/$asset" "$sboms/$asset"
    # Syft identifies docker:sha256:<config> by the Docker config ID and records
    # the manifest checksum on that same SPDX image subject.
    if ! digest=$(jq -er --rawfile image "$artifact/$name-$arch.image-id" '
      [.relationships[] | select(.spdxElementId == "SPDXRef-DOCUMENT" and .relationshipType == "DESCRIBES").relatedSpdxElement] as $ids |
      [.packages[] | select(.SPDXID as $id | $ids | index($id)) |
        select(.primaryPackagePurpose == "CONTAINER" and .name == "sha256" and
          (.versionInfo | test("^[a-f0-9]{64}$")) and ("sha256:" + .versionInfo) == ($image | rtrimstr("\n"))) |
        .checksums[] | select(.algorithm == "SHA256").checksumValue] |
      select(length == 1) | .[0] | select(test("^[a-f0-9]{64}$")) | "sha256:" + .' "$sboms/$asset"); then
      echo "::error::SBOM does not describe the built image for $name on linux/$arch" >&2
      exit 3
    fi
    checksum=$(shasum -a 256 "$sboms/$asset" | cut -d' ' -f1)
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
baseline_args=()
if [[ -n "${BASELINE_SBOMS_DIR:-}" ]]; then
  if [[ ! -s "$BASELINE_SBOMS_DIR/inventory.json" || ! -s "$BASELINE_SBOMS_DIR/sboms.json" ]]; then
    echo "::error::Missing baseline inventory or SBOM manifest" >&2
    exit 3
  fi
  jq --slurpfile expected <(jq -Rn '[inputs]' "$dir/expected") '
    [.[] | select(.name as $name | $expected[0] | index($name) != null)]
  ' "$BASELINE_SBOMS_DIR/inventory.json" > "$dir/baseline-inventory.json"
  if jq -e 'length > 0' "$dir/baseline-inventory.json" > /dev/null; then
    jq --slurpfile inv "$dir/baseline-inventory.json" '
      [.[] | select(.reference as $ref | any($inv[0][]; .repository as $repo | $ref | startswith($repo + "@")))]
    ' "$BASELINE_SBOMS_DIR/sboms.json" > "$dir/baseline-sboms.json"
    while read -r asset; do
      if [[ ! -s "$BASELINE_SBOMS_DIR/$asset" ]]; then
        echo "::error::Missing baseline SBOM asset $asset in $BASELINE_SBOMS_DIR" >&2
        exit 3
      fi
    done < <(jq -r '.[].asset' "$dir/baseline-sboms.json")
    baseline_args=(
      --baseline-inventory "$dir/baseline-inventory.json"
      --baseline-sboms "$dir/baseline-sboms.json"
      --baseline-sbom-directory "$BASELINE_SBOMS_DIR"
    )
  fi
fi

"$3" release-assess \
  --inventory "$dir/inventory.json" --sboms "$dir/sboms.json" --sbom-directory "$sboms" \
  --grype "$1" --database "$2" --max-db-age-hours 72 \
  --exception-policy .github/security/v1-vulnerability-exceptions.json \
  ${baseline_args[@]+"${baseline_args[@]}"}
