#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Evaluate whether a final release tag push (v0.1.<patch>) can reuse
# release-candidate qualification evidence at the exact candidate commit and
# immutable image inventory, while still building and freshly verifying
# final-version bundles and installers.
#
# Writes validation-plan step outputs to GITHUB_OUTPUT and, when reuse is
# selected, writes the canonical qualification evidence JSON to
# QUALIFICATION_EVIDENCE_OUT.
set -euo pipefail

tag=$GITHUB_REF_NAME
commit=$GITHUB_SHA
ci_package=${CI_PACKAGE:-ghcr.io/nvidia/nemoclaw/v1-ci}
evidence_out=${QUALIFICATION_EVIDENCE_OUT:-$RUNNER_TEMP/qualification-evidence.json}
evaluated_at=${QUALIFICATION_EVALUATED_AT:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}
max_age_hours=${QUALIFICATION_MAX_AGE_HOURS:-168}
work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/qual-plan.XXXXXX")
trap 'rm -rf "$work"' EXIT

emit_full() {
  local reason=$1
  {
    echo "unit=true"
    echo "bundle=true"
    echo "lifecycle=true"
    echo "images=true"
    echo "live=true"
    echo "installer=true"
    echo "verify_bundle=true"
    echo "qualification_reuse=false"
  } >> "$GITHUB_OUTPUT"
  echo "- qualification reuse: skipped — $reason" >> "$GITHUB_STEP_SUMMARY"
  exit 0
}

# Only final v0.1.<patch> tags may reuse RC qualification.
if ! [[ $tag =~ ^v0\.1\.(0|[1-9][0-9]*)$ ]]; then
  emit_full "$tag is not a final v0.1 release tag"
fi

# Resolve controller revision (origin/v1) and evaluate ancestry/diff.
controller_revision=
candidate_is_ancestor=false
controller_changed='[]'
if git fetch --no-tags --quiet origin v1 >/dev/null 2>&1 || git rev-parse --verify origin/v1 >/dev/null 2>&1; then
  controller_revision=$(git rev-parse origin/v1 2>/dev/null || true)
fi
if [ -z "$controller_revision" ]; then
  emit_full "origin/v1 controller revision is unavailable; falling back to full qualification"
fi
if git merge-base --is-ancestor "$commit" "$controller_revision" >/dev/null 2>&1; then
  candidate_is_ancestor=true
  controller_changed=$(git diff --name-only "$commit..$controller_revision" | jq -Rsc 'split("\n") | map(select(length > 0))')
fi

# Determine current v1-ci agent+proxy image selection and digests.
printf '%s\n' "$GH_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin >/dev/null 2>&1 || true
image_source=
for rev in $(git rev-list --first-parent --max-count=200 "$commit"); do
  if docker buildx imagetools inspect "$ci_package:ollama-proxy-$rev-arm64" >/dev/null 2>&1 &&
     docker buildx imagetools inspect "$ci_package:ollama-proxy-$rev-amd64" >/dev/null 2>&1; then
    image_source=$rev
    break
  fi
done

images_rebuild_required=true
observed_ci_digests='{}'
if [ -n "$image_source" ]; then
  decision=$(cargo run --locked --quiet -p nemoclaw-build --no-default-features --target-dir target/ci-runner -- \
    changes images --base "$image_source" 2>/dev/null || echo "images=true")
  if [ "$decision" = "images=false" ]; then
    images_rebuild_required=false
    agents=$(docker buildx bake --print release-agents | jq -r '.target | keys[]')
    digests_file="$work/observed-ci-digests.json"
    echo '{}' > "$digests_file"
    missing_digest=false
    for name in $agents ollama-proxy; do
      amd64=$(docker buildx imagetools inspect "$ci_package:$name-$image_source-amd64" --format '{{.Manifest.Digest}}' 2>/dev/null || true)
      arm64=$(docker buildx imagetools inspect "$ci_package:$name-$image_source-arm64" --format '{{.Manifest.Digest}}' 2>/dev/null || true)
      if [ -z "$amd64" ] || [ -z "$arm64" ]; then
        missing_digest=true
        break
      fi
      jq --arg name "$name" --arg amd64 "$amd64" --arg arm64 "$arm64" \
        '. + {($name): {amd64: $amd64, arm64: $arm64}}' "$digests_file" > "$digests_file.next"
      mv "$digests_file.next" "$digests_file"
    done
    if [ "$missing_digest" = true ]; then
      images_rebuild_required=true
    else
      observed_ci_digests=$(cat "$digests_file")
    fi
  fi
fi
docker logout ghcr.io >/dev/null 2>&1 || true

