<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Run NemoClaw as Kubernetes Jobs

Each Job runs one command from the same Linux CLI bundle and mounts the same state claim.
The [example deployment](deployment.yaml) installs a managed development gateway and one OpenClaw agent using hosted NVIDIA inference.
The Jobs run in `nemoclaw-runner`, separate from the gateway and sandboxes in `nemoclaw-agents`.
Restrict access to the runner namespace: anyone who can create a pod there can use its service account and mount the credentials and state.

## Prepare the deployment

1. [Prepare the cluster](../../../../docs/build-deploy/kubernetes.md#preparing-the-cluster). The runner also needs a writable 1 GiB claim and network access to the Kubernetes API, the chart registry, DNS, and the gateway Service on TCP port 8080.
   If your StorageClass gives the sandbox a group- or world-writable workspace root without sticky protection, [prepare private subdirectories](../../../../docs/build-deploy/state.md#keeping-agent-files-on-mounted-volumes) for OpenClaw.
2. Copy this directory. From the copy, download `version-pins.json` and `openclaw.metadata.json` from the same release.
   Set `metadata.uid` in `deployment.yaml` to a fresh UUID and replace its entire `image.ref` with the **agent** reference printed below.
   Keep the same UID and runner digest on subsequent runs.

   ```sh
   gh release download v0.1.2 --repo NVIDIA/NemoClaw --pattern version-pins.json --pattern openclaw.metadata.json
   cli=$(jq -er '.components.cli.image' version-pins.json)
   jq -er '.components.openclaw.image' version-pins.json
   ```

3. On OpenShift, change `target.kubernetes` to `target.openshift` and remove `fsGroup: 10001` from all three Job manifests before submitting any Job.
   Leave `runAsUser` unset so [restricted-v2](../../../../docs/build-deploy/openshift.md#running-under-restricted-v2) can assign the UID and group.
4. Set `CONTEXT` to the administrator's explicit kubeconfig context. Create the two namespaces or use dedicated existing ones.
   Review the [RBAC](manifests/rbac.yaml) before applying it. Its ClusterRole and ClusterRoleBinding names must be unique across the cluster.

   ```sh
   k() { kubectl --context "$CONTEXT" "$@"; }
   k create namespace nemoclaw-agents
   k create namespace nemoclaw-runner
   k apply -f manifests/rbac.yaml -f manifests/state.yaml
   k -n nemoclaw-runner create configmap nemoclaw-input \
     --from-file=deployment.yaml --from-file=agent.metadata.json=openclaw.metadata.json
   ```

5. Set `KEY_FILE` to the path of a private file containing your NVIDIA inference key. Mount the value from a Secret, not from the ConfigMap:

   ```sh
   k -n nemoclaw-runner create secret generic nemoclaw-credentials --from-file=inference-key="$KEY_FILE"
   ```

   For an existing issuer, configure the [OIDC profile](../../../../docs/build-deploy/kubernetes.md#authenticating-through-an-existing-oidc-issuer) before creating the ConfigMap.
   Set `token.env` to `NEMOCLAW_GATEWAY_TOKEN` and add `--from-file=gateway-token="$TOKEN_FILE"` to the Secret command, with `TOKEN_FILE` pointing to a private file holding the access token.
   Refresh the Secret before each Job if needed. The token must outlast that command, including Helm's wait of up to 600 seconds. The Jobs read the token through `NEMOCLAW_GATEWAY_TOKEN_FILE`.

## Run one Job at a time

Use Bash and `kubectl` from the client. The function replaces the Job's placeholder image locally and creates a new Job on each invocation.
The pod uses its own service account. Do not copy your kubeconfig into it.
Serialize all operations on the [state claim](manifests/state.yaml); `ReadWriteOnce` permits multiple pods on one node.

```bash
set -o pipefail
run_job() {
  local job
  job=$(kubectl set image --local -f "$1" runner="$cli" -o yaml |
    k -n nemoclaw-runner create -f - -o name) || return 1
  echo "$job"
  k -n nemoclaw-runner logs --pod-running-timeout=5m -f "$job" &&
    k -n nemoclaw-runner wait --for=condition=complete --timeout=60s "$job"
}
run_job manifests/plan.yaml
```

Review the plan. If it succeeds and you accept the changes, run `run_job manifests/apply.yaml`.
Wait for completion, then repeat it. The second apply should report `"outcome": "succeeded"` and an empty `changes` list.
If a Job fails or you lose the log stream, inspect it with `k -n nemoclaw-runner describe job NAME` and `k -n nemoclaw-runner logs job/NAME`. Do not start a second Job while the first is active.

## Preview and destroy

Generate a preview from the destroy Job. This replaces `destroy` with `plan --destroy` and keeps the same state and token mounts:

```sh
kubectl patch --local -f manifests/destroy.yaml --type=json -o yaml -p='[
  {"op":"replace","path":"/metadata/generateName","value":"nemoclaw-preview-"},
  {"op":"replace","path":"/spec/template/spec/containers/0/args/0","value":"plan"},
  {"op":"add","path":"/spec/template/spec/containers/0/args/1","value":"--destroy"}
]' > preview.yaml
run_job preview.yaml
```

Only if `complete` is `true` and you accept the removals, run `run_job manifests/destroy.yaml`.
Destroy does not prompt. It removes the agent and its workspace claim but keeps the runner's state and [retained gateway resources](../../../../docs/build-deploy/kubernetes.md#destroying-a-managed-deployment).
Keep the state claim for recovery or reapply. When retiring the deployment, remove the completed Jobs, the Secret and ConfigMap, and the bindings with `k delete -f manifests/rbac.yaml`. Revoke credentials at their issuer and remove local secret files when no longer needed.
