#!/bin/sh
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Push one image to its registry.
#
#   push-image.sh REFERENCE
#
# GHCR has refused manifests with 400 Bad Request and accepted them when the
# job ran again. A repeated push uploads only what the registry lacks, so a
# refusal with 400, 408, 429, or a server error, or a failed request to the
# registry, is tried again after 10 and then 30 seconds. Any other failure,
# such as a denied login, ends the push at once.
set -eu
reference=$1
errors=$(mktemp)
trap 'rm -f "$errors"' EXIT

attempt=1
delay=10
until docker push --quiet "$reference" > /dev/null 2> "$errors"; do
  detail=$(tr '\n' ' ' < "$errors" | sed 's/ *$//')
  # With the containerd image store, which CI / Images uses, Docker names the
  # status the registry answered but not the reason it gave; the added space
  # ends a status that has no reason text. Docker's classic image store words
  # refusals differently, so there they end the push at once.
  code=$(printf '%s \n' "$detail" |
    sed -n 's/.*unexpected status from [A-Z]* request to [^ ]*: \([0-9][0-9][0-9]\) .*/\1/p')
  case $code in
    400 | 408 | 429 | 5??) temporary=true ;;
    # Without a status, a failed request to the registry is temporary, but a
    # failed request to the Docker engine's socket is not.
    '') if printf '%s\n' "$detail" | grep -Eq '[A-Z][a-z]+ "https://'; then
          temporary=true
        else
          temporary=false
        fi ;;
    *) temporary=false ;;
  esac
  if [ "$temporary" = false ] || [ "$attempt" -eq 3 ]; then
    printf "::error::Couldn't push %s: %s\n" "$reference" "$detail" >&2
    exit 1
  fi
  printf "::warning::Couldn't push %s: %s. Retrying in %s seconds.\n" "$reference" "$detail" "$delay" >&2
  sleep "$delay"
  attempt=$((attempt + 1))
  delay=30
done