# Gather release candidates pointing at this exact commit.
candidates_file="$work/candidates.json"
echo '[]' > "$candidates_file"
while IFS= read -r rc_tag; do
  [ -n "$rc_tag" ] || continue
  rc_commit=$(git rev-parse --verify "refs/tags/$rc_tag^{commit}" 2>/dev/null || true)
  [ -n "$rc_commit" ] || continue
  is_prerelease=$(gh release view "$rc_tag" --repo "$GITHUB_REPOSITORY" --json isPrerelease --jq '.isPrerelease' 2>/dev/null || echo "false")
  [ "$is_prerelease" = "true" ] || is_prerelease=false
  inv_path="$work/$rc_tag.inventory.json"
  gh release download "$rc_tag" --repo "$GITHUB_REPOSITORY" --pattern inventory.json --output "$inv_path" >/dev/null 2>&1 || true

  # Find newest push CI / Bundle run for this RC tag and commit.
  runs_json=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/rust.yml/runs?event=push&head_sha=$commit&branch=$rc_tag&per_page=20" 2>/dev/null || echo '{"workflow_runs":[]}')
  ci_run=$(jq -c --arg tag "$rc_tag" --arg sha "$commit" \
    '[.workflow_runs[]? | select(.event == "push" and .head_branch == $tag and .head_sha == $sha)][0] // null' <<< "$runs_json")
  ci_jobs='[]'
  run_id=$(jq -r 'if . == null then "" else (.id | tostring) end' <<< "$ci_run")
  if [ -n "$run_id" ]; then
    ci_jobs=$(gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/actions/runs/$run_id/jobs?per_page=100" \
      --jq '[.[].jobs[]? | {name, status, conclusion}]' 2>/dev/null || echo '[]')
  fi
  jq --arg tag "$rc_tag" --arg rc_commit "$rc_commit" --argjson pre "$is_prerelease" \
    --arg inv "$inv_path" --argjson run "$ci_run" --argjson jobs "$ci_jobs" \
    '. + [{tag: $tag, commit: $rc_commit, is_prerelease: $pre, inventory_path: $inv, ci_run: $run, ci_jobs: $jobs}]' \
    "$candidates_file" > "$candidates_file.next"
  mv "$candidates_file.next" "$candidates_file"
done < <(git tag --points-at "$commit" --list "$tag-rc.*")

input_file="$work/plan-input.json"
jq -n \
  --arg final_tag "$tag" \
  --arg candidate_commit "$commit" \
  --arg controller_revision "$controller_revision" \
  --argjson candidate_is_ancestor "$candidate_is_ancestor" \
  --argjson controller_changed_paths "$controller_changed" \
  --arg image_source_commit "${image_source:-}" \
  --argjson images_rebuild_required "$images_rebuild_required" \
  --argjson observed_ci_digests "$observed_ci_digests" \
  --arg evaluated_at "$evaluated_at" \
  --argjson max_age_hours "$max_age_hours" \
  --slurpfile candidates "$candidates_file" \
  '{
    final_tag: $final_tag,
    candidate_commit: $candidate_commit,
    controller_revision: $controller_revision,
    candidate_is_ancestor: $candidate_is_ancestor,
    controller_changed_paths: $controller_changed_paths,
    image_source_commit: $image_source_commit,
    images_rebuild_required: $images_rebuild_required,
    observed_ci_digests: $observed_ci_digests,
    evaluated_at: $evaluated_at,
    max_age_hours: $max_age_hours,
    candidates: $candidates[0]
  }' > "$input_file"

plan_file="$work/plan-output.json"
cargo run --locked --quiet -p nemoclaw-build --no-default-features --target-dir target/ci-runner -- \
  release-qualification plan --input "$input_file" --evidence-output "$evidence_out" > "$plan_file"

reuse=$(jq -r '.reuse' "$plan_file")
reason=$(jq -r '.reason' "$plan_file")
if [ "$reuse" = "true" ]; then
  {
    echo "unit=false"
    echo "bundle=true"
    echo "lifecycle=false"
    echo "images=false"
    echo "live=false"
    echo "installer=true"
    echo "verify_bundle=true"
    echo "qualification_reuse=true"
  } >> "$GITHUB_OUTPUT"
  candidate_tag=$(jq -r '.evidence.candidate_tag' "$plan_file")
  candidate_run_url=$(jq -r '.evidence.candidate_ci_run.url' "$plan_file")
  inv_sha=$(jq -r '.evidence.image_inventory_sha256' "$plan_file")
  {
    echo "- qualification reuse: enabled — $reason"
    echo "  - candidate tag: \`$candidate_tag\`"
    echo "  - candidate CI run: $candidate_run_url"
    echo "  - controller revision: \`$controller_revision\`"
    echo "  - image inventory digest: \`$inv_sha\`"
    echo "  - fresh final checks: Build bundle (4 platforms), Verify final bundle (4 platforms), macOS Installer, Windows E2E installer"
  } >> "$GITHUB_STEP_SUMMARY"
else
  emit_full "$reason"
fi
