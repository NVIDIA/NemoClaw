#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Bind the Brev image transfer to its source revision, archive, and OCI digest.
set -euo pipefail

archive_hash() {
  local archive="$1/image.tar"
  test -f "${archive}"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${archive}" | awk '{ print $1 }'
  else
    shasum -a 256 "${archive}" | awk '{ print $1 }'
  fi
}

record() {
  local root="$1"
  local revision="$2"
  local digest sha
  digest="$(jq -er '.openclaw["containerimage.digest"] | strings' "${root}/metadata.json")"
  if [[ ! "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "build did not produce an immutable image digest" >&2
    exit 1
  fi
  sha="$(archive_hash "${root}")"
  jq -nc \
    --arg revision "${revision}" \
    --arg sha256 "${sha}" \
    --arg image "nc-fabric@${digest}" \
    '{revision: $revision, sha256: $sha256, image: $image}' \
    > "${root}/candidate.json"
}

load() {
  local root="$1"
  local revision="$2"
  local manifest_revision manifest_sha manifest_image actual_sha inspect_json
  manifest_revision="$(jq -er '.revision | strings' "${root}/candidate.json")"
  if [[ "${manifest_revision}" != "${revision}" ]]; then
    echo "candidate source revision mismatch" >&2
    exit 1
  fi
  manifest_sha="$(jq -er '.sha256 | strings' "${root}/candidate.json")"
  actual_sha="$(archive_hash "${root}")"
  if [[ "${manifest_sha}" != "${actual_sha}" ]]; then
    echo "candidate archive checksum mismatch" >&2
    exit 1
  fi
  manifest_image="$(jq -er '.image | strings' "${root}/candidate.json")"
  if [[ ! "${manifest_image}" =~ ^nc-fabric@sha256:[0-9a-f]{64}$ ]]; then
    echo "candidate image digest is invalid" >&2
    exit 1
  fi
  docker image load -i "${root}/image.tar"
  inspect_json="$(docker image inspect nc-fabric:openclaw)"
  if ! jq -e '.[0].Os == "linux" and .[0].Architecture == "amd64"' <<<"${inspect_json}" >/dev/null; then
    echo "candidate image must target linux/amd64" >&2
    exit 1
  fi
  if ! jq -e --arg image "${manifest_image}" '((.[0].RepoDigests // []) | index($image)) != null' <<<"${inspect_json}" >/dev/null; then
    echo "loaded candidate does not retain the build's repository digest" >&2
    exit 1
  fi
  printf '%s\n' "${manifest_image}" > "${root}/image-ref"
}

if [[ "$#" -ne 3 ]]; then
  echo "usage: $0 record|load <directory> <revision>" >&2
  exit 2
fi

case "$1" in
  record) record "$2" "$3" ;;
  load) load "$2" "$3" ;;
  *)
    echo "usage: $0 record|load <directory> <revision>" >&2
    exit 2
    ;;
esac
