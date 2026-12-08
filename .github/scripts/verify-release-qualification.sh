#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Run under the trusted v1 controller during Release / Stage (assess) to verify
# that the final release's qualification is valid: either reused from a
# qualified release candidate matching the exact commit, build/test inputs,
# immutable image inventory, freshness window, and compatible controller diff
# (with fresh final-artifact verification in the final tag's CI / Bundle run),
# or freshly qualified in full at the final tag.
set -euo pipefail

tag=$TAG
candidate_commit=$CANDIDATE_REVISION
controller_revision=$CONTROLLER_REVISION
policy_sha256=${POLICY_SHA256:-}
inventory_sha256=$INVENTORY_SHA256
final_ci_run_id=$FINAL_CI_RUN
mode=$QUALIFICATION_MODE
evidence_file=${QUALIFICATION_EVIDENCE_FILE:-}
evaluated_at=${QUALIFICATION_EVALUATED_AT:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}
max_age_hours=${QUALIFICATION_MAX_AGE_HOURS:-168}

work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/qual-verify.XXXXXX")
trap 'rm -rf "$work"' EXIT

final_run=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$final_ci_run_id")
final_jobs=$(gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/actions/runs/$final_ci_run_id/jobs?per_page=100" \
  --jq '[.[].jobs[]? | {name, status, conclusion}]')

if [ "$mode" = "full" ]; then
  jq -n \
    --arg final_tag "$tag" \
    --arg candidate_commit "$candidate_commit" \
    --argjson final_ci_run "$final_run" \
    --argjson final_ci_jobs "$final_jobs" \
    '{
      final_tag: $final_tag,
      candidate_commit: $candidate_commit,
      final_ci_run: $final_ci_run,
      final_ci_jobs: $final_ci_jobs
    }' > "$work/verify-full-input.json"
  cargo run --locked -q -p nemoclaw-build --no-default-features -- \
    release-qualification verify-full --input "$work/verify-full-input.json" > "$work/verified.json"
  echo "Verified full final-tag qualification in CI run \`$final_ci_run_id\` at \`$candidate_commit\`." >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi

if [ "$mode" != "reused" ]; then
  echo "::error::Unknown qualification mode: $mode"
  exit 1
fi
if [ -z "$evidence_file" ] || [ ! -f "$evidence_file" ]; then
  echo "::error::Missing qualification-evidence.json for reused qualification mode."
  exit 1
fi

candidate_tag=$(jq -er '.candidate_tag' "$evidence_file")
candidate_ci_run_id=$(jq -er '.candidate_ci_run.id' "$evidence_file")
candidate_tag_commit=$(git rev-parse --verify "refs/tags/$candidate_tag^{commit}")

candidate_is_ancestor=false
controller_changed='[]'
if git merge-base --is-ancestor "$candidate_commit" HEAD >/dev/null 2>&1; then
  candidate_is_ancestor=true
  controller_changed=$(git diff --name-only "$candidate_commit..HEAD" | jq -Rsc 'split("\n") | map(select(length > 0))')
fi

final_inv="$work/final-inventory.json"
candidate_inv="$work/candidate-inventory.json"
gh release download "$tag" --repo "$GITHUB_REPOSITORY" --pattern inventory.json --output "$final_inv"
actual_inv_sha=$(sha256sum "$final_inv" | cut -d ' ' -f1)
if [ "$actual_inv_sha" != "$inventory_sha256" ]; then
  echo "::error::Staged final inventory.json digest mismatch: expected $inventory_sha256, got $actual_inv_sha."
  exit 1
fi
gh release download "$candidate_tag" --repo "$GITHUB_REPOSITORY" --pattern inventory.json --output "$candidate_inv"

candidate_run=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$candidate_ci_run_id")
candidate_jobs=$(gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/actions/runs/$candidate_ci_run_id/jobs?per_page=100" \
  --jq '[.[].jobs[]? | {name, status, conclusion}]')

jq -n \
  --arg evidence_path "$evidence_file" \
  --arg final_tag "$tag" \
  --arg candidate_commit "$candidate_commit" \
  --arg controller_revision "$controller_revision" \
  --arg controller_policy_sha256 "$policy_sha256" \
  --argjson candidate_is_ancestor "$candidate_is_ancestor" \
  --argjson controller_changed_paths "$controller_changed" \
  --arg candidate_tag_commit "$candidate_tag_commit" \
  --arg final_inventory_path "$final_inv" \
  --arg candidate_inventory_path "$candidate_inv" \
  --argjson candidate_ci_run "$candidate_run" \
  --argjson candidate_ci_jobs "$candidate_jobs" \
  --argjson final_ci_run "$final_run" \
  --argjson final_ci_jobs "$final_jobs" \
  --arg evaluated_at "$evaluated_at" \
  --argjson max_age_hours "$max_age_hours" \
  '{
    evidence_path: $evidence_path,
    final_tag: $final_tag,
    candidate_commit: $candidate_commit,
    controller_revision: $controller_revision,
    controller_policy_sha256: (if $controller_policy_sha256 == "" then null else $controller_policy_sha256 end),
    candidate_is_ancestor: $candidate_is_ancestor,
    controller_changed_paths: $controller_changed_paths,
    candidate_tag_commit: $candidate_tag_commit,
    final_inventory_path: $final_inventory_path,
    candidate_inventory_path: $candidate_inventory_path,
    candidate_ci_run: $candidate_ci_run,
    candidate_ci_jobs: $candidate_ci_jobs,
    final_ci_run: $final_ci_run,
    final_ci_jobs: $final_ci_jobs,
    evaluated_at: $evaluated_at,
    max_age_hours: $max_age_hours
  }' > "$work/verify-input.json"

cargo run --locked -q -p nemoclaw-build --no-default-features -- \
  release-qualification verify --input "$work/verify-input.json" > "$work/verified.json"

{
  echo "Verified reused qualification from \`$candidate_tag\` (CI run \`$candidate_ci_run_id\`) with fresh final-artifact verification in CI run \`$final_ci_run_id\`."
  echo "- Candidate commit: \`$candidate_commit\`"
  echo "- Controller revision: \`$controller_revision\` (policy \`$policy_sha256\`)"
  echo "- Canonical image inventory digest: \`$(jq -r '.image_inventory_sha256' "$work/verified.json")\`"
} >> "$GITHUB_STEP_SUMMARY"
