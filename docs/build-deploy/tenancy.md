<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Planning Tenancy on Kubernetes and OpenShift

A tenant is a team whose agents run apart from other teams' agents.
Give each tenant its own deployment document, with its own `metadata.uid` and state directory.
Each deployment owns one OpenShell workspace on its gateway, and the providers and sandboxes in it.
This page covers how tenants share a gateway, who holds the gateway's administrator token, and how each workspace maps to Kubernetes namespaces.
Deploy each tenant as [Deploying to Kubernetes](kubernetes.md) or [Deploying to OpenShift](openshift.md) describes.

## Choosing a Pattern

| Aspect | A Managed Gateway per Tenant | One External Gateway for All Tenants |
|---|---|---|
| What each tenant gets | Its own gateway, which NemoClaw installs in the tenant's namespace | Its own workspace on a gateway that the platform runs |
| What runs NemoClaw | An identity with rights in the tenant's namespace and cluster-wide `get`, `create`, and `delete` on ClusterRoles and ClusterRoleBindings, which reach every tenant's bindings, so the platform keeps it | The platform's pipeline, with the gateway's endpoint, token, and CA, but no cluster access |
| What the administrator token reaches | That tenant's gateway | Every tenant's workspace |
| Where sandboxes run | The tenant's namespace | As the gateway's [workspace mode](#choosing-a-workspace-mode) sets |

For a platform with many tenants, use one external gateway with `workspace_mode: managed`, which gives each workspace its own namespace without a namespace step per tenant.
Use `operator` instead when the platform provisions each tenant's namespace itself.
The [multi-tenancy example](../../examples/platforms/kubernetes/multi-tenancy/README.md) runs one gateway in `managed` mode for several teams from one Git repository, and each team changes only its own assistant.

## Choosing a Workspace Mode

The gateway's `workspace_mode` setting, in its `openshell.drivers.kubernetes` table, decides where each workspace's sandboxes run ([Workspaces on Kubernetes](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/kubernetes/workspaces.mdx)):

| Mode | Sandbox Namespace | Who Creates and Deletes the Namespace |
|---|---|---|
| `shared` | One namespace for every workspace | The platform; for its managed gateway, NemoClaw creates the namespace when it is missing and never deletes it |
| `managed` | `openshell-GATEWAY_ID-WORKSPACE` for each workspace | The gateway, with the workspace's first sandbox unless the platform [created it first](#limiting-a-tenants-resources); the gateway deletes it with the workspace |
| `operator` | The admitted namespace whose name is the workspace's | The platform, as [Provisioning Namespaces for Operator Mode](#provisioning-namespaces-for-operator-mode) describes |

In `shared` mode, a ResourceQuota, NetworkPolicy, or RoleBinding in the namespace applies to every tenant's sandboxes alike.
NemoClaw sets `shared` on a managed gateway, and an authored `workspace_mode` in [`spec.gateway.config`](usage.md#configuring-a-managed-gateway) replaces it; on an external gateway, the platform sets it.

NemoClaw names a deployment's workspace `nc-` followed by the first 16 hexadecimal digits of the SHA-256 digest of its `metadata.uid`, and plan prints the name as `OpenShell workspace`.
A `managed` namespace name must be a DNS label of at most 63 characters, so with these 19-character workspace names the gateway ID can have at most 33 characters.
The chart's default gateway ID is its full name, such as `openshell`, or for a managed gateway, its [`<release>`](kubernetes.md#deploying-with-a-managed-gateway).

## Holding the Administrator Token

NemoClaw's token must carry the gateway's `admin_role` role, because NemoClaw creates and deletes its deployment's workspace, which only a Platform Admin may do ([Preparing for Either Gateway](kubernetes.md#preparing-for-either-gateway)).
A Platform Admin manages every workspace on the gateway ([role model](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/how-it-works/workspaces.mdx#understand-the-role-model)), so whoever holds the token can change or delete every tenant's providers and sandboxes.
A gateway that several tenants share must authenticate with OIDC and set both `admin_role` and `user_role`, because a gateway without OIDC roles treats every authenticated user as a Platform Admin.
For a shared gateway that NemoClaw manages, that means the `oidc` profile: with `development`, only NemoClaw gets tokens.

Give the token only to the platform's pipeline, which runs plan, apply, and destroy for each tenant.
Tenants change their deployments through that pipeline, which must accept from them only fields that can't send the token elsewhere, such as an assistant's instructions, and never an endpoint or a credential reference, as the example's team files show.

People use a tenant's agents with their own OIDC identity, which carries the gateway's `user_role`, after a Platform Admin adds them to the tenant's workspace with `openshell workspace member add`.
A Workspace User creates and uses sandboxes, and a Workspace Admin also manages the workspace's providers, policies, and members.
The document has no field for members, so have the pipeline add them after apply, as the example does after every apply.

## Provisioning Namespaces for Operator Mode

In `operator` mode, the gateway admits the namespaces that carry the label its `operator_namespace_label` setting selects, or that the file its `operator_namespace_file` setting names lists.
It takes exactly one of the two settings; a managed gateway, which mounts no such file, takes the label.
The gateway runs a workspace's sandboxes only in the admitted namespace whose name is the workspace's, and it never creates or deletes that namespace ([Use Operator-Managed Namespaces](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/kubernetes/workspaces.mdx#use-operator-managed-namespaces)).

Before a tenant's first apply, the platform's pipeline performs these steps with a cluster identity that can create namespaces and install charts:

1. Run plan for the tenant's document, and note the `OpenShell workspace` that it prints, such as `nc-0123456789abcdef`, written `WORKSPACE` below.
2. Create the namespace, and add the label that the gateway selects, such as `openshell.ai/workspace=true`:

   ```sh
   kubectl create namespace WORKSPACE
   kubectl label namespace WORKSPACE openshell.ai/workspace=true
   ```

3. Install OpenShell's `openshell-workspace` chart in the namespace, at the gateway's OpenShell version, written `OPENSHELL_VERSION`.
   The chart creates the sandbox ServiceAccount, and a Role, RoleBinding, and NetworkPolicy for the gateway:

   ```sh
   helm upgrade --install openshell-workspace oci://quay.io/ai-openshell/charts/openshell-workspace \
     --version OPENSHELL_VERSION --namespace WORKSPACE \
     --set gateway.serviceAccount.name=GATEWAY_SERVICE_ACCOUNT \
     --set gateway.serviceAccount.namespace=GATEWAY_NAMESPACE \
     --set sandboxServiceAccount.name=SANDBOX_SERVICE_ACCOUNT \
     --set-json 'gateway.networkPolicy.podSelector={"app.kubernetes.io/name":"openshell","app.kubernetes.io/instance":"GATEWAY_RELEASE"}'
   ```

   `SANDBOX_SERVICE_ACCOUNT` must be the name that the gateway's `service_account_name` setting holds.
   A gateway installed as release `openshell` in namespace `openshell`, with the chart's other defaults, uses the ServiceAccount `openshell` and the sandbox ServiceAccount `openshell-sandbox`, which are also the workspace chart's defaults.
   A managed gateway uses `<release>` and `<release>-sandbox`.
   When the gateway sets `allow_driver_config`, also set `gateway.allowDriverConfig=true`.

4. Create what else the tenant's sandboxes use from the namespace: [resource limits](#limiting-a-tenants-resources), the claims for [mounted volumes](state.md#keeping-agent-files-on-mounted-volumes), and the pull Secrets that the gateway's `image_pull_secrets` setting names, which OpenShell copies into workspace namespaces only in `managed` mode.

Then apply the tenant's document.
Without an admitted namespace, apply creates the workspace and its providers and then stops with `workspace 'WORKSPACE' is not in the operator namespace allowlist`; provision the namespace and apply again.
When the workspace chart names another sandbox ServiceAccount, or a quota refuses a sandbox's pods, apply stops with `OpenShell did not confirm whether the create took effect`, and the gateway's log names the cause; correct it and apply again.

Destroy leaves the namespace and everything the platform created in it.
After the tenant's destroy completes, uninstall the workspace chart and delete the namespace:

```sh
helm uninstall openshell-workspace --namespace WORKSPACE
kubectl delete namespace WORKSPACE
```

Deleting the namespace deletes its claims, and with a `Delete` reclaim policy, the agent files on their volumes; copy the files you keep first.

## Limiting a Tenant's Resources

A tenant's CPU, memory, and object limits come from the objects in its namespace, such as a ResourceQuota.
A CPU or memory quota also needs a LimitRange that gives default requests and limits: each sandbox's supervisor pod sets none, and its agent pod sets them only when the sandbox sets [`cpu` and `memory`](../agents-inference/agents.md#cpu-and-memory-limits).
Without the defaults, Kubernetes refuses the supervisor pod, and apply stops as [Provisioning Namespaces for Operator Mode](#provisioning-namespaces-for-operator-mode) describes.

Create the quota and the LimitRange before the tenant's first apply:

- In `operator` mode, create them with the namespace.
- In `managed` mode, create the namespace that the gateway would create, `openshell-GATEWAY_ID-WORKSPACE`, with the two labels that mark it as the gateway's, then add the objects to it:

  ```sh
  kubectl create namespace openshell-GATEWAY_ID-WORKSPACE
  kubectl label namespace openshell-GATEWAY_ID-WORKSPACE openshell.ai/managed-by=openshell openshell.ai/gateway-id=GATEWAY_ID
  ```

  The gateway then runs the workspace's sandboxes there; without both labels, apply stops with `exists but is not owned by this gateway`.
  Destroy deletes the namespace with everything in it, including the quota, the LimitRange, and any claims.

## Granting RBAC for Each Mode

The OpenShell chart grants the gateway a ClusterRole for its mode.
Beyond the rules for `shared`, `managed` and `operator` let the gateway list and watch namespaces, manage sandboxes and pods, read events, and create Services and NetworkPolicies in any namespace, and `managed` also lets it create and delete namespaces and Secrets and create ServiceAccounts.
In `operator` mode, the workspace chart's Role adds the gateway's rights in each tenant's namespace, including creating and deleting Secrets.

Kubernetes lets an identity create a ClusterRole only with rules it holds.
So for a managed gateway in `managed` or `operator` mode, the identity that runs NemoClaw needs the following rules in addition to the ClusterRole rules that [Running NemoClaw in a Pod](kubernetes.md#running-nemoclaw-in-a-pod) lists:

```yaml
rules:
  # managed and operator
  - {apiGroups: [""], resources: [namespaces], verbs: [list, watch]}
  - {apiGroups: [agents.x-k8s.io], resources: [sandboxes, sandboxes/status], verbs: [create, delete, get, list, patch, update, watch]}
  - {apiGroups: [""], resources: [events], verbs: [get, list, watch]}
  - {apiGroups: [""], resources: [pods], verbs: [create, delete, get, list, patch, watch]}
  - {apiGroups: [""], resources: [services], verbs: [create, get]}
  - {apiGroups: [networking.k8s.io], resources: [networkpolicies], verbs: [create, get]}
  # managed only
  - {apiGroups: [""], resources: [namespaces], verbs: [create, delete]}
  - {apiGroups: [""], resources: [secrets], verbs: [create, delete]}
  - {apiGroups: [""], resources: [serviceaccounts], verbs: [create, get]}
  - {apiGroups: [networking.k8s.io], resources: [networkpolicies], resourceNames: [openshell-sandbox-ssh], verbs: [patch]}
```

With `allow_driver_config: true`, the ClusterRole also needs `{apiGroups: [""], resources: [persistentvolumeclaims], verbs: [get]}`.
These rules let the identity create pods in any namespace, and in `managed` mode delete any namespace or Secret, so only the platform's identity should hold them.
Without them, apply stops with `is attempting to grant RBAC permissions not currently held` and lists the missing rules.
A tenant's deployment on an external gateway needs no cluster access.
No automated test deploys a gateway in `managed` or `operator` mode ([current limits](../resources/limits.md#platforms-models-and-placement)).
