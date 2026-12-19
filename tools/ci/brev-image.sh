#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Bind the Brev image transfer to its source revision, target, archive, and OCI digest.
set -euo pipefail

target_spec() {
  local target="${1:-openclaw}"
  case "${target}" in
    openclaw)
      TARGET_NAME="openclaw"
      TARGET_REPO="nc-fabric"
      TARGET_TAG="nc-fabric:openclaw"
      ;;
    deepagents)
      TARGET_NAME="deepagents"
      TARGET_REPO="nc-fabric"
      TARGET_TAG="nc-fabric:deepagents"
      ;;
    ollama)
      TARGET_NAME="ollama"
      TARGET_REPO="nc-prototype-ollama"
      TARGET_TAG="nc-prototype-ollama:rust-v1"
      ;;
    *)
      echo "unsupported Brev candidate image target: ${target}" >&2
      exit 2
      ;;
  esac
}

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
  local target="${3:-openclaw}"
  local digest sha
  target_spec "${target}"
  digest="$(jq -er --arg target "${TARGET_NAME}" '.[$target]["containerimage.digest"] | strings' "${root}/metadata.json")"
  if [[ ! "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "build did not produce an immutable image digest" >&2
    exit 1
  fi
  sha="$(archive_hash "${root}")"
  jq -nc \
    --arg target "${TARGET_NAME}" \
    --arg revision "${revision}" \
    --arg sha256 "${sha}" \
    --arg image "${TARGET_REPO}@${digest}" \
    '{target: $target, revision: $revision, sha256: $sha256, image: $image}' \
    > "${root}/candidate.json"
}

load() {
  local root="$1"
  local revision="$2"
  local target="${3:-openclaw}"
  local manifest_target manifest_revision manifest_sha manifest_image actual_sha inspect_json
  target_spec "${target}"
  manifest_target="$(jq -r '.target // "openclaw"' "${root}/candidate.json")"
  if [[ "${manifest_target}" != "${TARGET_NAME}" ]]; then
    echo "candidate image target mismatch: expected ${TARGET_NAME}, observed ${manifest_target}" >&2
    exit 1
  fi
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
  if [[ ! "${manifest_image}" =~ ^${TARGET_REPO}@sha256:[0-9a-f]{64}$ ]]; then
    echo "candidate image digest is invalid" >&2
    exit 1
  fi
  docker image load -i "${root}/image.tar"
  inspect_json="$(docker image inspect "${TARGET_TAG}")"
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

if [[ "$#" -lt 3 || "$#" -gt 4 ]]; then
  echo "usage: $0 record|load <directory> <revision> [openclaw|deepagents|ollama]" >&2
  exit 2
fi

case "$1" in
  record) record "$2" "$3" "${4:-openclaw}" ;;
  load) load "$2" "$3" "${4:-openclaw}" ;;
  *)
    echo "usage: $0 record|load <directory> <revision> [openclaw|deepagents|ollama]" >&2
    exit 2
    ;;
esac
