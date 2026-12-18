#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

test "$PLAN" = success
# The proposed planner can add coverage and the reviewed selection supplies its minimum.
TARGETS=$(jq -cne --argjson reviewed "$REVIEWED" --argjson proposed "$PROPOSED" '($reviewed | arrays) + ($proposed | arrays) | unique')
jq -ne --argjson targets "$TARGETS" '$targets | type == "array" and all(.[]; test("^[a-z0-9][a-z0-9-]*$"))' > /dev/null
agents='[]' runtimes='[]'
if [[ $TARGETS != '[]' ]]; then
  groups=()
  while IFS= read -r group; do groups+=("$group"); done < <(jq -r '.[]' <<< "$TARGETS")
  docker buildx bake --print "${groups[@]}" > "$RUNNER_TEMP/selected.json"
  # The CLI uses the separate native build matrix, not the agent build.
  runtime_names=$(docker buildx bake --print runtimes | jq -ce '.group.runtimes.targets + ["cli"]')
  names=$(jq -ce --argjson groups "$TARGETS" '
    . as $plan | [$groups[] as $g | ($plan.group[$g].targets // [$g])[]] | unique |
    select(length > 0 and all(.[]; . as $name | ($plan.target[$name].tags | length) > 0))
  ' "$RUNNER_TEMP/selected.json")
  agents=$(jq -c --argjson runtime "$runtime_names" '. - $runtime' <<< "$names")
  runtimes=$(jq -c --argjson agents "$agents" '. - $agents' <<< "$names")
fi
builds=$runtimes
if [[ $BUILD == true ]]; then builds=$(jq -c '. + ["llama-cpp"] | unique' <<< "$builds"); fi
printf 'agents=%s\nruntimes=%s\nruntime_builds=%s\n' "$agents" "$runtimes" "$builds" >> "$GITHUB_OUTPUT"
# The reviewed diff can include agent or proxy changes absent from the candidate diff.
if [[ $agents != '[]' ]]; then BUILD=true; fi
echo "build_agents=$BUILD" >> "$GITHUB_OUTPUT"
