<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Running Two Tenants on One Kubernetes Gateway

Deploy the same Hermes assistant for two teams on one external OpenShell gateway. Each NemoClaw deployment gets an OpenShell workspace derived from its deployment UID. In OpenShell's managed workspace mode, each workspace gets its own Kubernetes namespace and sandbox storage. OpenShell authorizes tenant users through OIDC roles and workspace membership.

## Prerequisites

- An external OpenShell Kubernetes gateway at the version pinned by your NemoClaw bundle. Follow the [external gateway prerequisites](../../../../docs/build-deploy/kubernetes.md#what-the-gateway-operator-provides), including Agent Sandbox, a StorageClass, and a CNI that enforces ingress and egress NetworkPolicy. Configure [managed workspace mode](https://github.com/ai-openshell/openshell/blob/152c59d3178039e3fbb4a5595f9fff7216a6be92/docs/kubernetes/workspaces.mdx#configure-managed-workspaces) before creating the workspaces.
- A gateway operator's Platform Admin access token for NemoClaw, and three authenticated OpenShell CLI profiles for the same gateway. The examples call them `deployer`, `team-a`, and `team-b`. The first has the Platform Admin role, and the other two represent distinct OIDC subjects with the gateway's configured user role. [Configure the CLI profiles](../../../../docs/agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways) before running the example.
- A [Hermes image digest and its matching metadata bundle](../../../../docs/build-deploy/kubernetes.md#preparing-agent-images), an NVIDIA Endpoints API key, Bash, `jq`, and `uuidgen`. Inference requests can incur charges.

The operator runs NemoClaw plan, apply, and destroy. Each tenant uses their own OpenShell identity to access the assistant. This example uses one NVIDIA Endpoints key for both deployments.

## Applying Both Deployments

Start a dedicated Bash session in the repository root. Run all steps in that session so the workspace variables stay available.

1. From the repository root, copy the same [deployment template](deployment.yaml) into two private directories.

   ```sh
   umask 077
   mkdir -p .local/multi-tenancy/{team-a,team-b}
   for team in team-a team-b; do
     cp examples/platforms/kubernetes/multi-tenancy/deployment.yaml ".local/multi-tenancy/$team/"
     uuidgen
   done
   cd .local/multi-tenancy
   ```

2. In each copy, set `metadata.name` to the team name and `metadata.uid` to a different generated UUID. Set `spec.gateway.endpoint` to the same HTTPS gateway address and `image.ref` to the Hermes digest in both copies. Remove the gateway's `tls` block if it uses a publicly trusted certificate.
3. Set `GATEWAY_TOKEN` to a current Platform Admin token, `GATEWAY_CA` to the absolute path to the gateway CA file if the YAML references one, `NEMOCLAW_AGENT_IMAGE_METADATA` to the absolute path to the matching image metadata, and `NVIDIA_INFERENCE_API_KEY` to your NVIDIA Endpoints key. Export the variables in the operator's shell.
4. Plan and apply each deployment with its own state directory. Stop if any command fails.

   ```sh
   set -eo pipefail
   for team in team-a team-b; do
     nemoclaw plan --non-interactive --state-dir "$team/state" "$team/deployment.yaml"
     nemoclaw apply --non-interactive --state-dir "$team/state" --output json --progress off \
       "$team/deployment.yaml" > "$team/apply.json"
     jq -e '.outcome == "succeeded"' "$team/apply.json"
   done
   workspace_a=$(jq -er '.connection.workspace | strings | select(length > 0)' team-a/apply.json)
   workspace_b=$(jq -er '.connection.workspace | strings | select(length > 0)' team-b/apply.json)
   test "$workspace_a" != "$workspace_b"
   ```

   If you have cluster access, verify that each workspace has its own namespace and bound workspace claim. Replace `YOUR_CONTEXT` with your cluster context.

   ```sh
   for workspace in "$workspace_a" "$workspace_b"; do
     namespace=$(kubectl --context YOUR_CONTEXT get namespace \
       -l "openshell.ai/sandbox-workspace=$workspace" -o json |
       jq -er '.items | select(length == 1) | .[0].metadata.name')
     kubectl --context YOUR_CONTEXT -n "$namespace" get pvc workspace-assistant
   done
   ```

## Granting Workspace Access

Use each tenant's profile to get its stable OIDC subject. As the Platform Admin, add each subject as a Workspace User only in its own workspace.

```sh
subject_a=$(openshell --gateway team-a whoami --output json | jq -er .subject)
subject_b=$(openshell --gateway team-b whoami --output json | jq -er .subject)
openshell --gateway deployer workspace member add --workspace "$workspace_a" --subject "$subject_a" --role user
openshell --gateway deployer workspace member add --workspace "$workspace_b" --subject "$subject_b" --role user
```

## Verifying Tenant Access

Both tenants have a sandbox named `assistant`. Write a different marker to the same workspace path in each sandbox. Read both files after both writes. Team A should read `team-a`, and Team B should read `team-b`.

```sh
openshell --gateway team-a --workspace "$workspace_a" sandbox exec -n assistant --no-tty --no-login-shell -- \
  sh -c 'echo team-a > /sandbox/workspace/tenant.txt'
openshell --gateway team-b --workspace "$workspace_b" sandbox exec -n assistant --no-tty --no-login-shell -- \
  sh -c 'echo team-b > /sandbox/workspace/tenant.txt'
openshell --gateway team-a --workspace "$workspace_a" sandbox exec -n assistant --no-tty --no-login-shell -- \
  cat /sandbox/workspace/tenant.txt
openshell --gateway team-b --workspace "$workspace_b" sandbox exec -n assistant --no-tty --no-login-shell -- \
  cat /sandbox/workspace/tenant.txt
```

Run an inference request in each workspace under its own tenant identity. Check that both commands succeed and each response contains the expected reply.

```sh
runtime_a=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' team-a/apply.json)
runtime_b=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' team-b/apply.json)

printf '%s\n' '"Reply with exactly TEAM_A_READY."' |
  openshell --gateway team-a --workspace "$workspace_a" sandbox exec -n assistant --no-tty --no-login-shell -- \
    fabric-agent-ctl invoke --agent main --runtime-id "$runtime_a" --input - > team-a/reply.json
printf '%s\n' '"Reply with exactly TEAM_B_READY."' |
  openshell --gateway team-b --workspace "$workspace_b" sandbox exec -n assistant --no-tty --no-login-shell -- \
    fabric-agent-ctl invoke --agent main --runtime-id "$runtime_b" --input - > team-b/reply.json

jq -e '.status == "succeeded" and .result.status == "succeeded" and
  (.result.output.response | contains("TEAM_A_READY"))' team-a/reply.json
jq -e '.status == "succeeded" and .result.status == "succeeded" and
  (.result.output.response | contains("TEAM_B_READY"))' team-b/reply.json
```

Keep the tenant profiles fixed and switch the workspace selectors. Both commands must fail with `sandbox not found`. The same sandbox name must remain reachable in each tenant's own workspace. If a cross-tenant command succeeds, check the profiles' OIDC roles and workspace memberships.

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

## Removing the Deployments

Destroy deletes the selected deployment's workspace, sandbox, and associated workspace claim. Preserve any files you need first. Refresh the operator's `GATEWAY_TOKEN` if it expired.

Preview the removals with `nemoclaw plan --destroy --state-dir team-a/state` and `nemoclaw plan --destroy --state-dir team-b/state`. Review both plans before proceeding. Destroy Team A, then confirm Team B can still access its sandbox on the shared gateway. After the check succeeds, destroy Team B.

```sh
nemoclaw destroy --state-dir team-a/state &&
  openshell --gateway team-b --workspace "$workspace_b" sandbox exec -n assistant --no-tty --no-login-shell -- true &&
  nemoclaw destroy --state-dir team-b/state
```

The operator owns the external gateway's lifecycle. For retained volumes, follow the [storage cleanup guidance](../../../../docs/build-deploy/kubernetes.md#destroying-an-external-gateway-deployment).

## Live Verification

This example ran on single-node K3s `v1.37.1+k3s1` with OpenShell `0.1.10`, Agent Sandbox `1.0.3`, Keycloak `26.7.0`, `local-path` storage, and the NemoClaw `v0.1.0` Hermes image. Both tenant-local requests returned their expected replies. OpenShell rejected cross-workspace sandbox access in both directions. Each workspace had a separate bound claim, and Team B retained access to its sandbox and marker after Team A was removed.
