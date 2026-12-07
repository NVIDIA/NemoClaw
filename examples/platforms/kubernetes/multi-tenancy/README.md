<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Managing Tenant Deployments on One Kubernetes Gateway

Manage one Hermes assistant per team with a [tenant inventory](../../../../docs/build-deploy/multi-tenancy/tenants.yaml) and a [shared deployment template](../../../../docs/build-deploy/multi-tenancy/deployment.yaml). The inventory maps each team name to a permanent deployment UID and an OIDC subject. The walkthrough applies a separate NemoClaw deployment for each team. NemoClaw derives the workspace name from the UID. In managed workspace mode, OpenShell assigns each workspace its own Kubernetes namespace and storage.

## Prerequisites

- An external OpenShell Kubernetes gateway at the version pinned by your NemoClaw bundle. Follow the [external gateway prerequisites](../../../../docs/build-deploy/kubernetes.md#what-the-gateway-operator-provides), including Agent Sandbox, a StorageClass, and a CNI that enforces ingress and egress NetworkPolicy. Configure [managed workspace mode](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/docs/kubernetes/workspaces.mdx#configure-managed-workspaces) before creating the workspaces.
- A gateway operator's Platform Admin token for NemoClaw and a `deployer` OpenShell CLI profile with the same role. To verify access as each team, configure profiles named `team-a`, `team-b`, and, when you add it, `team-c`. Each tenant profile uses a distinct OIDC subject with the gateway's user role. [Configure the CLI profiles](../../../../docs/agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways).
- A [Hermes image digest and its matching metadata bundle](../../../../docs/build-deploy/kubernetes.md#preparing-agent-images), an NVIDIA Endpoints API key, Bash, Mike Farah's `yq` v4, `jq`, and `uuidgen`. Inference requests can incur charges.
- To verify namespace and volume continuity, a `kubectl` context that can read namespaces and persistent volume claims on the gateway cluster.

The operator runs NemoClaw plan, apply, and destroy. Each tenant uses their own OpenShell identity to access the assistant. This example uses one NVIDIA Endpoints key across the deployments.

## Preparing the Inventory

Start a dedicated Bash session in the repository root and run all steps in that session. Stop on errors and restrict access to any files it creates.

```bash
set -eo pipefail
umask 077
```

For a new installation, copy the inventory and shared template into a new private directory.

```bash
mkdir -p .local
mkdir .local/multi-tenancy
cp docs/build-deploy/multi-tenancy/{tenants,deployment}.yaml .local/multi-tenancy/
cd .local/multi-tenancy
```

For an existing installation, return to its working directory. If you used the earlier walkthrough, place the inventory and shared template alongside the existing `team-a` and `team-b` directories and reuse the original gateway and image settings.

- In `tenants.yaml`, give each team a permanent key and its OIDC subject. Get the subject with `openshell --gateway team-a whoami --output json | jq -er .subject`, substituting each team's profile. Generate a UID with `uuidgen` for each **new** deployment. For an existing deployment, use its original UID, team name, and state directory.
- In `deployment.yaml`, set `spec.gateway.endpoint` to the gateway address and `spec.sandboxes.assistant.image.ref` to the Hermes image digest. Remove the gateway's `tls` block if it uses a publicly trusted certificate. The inventory supplies `metadata.name` and `metadata.uid` for each deployment.
- Export `GATEWAY_TOKEN` with a current Platform Admin token, `GATEWAY_CA` with the absolute path to the CA file if referenced, `NEMOCLAW_AGENT_IMAGE_METADATA` with the absolute path to the image metadata, and `NVIDIA_INFERENCE_API_KEY` with your NVIDIA Endpoints key.

## Applying the Inventory

Run one inventory apply at a time. The function validates the inventory, applies each team with its own state directory, and checks its workspace membership. For an empty membership list it grants the subject the Workspace User role. A different existing membership stops the run so the operator can review it before granting access. Removing an inventory entry does not revoke access or destroy its deployment.

```bash
apply_inventory() (
  set -eo pipefail
  entries=$(yq -o=json '.' tenants.yaml | jq -ce '
    def distinct(f): map(f) | length == (unique | length);
    .tenants | if type == "array" and length > 0 and all(.[];
      (.team | type == "string" and test("^[a-z][a-z0-9-]{0,39}\\z")) and
      (.uid | type == "string" and test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\z"; "i")) and
      (.subject | type == "string" and test("\\S") and (test("[[:cntrl:]]|^REPLACE_WITH_") | not))) and
      distinct(.team) and distinct(.uid | ascii_downcase) and distinct(.subject)
    then .[] else error("each team needs a unique key, deployment UUID, and OIDC subject") end')
  template=$(yq -o=json '.' deployment.yaml)
  while IFS= read -r entry <&3; do
    team=$(jq -r .team <<< "$entry")
    subject=$(jq -r .subject <<< "$entry")
    mkdir -p "$team"
    jq --argjson entry "$entry" '.metadata = {name: $entry.team, uid: $entry.uid}' \
      <<< "$template" > "$team/deployment.yaml"
    nemoclaw plan --non-interactive --state-dir "$team/state" "$team/deployment.yaml"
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

apply_inventory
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
apply_inventory
check_original_teams
```

Append Team C once. Use its authenticated OIDC subject and a fresh deployment UID. Keep that entry for subsequent runs. Reapply the full inventory, run the same continuity check for Teams A and B, and chat with Team C.

```sh
TEAM_C_SUBJECT=$(openshell --gateway team-c whoami --output json | jq -er '.subject | strings | select(length > 0)')
TEAM_C_UID=$(uuidgen)
export TEAM_C_SUBJECT TEAM_C_UID
yq -i '.tenants += [{"team": "team-c", "uid": strenv(TEAM_C_UID), "subject": strenv(TEAM_C_SUBJECT)}]' tenants.yaml
apply_inventory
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

## Live Verification

On single-node K3s `v1.37.1+k3s1` with OpenShell `0.1.10`, Agent Sandbox `1.0.3`, Keycloak `26.7.0`, and `local-path` storage, all three Hermes agents returned their requested text through NVIDIA Endpoints. Teams A and B retained their original workspace IDs, namespace UIDs, bound claims, volumes, and marker contents after the unchanged reapply and after adding Team C. OpenShell denied cross-tenant sandbox access in all six directions.
