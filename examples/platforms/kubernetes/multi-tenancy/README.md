<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Managing Tenant Deployments on One Kubernetes Gateway

Manage one Hermes assistant per team with a [tenant inventory](../../../../docs/build-deploy/multi-tenancy/tenants.yaml) and a [shared deployment template](../../../../docs/build-deploy/multi-tenancy/deployment.yaml). The inventory maps each team name to a permanent deployment UID and an OIDC subject. The walkthrough applies a separate NemoClaw deployment for each team. NemoClaw derives the workspace name from the UID. In managed workspace mode, OpenShell assigns each workspace its own Kubernetes namespace and storage.

## Prerequisites

- An external OpenShell Kubernetes gateway at the version pinned by your NemoClaw bundle. Follow the [external gateway prerequisites](../../../../docs/build-deploy/kubernetes.md#what-the-gateway-operator-provides), including Agent Sandbox, a StorageClass, and a CNI that enforces ingress and egress NetworkPolicy. Configure [managed workspace mode](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/docs/kubernetes/workspaces.mdx#configure-managed-workspaces) before creating the workspaces.
- A gateway operator's Platform Admin token for NemoClaw and a `deployer` OpenShell CLI profile with the same role. To verify access as each team, configure profiles named `team-a`, `team-b`, and, when you add it, `team-c`. Each tenant profile uses a distinct OIDC subject with the gateway's user role. [Configure the CLI profiles](../../../../docs/agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways).
- A [Hermes image digest and its matching metadata bundle](../../../../docs/build-deploy/kubernetes.md#preparing-agent-images), an NVIDIA Endpoints API key, Git, Bash, Mike Farah's `yq` v4, `jq`, and `uuidgen`. Inference requests can incur charges.
- To verify namespace and volume continuity, a `kubectl` context that can read namespaces and persistent volume claims on the gateway cluster.

The operator runs NemoClaw plan, apply, and destroy. Each tenant uses their own OpenShell identity to access the assistant. This example uses one NVIDIA Endpoints key across the deployments.

## Preparing the Inventory

Start a dedicated Bash session in the repository root and run all steps in that session. Stop on errors and restrict access to any files it creates.

```bash
set -eo pipefail
umask 077
```

For a new installation, create an operator Git repository for the two inputs and a separate private working directory for generated files and deployment state.

```bash
config_repo="$HOME/nemoclaw-tenant-config"
mkdir "$config_repo"
git -C "$config_repo" init
cp docs/build-deploy/multi-tenancy/{tenants,deployment}.yaml "$config_repo/"
mkdir -p .local
mkdir .local/multi-tenancy
cd .local/multi-tenancy
```

For an existing installation, set `config_repo` to the absolute path of your operator repository. Place the inventory and template at its root, using the original team names, deployment UIDs, subjects, gateway, and image settings. Run the walkthrough from the working directory containing the teams' existing state. A GitOps runner needs that persistent working directory across runs.

- In the operator repository's `tenants.yaml`, give each team a permanent key and its OIDC subject. Get the subject with `openshell --gateway team-a whoami --output json | jq -er .subject`, substituting each team's profile.
- In `deployment.yaml`, set `spec.gateway.endpoint` to the gateway address and `spec.sandboxes.assistant.image.ref` to the Hermes image digest. Remove the gateway's `tls` block if it uses a publicly trusted certificate. The inventory supplies `metadata.name` and `metadata.uid` for each deployment.
- Export `GATEWAY_TOKEN` with a current Platform Admin token, `GATEWAY_CA` with the absolute path to the CA file if referenced, `NEMOCLAW_AGENT_IMAGE_METADATA` with the absolute path to the image metadata, and `NVIDIA_INFERENCE_API_KEY` with your NVIDIA Endpoints key.

For the initial inventory, replace each new team's UID placeholder once and commit both inputs. An existing UID stays in the file. On later reconciliations, start with [Planning and Applying the Inventory](#planning-and-applying-the-inventory).

```bash
for team in team-a team-b; do
  uid=$(TEAM="$team" yq -er '.tenants[] | select(.team == strenv(TEAM)) | .uid' "$config_repo/tenants.yaml")
  if [[ $uid == '<REPLACE_WITH_'*'>' || $uid == REPLACE_WITH_* ]]; then
    uid=$(uuidgen)
    TEAM="$team" DEPLOYMENT_UID="$uid" yq -i \
      '(.tenants[] | select(.team == strenv(TEAM)) | .uid) = strenv(DEPLOYMENT_UID)' "$config_repo/tenants.yaml"
  fi
done
git -C "$config_repo" add -- tenants.yaml deployment.yaml
git -C "$config_repo" commit --only -m "Configure Team A and Team B deployments" -- tenants.yaml deployment.yaml
```

## Planning and Applying the Inventory

Plan all teams at the Git revision you intend to deploy. The function reads both inputs from that commit and renders one deployment per team. The plan connects to the external gateway and prints each team and its workspace name from the JSON field `.connection.workspace`. You can read these names before creating any workspaces.

```bash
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

revision=$(git -C "$config_repo" rev-parse HEAD)
run_inventory plan "$revision"
```

Review the team-to-workspace mapping. When you are ready, apply the same commit. Run one apply at a time against the same state directories. If a workspace has no members, the apply grants the inventory subject the Workspace User role. It reuses a matching grant and stops if existing membership differs.

```bash
run_inventory apply "$revision"
workspace_a=$(jq -er .connection.workspace team-a/apply.json)
workspace_b=$(jq -er .connection.workspace team-b/apply.json)
test "$workspace_a" != "$workspace_b"
```

## Checking Tenant Access and Storage

Continue in the same Bash session. Set `KUBE_CONTEXT` to the context for the gateway cluster. Use each team's OpenShell profile to run commands inside its own `assistant` sandbox.

```sh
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

for team in team-a team-b; do
  tenant_exec "$team" sh -c 'echo "$1" > /sandbox/workspace/tenant.txt' sh "$team"
done
```

Record each workspace, namespace name and UID, bound claim UID and volume name, and marker content. A namespace or claim recreated under the same name has a different UID. Write the markers only once so later reads test persistence.

```sh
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

for team in team-a team-b; do
  snapshot "$team" > "$team/baseline.txt"
done
```

Send a prompt to each agent through its own tenant profile. Check both Fabric status fields and the returned text.

```sh
chat() {
  local team=$1 expected=$2 runtime
  runtime=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' "$team/apply.json")
  jq -nc --arg text "Reply with exactly $expected." '$text' |
    tenant_exec "$team" fabric-agent-ctl invoke --agent main --runtime-id "$runtime" --input - \
    > "$team/reply.json"
  jq -er --arg expected "$expected" 'select(.status == "succeeded" and .result.status == "succeeded")
    | .result.output.response | select(. == $expected)' "$team/reply.json"
}
chat team-a TEAM_A_READY
chat team-b TEAM_B_READY
```

Keep each tenant's profile fixed and request the other team's same-named sandbox. Require the expected OpenShell denial in each direction.

```sh
expect_denied() {
  local profile=$1 workspace=$2 output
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
expect_denied team-a "$workspace_b"
expect_denied team-b "$workspace_a"
```

## Reapplying and Adding a Team

Reapply the unchanged inventory. Compare both deployments with their original snapshots.

```sh
check_original_teams() {
  local team
  for team in team-a team-b; do
    snapshot "$team" > "$team/current.txt"
    diff -u "$team/baseline.txt" "$team/current.txt"
  done
}
run_inventory plan "$revision"
run_inventory apply "$revision"
check_original_teams
```

Append Team C once and commit its UID and subject. Plan the new revision to see Team C's workspace name alongside the original two.

```sh
yq -e '[.tenants[] | select(.team == "team-c")] | length == 0' "$config_repo/tenants.yaml" > /dev/null
TEAM_C_SUBJECT=$(openshell --gateway team-c whoami --output json | jq -er '.subject | strings | select(length > 0)')
TEAM_C_UID=$(uuidgen)
export TEAM_C_SUBJECT TEAM_C_UID
yq -i '.tenants += [{"team": "team-c", "uid": strenv(TEAM_C_UID), "subject": strenv(TEAM_C_SUBJECT)}]' "$config_repo/tenants.yaml"
git -C "$config_repo" commit --only -m "Add Team C deployment" -- tenants.yaml
revision=$(git -C "$config_repo" rev-parse HEAD)
run_inventory plan "$revision"
```

Apply that revision, check the original teams' storage, and chat with Team C.

```sh
run_inventory apply "$revision"
check_original_teams
workspace_c=$(workspace_for team-c)
test "$workspace_c" != "$workspace_a"
test "$workspace_c" != "$workspace_b"
chat team-c TEAM_C_READY
```

## Removing the Deployments

Removing an entry from the inventory leaves its deployment running. To decommission a team, preserve any files you need, preview the destroy plan for that team's state directory, then run destroy. Refresh the operator's `GATEWAY_TOKEN` if necessary. To clean up the walkthrough, review the three plans, remove Team A, and verify Team B's marker before removing the remaining deployments.

```sh
for team in team-a team-b team-c; do
  nemoclaw plan --destroy --state-dir "$team/state"
done
```

```sh
set -e
nemoclaw destroy --state-dir team-a/state
snapshot team-b > team-b/after-removal.txt
diff -u team-b/baseline.txt team-b/after-removal.txt
nemoclaw destroy --state-dir team-b/state
nemoclaw destroy --state-dir team-c/state
```

The operator owns the external gateway's lifecycle. For retained volumes, follow the [storage cleanup guidance](../../../../docs/build-deploy/kubernetes.md#destroying-an-external-gateway-deployment).
