# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Source in Bash. Run the example from the persistent directory containing the teams' state.
# config_repo is the absolute path of the Git repository containing the inventory, the template,
# and each team's teams/<team>.yaml. Each function checks every step and returns nonzero at the
# first failure, so it needs no errexit and stops even when called from a condition.

run_inventory() (
  set -o pipefail
  action=${1:?expected plan or apply}
  revision=${2:?expected a configuration commit}
  if [[ $action != plan && $action != apply ]]; then
    printf 'Expected plan or apply\n' >&2
    return 1
  fi
  if [[ -z ${config_repo-} ]]; then
    printf 'Set config_repo to the operator repository\n' >&2
    return 1
  fi
  entries=$(git -C "$config_repo" show "$revision:tenants.yaml" | yq -o=json '.' - | jq -ce '
    def distinct(f): map(f) | length == (unique | length);
    .tenants | if type == "array" and length > 0 and all(.[];
      (.team | type == "string" and test("^[a-z][a-z0-9-]{0,39}\\z")) and
      (.uid | type == "string" and test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\z"; "i")) and
      (.subject | type == "string" and test("\\S") and (test("[[:cntrl:]]|^<?REPLACE_WITH_") | not))) and
      distinct(.team) and distinct(.uid | ascii_downcase) and distinct(.subject)
    then .[] else error("each team needs a unique key, deployment UUID, and OIDC subject") end') ||
    return 1
  template=$(git -C "$config_repo" show "$revision:deployment.yaml" | yq -o=json '.' -) || return 1
  # Render every team before planning or applying any, so that an invalid team file stops the
  # run before NemoClaw runs. A team file sets only its assistant's instructions: one that could
  # set an endpoint or a credential reference could send the Platform Admin token elsewhere.
  while IFS= read -r entry <&3; do
    team=$(jq -r .team <<< "$entry")
    mkdir -p "$team" || return 1
    git -C "$config_repo" show "$revision:teams/$team.yaml" | yq -o=json '.' - |
      jq -e --argjson entry "$entry" --argjson template "$template" '
        if type == "object" and keys == ["instructions"] and (.instructions | type == "object")
        then .instructions as $instructions | $template | .metadata = {name: $entry.team, uid: $entry.uid}
          | .spec.sandboxes.assistant.agent.instructions = $instructions
        else error("teams/\($entry.team).yaml must set only instructions, as a mapping") end' \
      > "$team/deployment.yaml" || return 1
  done 3<<< "$entries"
  outcome=succeeded
  if [[ $action == plan ]]; then
    outcome=planned
  fi
  incomplete=0
  # Run NemoClaw for every team: it leaves an unchanged deployment as it is, and only apply reads
  # inference credentials, so a rotated key or a NemoClaw upgrade reaches every team.
  while IFS= read -r entry <&3; do
    team=$(jq -r .team <<< "$entry")
    subject=$(jq -r .subject <<< "$entry")
    # The team's workspace and, for a plan, whether it is complete. Then one line per change,
    # deferred prerequisite, and warning.
    if ! result=$(nemoclaw "$action" --non-interactive --state-dir "$team/state" --output json \
      --progress off "$team/deployment.yaml") ||
      ! summary=$(jq -er --arg team "$team" --arg outcome "$outcome" '
        select(.outcome == $outcome) | (.connection.workspace | strings | select(length > 0)) as $workspace
        | [$team, $workspace, (select($outcome == "planned")
            | if .complete == true then "complete" else "incomplete" end)],
          (.changes[]? | ["", (.actions | join(",")), .resource, (.reason // empty)]),
          (select((.changes // []) == []) | ["", "no changes"]),
          (.deferred[]? | ["", "deferred", .]), (.warnings[]? | ["", "warning", .])
        | @tsv' <<< "$result"); then
      report_failure "$team" "$result"
      return 1
    fi
    if [[ $action == plan ]]; then
      printf '%s\n' "$summary"
      jq -e '.complete == true' <<< "$result" > /dev/null || incomplete=1
      continue
    fi
    printf '%s\n' "$result" > "$team/apply.json" || return 1
    workspace=$(jq -r .connection.workspace <<< "$result")
    grant=$(openshell --gateway deployer workspace member list --workspace "$workspace" --output json |
      jq -er --arg subject "$subject" '
        if .next_page_token == "" and .members == [] then "add"
        elif .next_page_token == "" and [.members[] | {subject, role}] == [{subject: $subject, role: "user"}]
        then "present" else error("unexpected workspace membership") end') || return 1
    if [[ $grant == add ]]; then
      openshell --gateway deployer workspace member add --workspace "$workspace" --subject "$subject" \
        --role user || return 1
    fi
    printf '%s\n' "$summary"
  done 3<<< "$entries"
  if ((incomplete)); then
    printf 'A plan is incomplete. Resolve its deferred prerequisites and plan again.\n' >&2
    return 1
  fi
)

# Print why NemoClaw failed for a team, from the JSON result it wrote.
report_failure() {
  jq -er --arg team "$1" '.error.message as $message
    | "\($team): \(.operation // "NemoClaw") \(.outcome // "failed"): \($message // "no message")",
      (.error.diagnostics[]? | select(.path != null or .message != $message)
        | "  \(if .path then "\(.path): " else "" end)\(.message)"),
      ((.warnings[]?, .remainingState, .help) | strings | "  \(.)")' <<< "$2" >&2 2> /dev/null ||
    printf '%s: NemoClaw returned no result\n' "$1" >&2
}

workspace_for() {
  jq -er '.connection.workspace | strings | select(length > 0)' "$1/apply.json"
}

tenant_exec() {
  local team=$1 workspace
  shift
  workspace=$(workspace_for "$team") || return 1
  openshell --gateway "$team" --workspace "$workspace" sandbox exec \
    -n assistant --no-tty --no-login-shell -- "$@"
}

snapshot() {
  local team=$1 workspace namespace namespace_name claim marker
  workspace=$(workspace_for "$team") || return 1
  namespace=$(kubectl --context "$KUBE_CONTEXT" get namespaces \
    -l "openshell.ai/sandbox-workspace=$workspace" -o json |
    jq -ce '.items | select(length == 1) | .[0].metadata | {name, uid}') || return 1
  namespace_name=$(jq -er .name <<< "$namespace") || return 1
  claim=$(kubectl --context "$KUBE_CONTEXT" -n "$namespace_name" \
    get pvc workspace-assistant -o json |
    jq -er 'select(.status.phase == "Bound") | [.metadata.uid, .spec.volumeName] | @tsv') || return 1
  marker=$(tenant_exec "$team" cat /sandbox/workspace/tenant.txt) || return 1
  if [[ $marker != "$team" ]]; then
    printf '%s: the storage marker reads %s\n' "$team" "$marker" >&2
    return 1
  fi
  printf '%s\n' "$workspace" "$namespace" "$claim" "$marker"
}

chat() {
  local team=$1 expected=$2 prompt=${3:-"Reply with exactly $2."} runtime
  runtime=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' "$team/apply.json") ||
    return 1
  jq -nc --arg text "$prompt" '$text' |
    tenant_exec "$team" fabric-agent-ctl invoke --agent main --runtime-id "$runtime" --input - \
    > "$team/reply.json" || return 1
  jq -er --arg expected "$expected" 'select(.status == "succeeded" and .result.status == "succeeded")
    | .result.output.response | select(type == "string" and contains($expected))' "$team/reply.json" || {
    printf '%s did not reply %s: %s\n' "$team" "$expected" "$(jq -c . "$team/reply.json")" >&2
    return 1
  }
}

expect_denied() {
  local profile=$1 workspace output
  workspace=$(workspace_for "$2") || return 1
  if output=$(openshell --gateway "$profile" --workspace "$workspace" sandbox exec \
      -n assistant --no-tty --no-login-shell -- true 2>&1); then
    printf '%s unexpectedly accessed %s\n' "$profile" "$workspace" >&2
    return 1
  fi
  if [[ $output != *'message: "sandbox not found"'* ]]; then
    printf '%s\n' "$output" >&2
    return 1
  fi
  printf '%s was denied access to %s\n' "$profile" "$workspace"
}
