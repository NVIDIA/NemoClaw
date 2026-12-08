<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Managing Tenant Deployments on One Kubernetes Gateway

Deploy one Hermes assistant per team from a shared template. Each team's committed deployment UID determines its OpenShell workspace name. In managed workspace mode, OpenShell gives each workspace its own Kubernetes namespace and storage.

## Prerequisites

- An [external OpenShell gateway on Kubernetes](../../../../docs/build-deploy/kubernetes.md#what-the-gateway-operator-provides) with [managed workspaces](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/docs/kubernetes/workspaces.mdx#configure-managed-workspaces). Use the OpenShell version pinned by your NemoClaw bundle.
- A Platform Admin token and a `deployer` OpenShell profile for the operator. Configure `team-a` and `team-b` profiles with distinct OIDC subjects and the gateway user role. [Configuring CLI profiles](../../../../docs/agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways)
- A [Hermes image digest and matching metadata](../../../../docs/build-deploy/kubernetes.md#preparing-agent-images), an NVIDIA Endpoints API key, Bash, Git, Mike Farah's `yq` v4, `jq`, and `uuidgen`. Both agents use the same inference key. Chats can incur charges.

## Preparing the Inventory

From the NemoClaw checkout root, start a dedicated Bash session and load the [example functions](tenants.bash). Set `config_repo` to the absolute path of your operator Git repository.

```bash
set -eo pipefail
umask 077
example_dir="$PWD/examples/platforms/kubernetes/multi-tenancy"
source "$example_dir/tenants.bash"
config_repo="$HOME/nemoclaw-tenant-config"
```

For a new installation, copy the two inputs and create a private working directory for state. For an existing deployment, change into its original working directory and go straight to [planning](#planning-and-applying-the-inventory). Keep this directory across GitOps runs.

```bash
mkdir "$config_repo"
git -C "$config_repo" init
cp "$example_dir/tenants.yaml.example" "$config_repo/tenants.yaml"
cp "$example_dir/deployment.yaml.example" "$config_repo/deployment.yaml"
mkdir -p .local
mkdir .local/multi-tenancy
cd .local/multi-tenancy
```

Edit the two files in the operator repository.

- In [tenants.yaml](tenants.yaml.example), give each new team a `uid` from a separate `uuidgen` call. Get its `subject` with `openshell --gateway team-a whoami --output json | jq -er .subject`, substituting the team's profile. Keep the team key and UID on every reapply.
- In [deployment.yaml](deployment.yaml.example), set `spec.gateway.endpoint` to the gateway URL and `spec.sandboxes.assistant.image.ref` to the Hermes image digest. Remove the gateway's `tls` block if it uses a publicly trusted certificate.

Commit both files after replacing the placeholders.

```bash
git -C "$config_repo" add -- tenants.yaml deployment.yaml
git -C "$config_repo" commit --only -m "Configure team deployments" -- tenants.yaml deployment.yaml
```

## Planning and Applying the Inventory

Export `GATEWAY_TOKEN` (Platform Admin token), `NVIDIA_INFERENCE_API_KEY`, and `NEMOCLAW_AGENT_IMAGE_METADATA` (absolute metadata path). If the template references `GATEWAY_CA`, export its absolute certificate path too.

Plan the committed inventory. The plan connects to the gateway and prints each team's name and its predicted workspace from `.connection.workspace` before creating any tenant resources.

```bash
revision=$(git -C "$config_repo" rev-parse HEAD)
run_inventory plan "$revision"
```

Review both workspace names, then apply the same commit. Apply prints each team's assigned workspace and grants its OIDC subject the Workspace User role. It reuses a matching grant and stops on unexpected membership. Run one apply at a time against these state directories.

```bash
run_inventory apply "$revision"
```

## Chatting With Each Agent

Send one prompt through each team's OpenShell profile. Both sandboxes are named `assistant`. Each command uses the workspace and runtime ID from that team's apply and prints the reply if it matches.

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

## Reapplying and Adding a Team

To reapply unchanged, repeat `run_inventory plan "$revision"` and `run_inventory apply "$revision"`. To add Team C, configure its `team-c` profile, append one row to `tenants.yaml` with its own UID and subject, and commit only the inventory. Review the three planned workspace names before applying.

```bash
git -C "$config_repo" commit --only -m "Add Team C" -- tenants.yaml
revision=$(git -C "$config_repo" rev-parse HEAD)
run_inventory plan "$revision"
```

```bash
run_inventory apply "$revision"
chat team-c TEAM_C_READY
```

If you saved storage snapshots, compare them after either apply. A successful comparison produces no output.

```bash
for team in team-a team-b; do
  snapshot "$team" > "$team/current.txt"
  diff -u "$team/baseline.txt" "$team/current.txt"
done
```

## Removing a Team

Removing a row from Git leaves that deployment running. To decommission Team A, preserve any data you need and preview the destroy against its state directory.

```bash
nemoclaw plan --destroy --state-dir team-a/state
```

After reviewing the plan, destroy Team A and verify Team B can still reach its own assistant.

```bash
nemoclaw destroy --state-dir team-a/state
tenant_exec team-b test -d /sandbox/workspace
```

To finish cleanup, repeat the plan and destroy commands for each remaining team. The operator owns the shared gateway. [Cleaning up retained volumes](../../../../docs/build-deploy/kubernetes.md#destroying-an-external-gateway-deployment)
