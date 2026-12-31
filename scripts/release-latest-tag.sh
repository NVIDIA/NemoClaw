#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

REMOTE_NAME="${REMOTE_NAME:-origin}"
RELEASE_TAG="${RELEASE_TAG:?RELEASE_TAG is required}"
EXPECTED_RELEASE_TAG_OBJECT="${EXPECTED_RELEASE_TAG_OBJECT:-}"
PUSH_LATEST="${PUSH_LATEST:-1}"
PUSH_REMOTE_URL="${PUSH_REMOTE_URL:-$REMOTE_NAME}"

fail() {
  echo "release-latest-tag: $*" >&2
  exit 1
}

if [[ ! "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  fail "Refusing to promote non-semver tag: $RELEASE_TAG"
fi
if [[ ! "$EXPECTED_RELEASE_TAG_OBJECT" =~ ^[0-9a-f]{40}$ ]]; then
  fail "EXPECTED_RELEASE_TAG_OBJECT must be the GitHub-verified tag object SHA"
fi

# Force-refresh remote v0 (the release branch since the v1 cutover) and tags so local stale tags cannot influence the
# release-order, reachability, or annotated-tag checks.
git fetch --force "$REMOTE_NAME" \
  "+refs/heads/v0:refs/remotes/${REMOTE_NAME}/v0" \
  "+refs/tags/*:refs/tags/*"

if [[ "$(git cat-file -t "refs/tags/$RELEASE_TAG" 2>/dev/null || true)" != "tag" ]]; then
  fail "Refusing to promote $RELEASE_TAG: release tags must be annotated"
fi

release_tag_object="$(git rev-parse "refs/tags/$RELEASE_TAG")"
if [[ "$release_tag_object" != "$EXPECTED_RELEASE_TAG_OBJECT" ]]; then
  fail "Refusing to promote $RELEASE_TAG: local tag object $release_tag_object does not match GitHub-verified object $EXPECTED_RELEASE_TAG_OBJECT"
fi

release_commit="$(git rev-parse "${RELEASE_TAG}^{commit}")"
main_ref="refs/remotes/${REMOTE_NAME}/v0"
main_commit="$(git rev-parse "$main_ref")"

if ! git merge-base --is-ancestor "$release_commit" "$main_commit"; then
  fail "Refusing to promote $RELEASE_TAG: $release_commit is not reachable from $main_ref ($main_commit)"
fi

if ! main_remote_semver_tags="$(
  git ls-remote --tags "$REMOTE_NAME" 'v*' \
    | node -e '
        const { execFileSync } = require("node:child_process");
        const mainCommits = new Set(execFileSync("git", ["rev-list", process.argv[1]], {
          encoding: "utf8",
        }).trim().split("\n"));
        let refs = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => { refs += chunk; });
        process.stdin.on("end", () => {
          const tags = new Set();
          for (const line of refs.trim().split("\n")) {
            const [commit, ref = ""] = line.trim().split(/\s+/);
            const match = /^refs\/tags\/(v[0-9]+\.[0-9]+\.[0-9]+)(\^\{\})?$/.exec(ref);
            if (match && mainCommits.has(commit)) tags.add(match[1]);
          }
          process.stdout.write([...tags].join("\n"));
        });
      ' "$main_commit" \
    | sort -Vr
)"; then
  fail "Could not read remote semver tags in v0 history"
fi
remote_main="$(git ls-remote --heads "$REMOTE_NAME" refs/heads/v0)" \
  || fail "Could not recheck remote v0"
[[ "$remote_main" == "$main_commit"$'\trefs/heads/v0' ]] \
  || fail "Remote v0 changed while reading release tags; retry with a fresh snapshot"
IFS= read -r latest_remote_semver <<<"$main_remote_semver_tags"

if [[ -z "$latest_remote_semver" ]]; then
  fail "No remote semver tags found"
fi

if [[ "$RELEASE_TAG" != "$latest_remote_semver" ]]; then
  fail "Refusing to promote $RELEASE_TAG: latest remote semver tag is $latest_remote_semver"
fi

latest_object="$(git rev-parse --verify --quiet "refs/tags/latest" || true)"
latest_commit="$(git rev-parse --verify --quiet "refs/tags/latest^{commit}" || true)"
if [[ -n "$latest_commit" ]] && ! git merge-base --is-ancestor "$latest_commit" "$release_commit"; then
  fail "Refusing to move latest backward: current latest $latest_commit is not an ancestor of $RELEASE_TAG ($release_commit)"
fi

previous_remote_semver="$(awk -v current="$RELEASE_TAG" '$0 != current { print; exit }' <<<"$main_remote_semver_tags")"
previous_semver_commit=""
if [[ -n "$previous_remote_semver" ]]; then
  previous_semver_commit="$(git rev-parse "${previous_remote_semver}^{commit}")"
  if ! git merge-base --is-ancestor "$previous_semver_commit" "$release_commit"; then
    fail "Refusing to move latest backward: previous release $previous_remote_semver ($previous_semver_commit) is not an ancestor of $RELEASE_TAG ($release_commit)"
  fi
fi

# Point latest at the already signed and GitHub-verified semver tag object.
# Do not mint a second unsigned annotated tag in CI.
git update-ref refs/tags/latest "$release_tag_object"

if [[ "$PUSH_LATEST" != "0" ]]; then
  git push \
    --force-with-lease="refs/tags/latest:${latest_object}" \
    "$PUSH_REMOTE_URL" \
    refs/tags/latest

  remote_latest_object="$(git ls-remote --tags "$REMOTE_NAME" refs/tags/latest | awk '{print $1}')"
  if [[ "$remote_latest_object" != "$release_tag_object" ]]; then
    fail "Remote latest object $remote_latest_object does not match release tag object $release_tag_object"
  fi
fi

{
  echo "## Release latest tag"
  echo
  echo "- Release tag: \`$RELEASE_TAG\`"
  echo "- Release tag object: \`$release_tag_object\`"
  echo "- Release commit: \`$release_commit\`"
  echo "- Remote v0: \`$main_commit\`"
  echo "- Latest remote semver: \`$latest_remote_semver\`"
  echo "- Previous latest object: \`${latest_object:-none}\`"
  echo "- Previous latest commit: \`${latest_commit:-none}\`"
  echo "- Previous semver tag: \`${previous_remote_semver:-none}\`"
  echo "- Previous semver commit: \`${previous_semver_commit:-none}\`"
  echo "- Updated: \`latest\`"
  echo "- Not touched: \`lkg\`"
} >>"${GITHUB_STEP_SUMMARY:-/dev/null}"

printf 'release-latest-tag: promoted latest to %s (%s)\n' "$RELEASE_TAG" "$release_commit"
