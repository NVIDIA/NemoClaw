#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Usage: stamp.sh TAG ARCHIVES
#
# Write ARCHIVES/nemoclaw-install.sh, the curl installer that release staging
# attaches to TAG: install.sh with TAG and the SHA-256 of each Linux and macOS
# archive in ARCHIVES/SHA256SUMS written in, so it installs that release by
# default and accepts only those archives. Then list it in SHA256SUMS.
set -euo pipefail

tag=$1
archives=$2
source="$(dirname "$0")/install.sh"
installer="$archives/nemoclaw-install.sh"

expressions=(-e "s/^release_tag=\$/release_tag=$tag/")
for platform in linux_amd64 linux_arm64 darwin_arm64; do
  asset="nemoclaw-$tag-$platform.tar.gz"
  digest=$(awk -v asset="$asset" '$2 == asset { print $1; count++ } END { if (count != 1) exit 1 }' "$archives/SHA256SUMS") || {
    echo "::error::SHA256SUMS has no single checksum for $asset."
    exit 1
  }
  expressions+=(-e "s/^release_sha256_$platform=\$/release_sha256_$platform=$digest/")
done
sed "${expressions[@]}" "$source" > "$installer"

grep -qx "release_tag=$tag" "$installer" || {
  echo "::error::$source has no empty release_tag= line to stamp."
  exit 1
}
for platform in linux_amd64 linux_arm64 darwin_arm64; do
  grep -qE "^release_sha256_$platform=[0-9a-f]{64}\$" "$installer" || {
    echo "::error::$source has no empty release_sha256_$platform= line to stamp."
    exit 1
  }
done
if command -v sha256sum > /dev/null; then
  hash=(sha256sum)
else
  hash=(shasum -a 256)
fi
(cd "$archives" && "${hash[@]}" -- nemoclaw-install.sh) >> "$archives/SHA256SUMS"
