#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Read back raw OCI manifest bytes after a successful push, retrying only the
# demonstrated post-push "not found" visibility error with a fixed budget.

set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 <image-reference> <output-file>" >&2
  exit 2
fi

reference="$1"
output_file="$2"

if [ -z "$reference" ] || [[ "$reference" =~ [[:space:]] ]]; then
  echo "ERROR: image reference must be a non-empty single token." >&2
  exit 2
fi
if [ -z "$output_file" ] || [ -L "$output_file" ] || [ -d "$output_file" ]; then
  echo "ERROR: output path must name a regular file destination." >&2
  exit 2
fi
output_dir="$(dirname -- "$output_file")"
if [ ! -d "$output_dir" ]; then
  echo "ERROR: output directory does not exist: $output_dir" >&2
  exit 2
fi

max_attempts=8
tmp_output="$(mktemp "${TMPDIR:-/tmp}/nemoclaw-manifest-raw.XXXXXX")"
error_log="$(mktemp "${TMPDIR:-/tmp}/nemoclaw-manifest-inspect-err.XXXXXX")"
trap 'rm -f -- "$tmp_output" "$error_log"' EXIT

status=1
for ((attempt = 1; attempt <= max_attempts; attempt += 1)); do
  : >"$tmp_output"
  : >"$error_log"
  if docker buildx imagetools inspect "$reference" --raw >"$tmp_output" 2>"$error_log"; then
    cat "$error_log" >&2
    cat "$tmp_output" >"$output_file"
    if [ "$attempt" -gt 1 ]; then
      echo "::notice::Post-push manifest readback recovered for ${reference} on attempt ${attempt}/${max_attempts}." >&2
    fi
    exit 0
  else
    status="$?"
  fi

  cat "$error_log" >&2
  last_line="$(awk 'NF { line=$0 } END { sub(/\r$/, "", line); print line }' "$error_log")"
  if [ "$status" -ne 1 ] || [ "$last_line" != "ERROR: ${reference}: not found" ]; then
    echo "ERROR: post-push manifest readback failed without retry for ${reference} (attempt ${attempt}/${max_attempts}, exit ${status})." >&2
    exit "$status"
  fi

  if [ "$attempt" -eq "$max_attempts" ]; then
    echo "ERROR: post-push manifest readback remained not found for ${reference} after ${max_attempts} attempts." >&2
    exit "$status"
  fi

  if [ "$attempt" -le 4 ]; then
    delay="$((1 << attempt))"
  else
    delay=30
  fi
  echo "::warning::Post-push manifest readback returned not found for ${reference} on attempt ${attempt}/${max_attempts}; retrying in ${delay}s." >&2
  sleep "$delay"
done

exit "$status"
