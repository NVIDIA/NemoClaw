#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Find the CLI bundles CI / Bundle built and checked at the tag, as it
# uploaded them. Only the attempts of CI / Bundle's run for the tag's push
# build bundles that report the tag's version; a manual run at the tag numbers
# its own. The tag's push starts that run alongside this workflow, which waits
# for it to finish.
#
# Writes to GITHUB_OUTPUT the run's ID (run) and URL (source), each platform's
# artifact ID (<platform>), all four IDs separated by commas (ids), and the
# qualification mode (qualification_mode: full or reused) with any non-expired
# qualification-evidence artifact ID (qualification_evidence).
set -euo pipefail

errors=$(mktemp)
trap 'rm -f "$errors"' EXIT

# Read WHAT from GitHub with `gh ARGUMENTS...`, leaving its output in $answer.
# GitHub can fail a request with a server error or a rate limit, or drop the
# connection, while CI runs normally, so those failures are retried for up to
# 15 minutes. A rate limit waits at least a minute, as GitHub asks. No failure
# to read from GitHub is reported as a CI failure.
read_github() {
  local what=$1 detail code kind now deadline='' delay=10
  shift
  until answer=$(gh "$@" 2> "$errors"); do
    detail=$(tr '\n' ' ' < "$errors" | cut -c 1-300 | sed 's/ *$//')
    code=$(printf '%s\n' "$detail" | sed -n 's/.*HTTP \([0-9][0-9][0-9]\).*/\1/p')
    case $code in
      5??) kind=temporary ;;
      429) kind=limited ;;
      403) if grep -qi 'rate limit' <<< "$detail"; then kind=limited; else kind=denied; fi ;;
      401 | 404) kind=denied ;;
      # Without an HTTP status, only a failed connection is temporary.
      '') if grep -Eq '[A-Z][a-z]+ "https?://|error connecting to' <<< "$detail"; then
            kind=temporary
          else
            kind=other
          fi ;;
      *) kind=other ;;
    esac
    case $kind in
      denied)
        echo "::error::GitHub denied reading $what, which doesn't mean CI failed: $detail. Check that this job's token can read Actions in $GITHUB_REPOSITORY, then rerun this workflow."
        exit 1 ;;
      other)
        echo "::error::Couldn't read $what from GitHub, which doesn't mean CI failed: $detail"
        exit 1 ;;
      limited) [ "$delay" -ge 60 ] || delay=60 ;;
    esac
    now=$(date +%s)
    deadline=${deadline:-$((now + 900))}
    if [ "$now" -ge "$deadline" ]; then
      echo "::error::Couldn't read $what from GitHub for 15 minutes, which doesn't mean CI failed. The last attempt failed with: $detail. Rerun this workflow once GitHub answers."
      exit 1
    fi
    [ "$delay" -le $((deadline - now)) ] || delay=$((deadline - now))
    echo "Couldn't read $what from GitHub: $detail. Retrying in $delay seconds."
    sleep "$delay"
    delay=$((delay * 2 > 120 ? 120 : delay * 2))
  done
}

read_github "the CI / Bundle runs for $GITHUB_REF_NAME" run list --repo "$GITHUB_REPOSITORY" \
  --workflow rust.yml --commit "$GITHUB_SHA" --branch "$GITHUB_REF_NAME" --json databaseId,event,url \
  --jq '[.[] | select(.event == "push")][0] // empty | "\(.databaseId) \(.url)"'
found=$answer
if [ -z "$found" ]; then
  echo "::error::CI / Bundle hasn't run for the push of $GITHUB_REF_NAME, so no checked bundles that report the tag exist to stage."
  exit 1
fi
read -r run source <<< "$found"
retry="Rerun all of its jobs with 'gh run rerun $run --repo $GITHUB_REPOSITORY', whose new attempt's bundles also report the tag, and rerun this workflow once it passes."
# The job's timeout bounds how long this waits for CI to finish.
while :; do
  read_github "the status of $source" api "repos/$GITHUB_REPOSITORY/actions/runs/$run" \
    --jq '"\(.status) \(.conclusion)"'
  read -r status conclusion <<< "$answer"
  if [ "$status" = completed ]; then
    break
  fi
  sleep 60
done
if [ "$conclusion" != success ]; then
  echo "::error::$source failed with conclusion $conclusion, so no checked bundles exist to stage. Rerun its failed jobs, and rerun this workflow once it passes."
  exit 1
fi
read_github "the artifacts of $source" api --paginate \
  "repos/$GITHUB_REPOSITORY/actions/runs/$run/artifacts?per_page=100" \
  --jq '.artifacts[] | "\(.name) \(.id) \(.expired)"'
artifacts=$answer
ids=
missing=
for platform in linux_arm64 linux_amd64 darwin_arm64 windows_amd64; do
  # A rerun bundle job uploads its own attempt's bundle, named after the
  # attempt; take the latest non-expired one.
  prefix="bundle-$platform-$GITHUB_SHA-"
  id=$(printf '%s\n' "$artifacts" | awk -v prefix="$prefix" '
    $3 == "false" && index($1, prefix) == 1 && substr($1, length(prefix) + 1) ~ /^[0-9]+$/ {
      print substr($1, length(prefix) + 1), $2
    }' | sort -n | tail -n 1 | cut -d ' ' -f 2)
  if [ -z "$id" ]; then
    missing="$missing $platform"
    continue
  fi
  echo "$platform=$id" >> "$GITHUB_OUTPUT"
  ids="$ids${ids:+,}$id"
done
if [ -n "$missing" ]; then
  echo "::error::$source no longer has the bundle for:$missing. CI keeps a run's bundles for 7 days. $retry"
  exit 1
fi
qual_prefix="qualification-evidence-$GITHUB_SHA-"
qual_id=$(printf '%s\n' "$artifacts" | awk -v prefix="$qual_prefix" '
  $3 == "false" && index($1, prefix) == 1 && substr($1, length(prefix) + 1) ~ /^[0-9]+$/ {
    print substr($1, length(prefix) + 1), $2
  }' | sort -n | tail -n 1 | cut -d ' ' -f 2)
if [ -n "$qual_id" ]; then
  qual_mode=reused
else
  qual_expired=$(printf '%s\n' "$artifacts" | awk -v prefix="$qual_prefix" '
    $3 == "true" && index($1, prefix) == 1 && substr($1, length(prefix) + 1) ~ /^[0-9]+$/ {
      print $2
    }')
  if [ -n "$qual_expired" ]; then
    echo "::error::$source has only expired qualification-evidence artifacts. CI keeps a run's artifacts for 7 days. $retry"
    exit 1
  fi
  qual_mode=full
fi
{
  echo "run=$run"
  echo "source=$source"
  echo "ids=$ids"
  echo "qualification_mode=$qual_mode"
  echo "qualification_evidence=$qual_id"
} >> "$GITHUB_OUTPUT"
