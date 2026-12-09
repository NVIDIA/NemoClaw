<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Managing Tenant Deployments on One Kubernetes Gateway

Deploy one Hermes assistant per team from a shared template. Each team's committed deployment UID determines its OpenShell workspace name. In managed workspace mode, OpenShell gives each workspace its own Kubernetes namespace and storage. Each team changes its assistant's instructions through a file it owns, and the pipeline applies that change to that team only.

## Prerequisites

- An [external OpenShell gateway on Kubernetes](../../../../docs/build-deploy/kubernetes.md#what-the-gateway-operator-provides) with [managed workspaces](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/docs/kubernetes/workspaces.mdx#configure-managed-workspaces). Use the OpenShell version pinned by your NemoClaw bundle.
- A Platform Admin token and a `deployer` OpenShell profile for the operator. Configure `team-a` and `team-b` profiles with distinct OIDC subjects and the gateway user role. Refer to [Configuring CLI profiles](../../../../docs/agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways).
- A [Hermes image digest and matching metadata](../../../../docs/build-deploy/kubernetes.md#preparing-agent-images), an NVIDIA Endpoints API key, Bash, Git, Mike Farah's `yq` v4, `jq`, and `uuidgen`. Both agents use the same inference key. Chats can incur charges.

## Preparing the Inventory

From the NemoClaw checkout root, start a dedicated Bash session and load the [example functions](tenants.bash). Set `config_repo` to the absolute path of your operator Git repository. Each function checks every step and returns nonzero at the first failure, so the session does not need `set -e`.

```bash
umask 077
example_dir="$PWD/examples/platforms/kubernetes/multi-tenancy"
source "$example_dir/tenants.bash"
config_repo="$HOME/nemoclaw-tenant-config"
```

For a new installation, copy the inputs, one team file per team, and create a private working directory for state. For an existing deployment, change into its original working directory and go straight to [planning](#planning-and-applying-the-inventory). Keep this directory across GitOps runs.

```bash
mkdir "$config_repo"
git -C "$config_repo" init
cp "$example_dir/tenants.yaml.example" "$config_repo/tenants.yaml"
cp "$example_dir/deployment.yaml" "$config_repo/deployment.yaml"
mkdir "$config_repo/teams"
cp "$example_dir/team.yaml.example" "$config_repo/teams/team-a.yaml"
cp "$example_dir/team.yaml.example" "$config_repo/teams/team-b.yaml"
mkdir -p .local
mkdir .local/multi-tenancy
cd .local/multi-tenancy
```

Edit the files in the operator repository.

- In [tenants.yaml](tenants.yaml.example), give each new team a `uid` from a separate `uuidgen` call. Get its `subject` with `openshell --gateway team-a whoami --output json | jq -er .subject`, substituting the team's profile. Keep the team key and UID on every reapply.
- In [deployment.yaml](deployment.yaml), set `spec.gateway.endpoint` to the gateway URL and `spec.sandboxes.assistant.image.ref` to the Hermes image digest. Remove the gateway's `tls` block if it uses a publicly trusted certificate.
- In each [team file](team.yaml.example), `teams/<team>.yaml`, the team sets its assistant's `instructions`. The pipeline refuses any other field.

Commit the files after replacing the placeholders.

```bash
git -C "$config_repo" add -- tenants.yaml deployment.yaml teams
git -C "$config_repo" commit --only -m "Configure team deployments" -- tenants.yaml deployment.yaml teams
```

## Planning and Applying the Inventory

Export `GATEWAY_TOKEN` (Platform Admin token), `NVIDIA_INFERENCE_API_KEY`, and `NEMOCLAW_AGENT_IMAGE_METADATA` (absolute metadata path). If the template references `GATEWAY_CA`, export its absolute certificate path too.

Plan the committed inventory. The plan first renders every team's deployment from the commit and stops if a team file is missing or sets anything other than `instructions`. It then connects to the gateway without creating any tenant resources. For each team, it prints the predicted workspace from `.connection.workspace` and whether NemoClaw's plan is `complete`, followed by one indented line for each planned change, or `no changes`.

```bash
revision=$(git -C "$config_repo" rev-parse HEAD)
run_inventory plan "$revision"
```

Review each team's workspace name and changes, then apply the same commit. A plan that is `incomplete`, for example because a credential variable is missing, prints its deferred prerequisites and fails. When NemoClaw refuses a team's deployment, plan and apply print its error and stop. Apply prints each team's assigned workspace and the changes it made, and grants its OIDC subject the Workspace User role. It reuses a matching grant and stops on unexpected membership. Run one apply at a time against these state directories.

Plan and apply run NemoClaw for every team. NemoClaw leaves an unchanged deployment as it is, so a team whose rendered deployment did not change shows `no changes`. A change to one team's file therefore reaches only that team, and a change to `deployment.yaml` reaches every team.

```bash
run_inventory apply "$revision"
```

## Chatting With Each Agent

Send one prompt through each team's OpenShell profile. Both sandboxes are named `assistant`. Each command uses the workspace and runtime ID from that team's apply. It prints the reply if the reply contains the expected text, and fails otherwise.

```bash
chat team-a TEAM_A_READY
chat team-b TEAM_B_READY
```

## Checking Isolation and Storage (Optional)

Verify that neither profile can access the other team's sandbox.

```bash
expect_denied team-a team-b
expect_denied team-b team-a
```

To check persistence, set `KUBE_CONTEXT` to a context with read access to namespaces and persistent volume claims. Before reapplying or adding a team, write a marker once and save each team's workspace, namespace UID, bound claim, volume name, and marker content.

```bash
for team in team-a team-b; do
  tenant_exec "$team" sh -c 'echo "$1" > /sandbox/workspace/tenant.txt' sh "$team"
  snapshot "$team" > "$team/baseline.txt"
done
```

## Adding a Team

Repeating `run_inventory plan "$revision"` and `run_inventory apply "$revision"` for an applied commit shows `no changes` for every team. To add Team C, configure its `team-c` profile, append one row to `tenants.yaml` with its own UID and subject, and give Team C its own team file. Commit both files, then check that the plan shows Team C's workspace and the resources it creates, and `no changes` for Teams A and B.

```bash
cp "$example_dir/team.yaml.example" "$config_repo/teams/team-c.yaml"
git -C "$config_repo" add -- teams/team-c.yaml
git -C "$config_repo" commit --only -m "Add Team C" -- tenants.yaml teams/team-c.yaml
revision=$(git -C "$config_repo" rev-parse HEAD)
run_inventory plan "$revision"
```

```bash
run_inventory apply "$revision"
chat team-c TEAM_C_READY
```

If you saved storage snapshots, compare them after the apply. A successful comparison produces no output.

```bash
for team in team-a team-b; do
  snapshot "$team" > "$team/current.txt"
  diff -u "$team/baseline.txt" "$team/current.txt"
done
```

## Changing One Team's Assistant

Each team changes its own assistant through `teams/<team>.yaml`. In your Git host, make each team the owner of its file, for example with a `CODEOWNERS` entry, and keep `tenants.yaml`, `deployment.yaml`, and the pipeline with the platform team. The pipeline holds the Platform Admin token, so it accepts only `instructions` from a team file. A team that could set an endpoint or a credential reference could send that token elsewhere, and images and network rules stay the platform's choice.

For example, Team A gives its assistant a codeword. In practice, this commit is Team A's merge request, which the pipeline plans before the merge and applies after it.

```bash
cat > "$config_repo/teams/team-a.yaml" <<'EOF'
instructions:
  system:
    mode: replace
    content: |
      You are Team A's assistant. Answer briefly.
      When asked for the team codeword, reply with exactly LANTERN and nothing else.
EOF
git -C "$config_repo" commit --only -m "Give Team A's assistant a codeword" -- teams/team-a.yaml
revision=$(git -C "$config_repo" rev-parse HEAD)
run_inventory plan "$revision"
```

Check that the plan shows `no changes` for every other team, and that Team A's plan replaces its sandbox and agent with `delete,create` for `openshell_sandbox.assistant` and `fabric_agent.assistant`. Then apply the same commit, ask Team A's assistant for the codeword, and check that Team B's assistant still replies.

```bash
run_inventory apply "$revision"
chat team-a LANTERN "What is the team codeword?"
chat team-b TEAM_B_READY
```

Applying new instructions replaces Team A's sandbox and its workspace claim, which deletes the files in `/sandbox/workspace`, including the storage marker, unless they are on a [mounted volume](../../../../docs/build-deploy/state.md#keeping-agent-files-on-mounted-volumes). If you saved storage snapshots, check that Team B's has not changed.

```bash
snapshot team-b > team-b/current.txt
diff -u team-b/baseline.txt team-b/current.txt
```

## Removing a Team

Removing a team's row leaves its deployment running, and destroying a team that is still in `tenants.yaml` does not stop the pipeline from applying it again with empty storage. To decommission Team A, preserve any data you need, remove its row and team file in one commit, and preview the destroy against its state directory.

```bash
yq -i 'del(.tenants[] | select(.team == "team-a"))' "$config_repo/tenants.yaml"
git -C "$config_repo" rm -q -- teams/team-a.yaml
git -C "$config_repo" commit --only -m "Remove Team A" -- tenants.yaml teams/team-a.yaml
nemoclaw plan --destroy --state-dir team-a/state
```

After reviewing the plan, destroy Team A and verify that Team B can still reach its own assistant. Delete Team A's working directory only after the destroy succeeds, so that a team added later with the same key starts from new state.

```bash
nemoclaw destroy --state-dir team-a/state && rm -r team-a
tenant_exec team-b test -d /sandbox/workspace
```

To finish cleanup, remove each remaining team the same way. The operator owns the shared gateway. Refer to [Cleaning up retained volumes](../../../../docs/build-deploy/kubernetes.md#destroying-an-external-gateway-deployment).
