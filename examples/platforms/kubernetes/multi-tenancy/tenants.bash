# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Source in Bash. Run the example from the persistent directory containing the teams' state.
# config_repo is the absolute path of the Git repository containing the inventory and template.

run_inventory() (
  set -eo pipefail
  action=${1:?expected plan or apply}
  revision=${2:?expected a configuration commit}
  if [[ $action != plan && $action != apply ]]; then
    printf 'Expected plan or apply\n' >&2
    return 1
  fi
  entries=$(git -C "$config_repo" show "$revision:tenants.yaml" | yq -o=json '.' - | jq -ce '
    def distinct(f): map(f) | length == (unique | length);
    .tenants | if type == "array" and length > 0 and all(.[];
      (.team | type == "string" and test("^[a-z][a-z0-9-]{0,39}\\z")) and
      (.uid | type == "string" and test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\z"; "i")) and
      (.subject | type == "string" and test("\\S") and (test("[[:cntrl:]]|^<?REPLACE_WITH_") | not))) and
      distinct(.team) and distinct(.uid | ascii_downcase) and distinct(.subject)
    then .[] else error("each team needs a unique key, deployment UUID, and OIDC subject") end')
  template=$(git -C "$config_repo" show "$revision:deployment.yaml" | yq -o=json '.' -)
  while IFS= read -r entry <&3; do
    team=$(jq -r .team <<< "$entry")
    subject=$(jq -r .subject <<< "$entry")
    mkdir -p "$team"
    jq --argjson entry "$entry" '.metadata = {name: $entry.team, uid: $entry.uid}' \
      <<< "$template" > "$team/deployment.yaml"
    if [[ $action == plan ]]; then
      workspace=$(nemoclaw plan --non-interactive --state-dir "$team/state" --output json --progress off \
        "$team/deployment.yaml" | jq -er 'select(.outcome == "planned") | .connection.workspace |
          strings | select(length > 0)')
      printf '%s\t%s\n' "$team" "$workspace"
      continue
    fi
    nemoclaw apply --non-interactive --state-dir "$team/state" --output json --progress off \
      "$team/deployment.yaml" > "$team/apply.next.json"
    workspace=$(jq -er 'select(.outcome == "succeeded") | .connection.workspace |
      strings | select(length > 0)' "$team/apply.next.json")
    mv "$team/apply.next.json" "$team/apply.json"
    grant=$(openshell --gateway deployer workspace member list --workspace "$workspace" --output json |
      jq -er --arg subject "$subject" '
        if .next_page_token == "" and .members == [] then "add"
        elif .next_page_token == "" and [.members[] | {subject, role}] == [{subject: $subject, role: "user"}]
        then "present" else error("unexpected workspace membership") end')
    if [[ $grant == add ]]; then
      openshell --gateway deployer workspace member add --workspace "$workspace" --subject "$subject" --role user
    fi
    printf '%s %s\n' "$team" "$workspace"
  done 3<<< "$entries"
)

workspace_for() {
  jq -er '.connection.workspace | strings | select(length > 0)' "$1/apply.json"
}

tenant_exec() {
  local team=$1 workspace
  shift
  workspace=$(workspace_for "$team")
  openshell --gateway "$team" --workspace "$workspace" sandbox exec \
    -n assistant --no-tty --no-login-shell -- "$@"
}

snapshot() {
  local team=$1 workspace namespace namespace_name claim marker
  workspace=$(workspace_for "$team")
  namespace=$(kubectl --context "$KUBE_CONTEXT" get namespaces \
    -l "openshell.ai/sandbox-workspace=$workspace" -o json |
    jq -ce '.items | select(length == 1) | .[0].metadata | {name, uid}')
  namespace_name=$(jq -er .name <<< "$namespace")
  claim=$(kubectl --context "$KUBE_CONTEXT" -n "$namespace_name" \
    get pvc workspace-assistant -o json |
    jq -er 'select(.status.phase == "Bound") | [.metadata.uid, .spec.volumeName] | @tsv')
  marker=$(tenant_exec "$team" cat /sandbox/workspace/tenant.txt)
  test "$marker" = "$team"
  printf '%s\n' "$workspace" "$namespace" "$claim" "$marker"
}

chat() {
  local team=$1 expected=$2 runtime
  runtime=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' "$team/apply.json")
  jq -nc --arg text "Reply with exactly $expected." '$text' |
    tenant_exec "$team" fabric-agent-ctl invoke --agent main --runtime-id "$runtime" --input - \
    > "$team/reply.json"
  jq -er --arg expected "$expected" 'select(.status == "succeeded" and .result.status == "succeeded")
    | .result.output.response | select(. == $expected)' "$team/reply.json"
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
