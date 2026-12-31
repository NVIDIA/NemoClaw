<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Running Live Tests

Live tests require explicit configuration and must touch only resources owned by the test.
Use a dedicated deployment UID, state directory, and immutable bundle.
Read each test’s lifecycle effects before running it.

Do not run all ignored tests against a shared deployment.

## Kubernetes Gateway Without the Helm CLI

On native Linux with Docker Buildx and the [containerd image store](../../docs/build-deploy/build.md#building-agent-images), run the live tests with a fresh kind cluster:

```sh
cargo ci build
cargo ci bundle
cargo ci live-kind
```

The runner builds OpenClaw, exports its metadata bundle, loads it by digest, and installs the pinned Agent Sandbox prerequisite.
Meanwhile, the node pulls the pinned OpenShell gateway, supervisor, and sandbox images and the development issuer's image, so that no scenario's time includes those pulls.
It then runs three [HCL E2E scenarios](#hcl-e2e-scenarios), one after the other, each in new namespaces.
The cases use caller-provisioned PVC subpaths for `/sandbox/artifacts`, `/sandbox/workspace`, and `/sandbox/.cache`; they do not qualify OpenShell's default workspace volume.
The default volume can expose a world-writable `/sandbox` without sticky protection, which OpenClaw 2026.11.13 refuses even with `TMPDIR=/tmp` when Fabric keeps agent state beneath it.

The `kind-kubernetes-development` scenario deploys one agent with the `kubernetes` target and the `development` authentication profile, whose tokens the SDK issues.
Its CLI runs with an empty `PATH`, so no Helm executable can stand in for the bundled Helm provider.
The agent must answer from its recorded runtime with the stub's reply.
Its document names no gateway port, since each command forwards its own free port, and a plan of the applied deployment must report no changes.
Its sandbox has an explicit policy, as the [GTC DC Kubernetes example](../../examples/platforms/kubernetes/hosted-inference/hosted-nvidia.yaml) has, with one entry that gives `python3` the stub's `/health`; the managed inference grant gives the image's executables only the stub's `/v1/**` paths.
The `tests/e2e/hcl/command` module then runs `python3` twice in the sandbox: a request to the stub's `/health` must get the stub's 404, where OpenShell's proxy would answer 403 without the entry, and a connection to the API server's Service at `10.96.0.1`, the first address of kind's Service network, must fail with `EACCES`, OpenShell's refusal, because no entry names it.
The address is literal, so DNS can't cause the refusal.
Destroy must then keep only the gateway's storage.
Next, a `ValidatingAdmissionPolicy` that the `hcl_live::admission` probe creates refuses StatefulSets in the deployment's namespace, so an apply fails after Helm stored the gateway release.
That apply must fail with the refusal, and once the probe removes the policy, no record of the release may remain and the state must not bind it (#14155).
Another apply must then reuse that storage, refreshing rather than creating it again, so the namespace, encryption key, and claims kept their identity, and the agent must answer again.
Marker files written to `/sandbox/artifacts` and `/sandbox/workspace` before destroy must survive in the replacement sandbox.
The scenario destroys the redeployed workload before fixture cleanup, then the runner deletes the cluster.
That a gateway trusts only the deployment's own issuer is a [contract check](integration-tests.md#openshell-provider-contract) of the rendered chart.

The `kind-kubernetes-oidc` scenario deploys two agents, `assistant` and `researcher`, in a namespace that carries OpenShift's UID range, each sandbox granting one endpoint named for it so that no two have the same policy.
It deploys with `kubernetes`, because kind can't run a managed `openshift` gateway: that gateway leaves its `fsGroup` for OpenShift to assign, and without one it can't read its signing key.
The `openshift-oidc` scenario deploys the same agents with `openshift` on [OpenShift](#openshift-gateway).
Before the scenario, `cargo ci live-kind` starts a pinned registry that requires a login on the run's kind network and pushes the agent image there under a new image-index digest.
The node may pull from that registry over HTTP, and its configuration for it holds no credentials, so a pod can pull the image only with a pull Secret.
The new digest makes the node fetch the index from the registry, although the node already has the image's layers.
Before its first apply, the `tests/e2e/hcl/kind` module releases a chart twice with the bundled Helm provider, as a platform and an operator would prepare the cluster: once for the namespaces, the pull Secret, and the CA, and once for storage preparation, the stub model, and the issuer. The second release waits for the preparation Jobs and workloads:

- The deployment's namespace, which holds the registry's image pull Secret. For `kind-kubernetes-oidc`, it also has the UID-range annotations its test file supplies, as OpenShift prepares a project, and holds the CA of the existing issuer.
- One PVC per sandbox, bearing OpenShell's approval labels for the deployment's workspace. A non-root Job creates private subdirectories as the sandbox's UID, after Kubernetes grants that identity access to the volume root through `fsGroup`. On OpenShift, admission assigns the Job's identity and group. The agent mounts only the prepared subdirectories, leaving the image's `/sandbox` permissions intact.
- A stub model server in its own namespace: the pinned `nginx-unprivileged` image that the development issuer runs, behind a Service named `model` on port 8000. It answers every `POST /v1/chat/completions` with the same streamed chat completion. The inference profile names that Service by its cluster DNS name, without a key, as [Using a Model Server in the Cluster](../../docs/build-deploy/kubernetes.md#using-a-model-server-in-the-cluster) describes.
- For `kind-kubernetes-oidc` and `kind-kubernetes-external`, an existing OIDC issuer in its own namespace: the SDK's development issuer objects, without the NetworkPolicy that admits only a gateway in the issuer's namespace.

`hcl_live::issuer` creates the issuer's key material and one token for the case's audience, which is the deployment UID; OpenTofu cannot sign a token.
The token stays in a private credentials file in the run's `work` directory, which the `cli` and `verifier` modules export as the case's `token.env` variable.
The gateway uses the `oidc` authentication profile, so the apply and the replies show that it accepts the issuer's tokens and that each sandbox pulled its image with the pull Secret.
The chart's NodePort Service [publishes](../../docs/build-deploy/kubernetes.md#publishing-the-gateway-outside-the-cluster) the gateway at the kind node's address.
NemoClaw's operations still reach the gateway through the SDK's port-forward; the probe instead dials the node's address with the gateway's client certificate and the token, as another client would, and checks that the gateway's certificate names it.
Each agent must answer from its recorded runtime with the stub's reply, a plan must report no changes, and destroy must keep only the gateway's storage.
The test runner then uninstalls the releases, which deletes their namespaces; it does not wait for Kubernetes to finish deleting them.

The `kind-kubernetes-external` scenario deploys one agent to an external gateway: the pinned OpenShell chart, which the `kind` module releases a third time, in the deployment's namespace, after the issuer is ready, as the gateway's operator would install it.
The chart's PKI job signs the gateway's certificate for the node's address, the gateway accepts the issuer's tokens and requires no client certificate, as OpenShell's Kubernetes guide sets it up, and the chart's NodePort Service publishes it with its metrics port unpublished.
Its settings name the pull Secret and allow the agent's prepared storage.
`hcl_live::gateway_ca` reads the CA from the chart's client Secret, as an operator would hand it to clients, and writes it to a private file, whose path goes to the credentials file for the document's `tls.ca` variable; the issuer's token goes to the one for its `credential` variable.
NemoClaw has no cluster access in this case: apply, the reply, the plan, and destroy reach the gateway only through its endpoint, verifying its certificate with that CA and sending the token.
Destroy must keep nothing, because the operator owns the gateway and its storage.

`cargo ci live-kind` binds each case in `cases/` to the cluster's context, a fresh UID and namespace, and the image in the registry.
A case with an external gateway names no context, and the stub model's namespace names the deployment's.
A case whose NodePort Service publishes the gateway, as `kind-kubernetes-oidc`'s does, or whose external gateway's does, gets the node's address in its endpoint; a managed case without `expose` names no endpoint.
Its node port stays as the case sets it, in the range's lower band, which Kubernetes leaves for Services that name their port.
It passes the kubeconfig as `TF_VAR_kubeconfig` and the registry's fixture login as `TF_VAR_pull_credentials`.
The kind OIDC scenario checks that sandbox commands run as the range's first UID and can write, read, and delete files in all three mounted directories. This does not qualify OpenShift security context constraints, which kind does not enforce.
The scenario annotates the namespace itself; don't run it on a cluster that serves the `security.openshift.io` API group, where that would replace the range the cluster assigns.
These live tests run no model and need no GPU or user registry credentials; the stub's fixed reply does not establish inference or model compatibility.

The runner deletes its cluster and registry and removes its built image tag after success or failure; pulled images and build caches remain.
Set `NEMOCLAW_KEEP_KIND_CLUSTER` to any value to retain the cluster and registry on either outcome, then delete the cluster with the printed kind command and the registry container with `docker rm --force --volumes` after inspection.

The `chart` [contract module](integration-tests.md#openshell-provider-contract) renders the pinned gateway chart with the SDK's values; it needs no cluster.

## OpenShift Gateway

No CI job has an OpenShift cluster, and kind can't stand in for one: a managed `openshift` gateway gets its `fsGroup` only from OpenShift.
The `openshift-oidc` scenario deploys the agents of `kind-kubernetes-oidc` with the `openshift` target, and runs by hand, for example on OpenShift Local.
OpenShift writes the namespace's UID range, so its test file supplies none, and `restricted-v2` admits the gateway as the range's first UID and group.
The gateway can read its signing key only with that group, so the apply and the replies show that OpenShift assigned it.
The chart's pass-through Route publishes the gateway at its endpoint; apply goes through the port-forward, and the probe dials the endpoint's host through the cluster's router, so each reply also shows that the Route reaches the gateway and that its certificate names the host.

Prepare the cluster as its operator would:

- Agent Sandbox 1.0.3, from the manifest that `cargo ci live-kind` installs, and a default StorageClass.
- The agent image in a registry the nodes pull from, by digest, and its metadata bundle from `cargo images export-metadata`.
  For OpenShift's internal registry, copy the image through the registry's route into a namespace of its own, for example with `oc image mirror`, which keeps its digest, and bind `image-registry.openshift-image-registry.svc:5000/<namespace>/agent@<digest>`.
- A login that can pull the image, for `TF_VAR_pull_credentials`: for the internal registry, a cluster administrator's name and a token from `oc whoami -t`.

Bind a copy of `cases/openshift-oidc.yaml` to the run: a fresh `uid`, which is also the token audience; an endpoint host that the cluster's router serves, such as one under `apps-crc.testing` on OpenShift Local, at port 443; a new namespace, which also names the stub model's and the issuer's; the cluster's context; and the image.
Then run from `crates/nemoclaw-e2e`:

```sh
NEMOCLAW_TEST_BUNDLE=/absolute/path/to/immutable/bundle \
NEMOCLAW_HCL_CASE=openshift-oidc \
NEMOCLAW_HCL_DOCUMENT=/absolute/path/to/bound.yaml \
NEMOCLAW_HCL_RUN=/absolute/path/to/new-run \
NEMOCLAW_TEST_KUBECONFIG=/absolute/path/to/kubeconfig \
NEMOCLAW_TEST_KUBE_CONTEXT=the-bound-context \
NEMOCLAW_TEST_AGENT_METADATA=/absolute/path/to/agent.metadata.json \
TF_VAR_kubeconfig=/absolute/path/to/kubeconfig \
TF_VAR_pull_credentials='{ username = "...", password = "..." }' \
  cargo test -p nemoclaw-e2e --test e2e hcl_live::case -- --exact --ignored --nocapture
```

Afterward, run `nemoclaw destroy --state-dir /absolute/path/to/new-run/deployment` with the same bundle, whether or not the scenario passed.
Destroy keeps the gateway's volume; with a `Retain` StorageClass, such as OpenShift Local's, delete its `Released` PersistentVolumes afterward.

## HCL E2E Scenarios

Each HCL E2E scenario deploys one document from `crates/nemoclaw-e2e/cases` and runs the matching `tests/e2e/hcl/tests/<case>.tftest.hcl` under the bundled OpenTofu `tofu test`.
`hcl_live::case` sets the run's context and starts `tofu test`; the run blocks own the sequence and the assertions.
When `tofu test` ends, `hcl_live::case` prints how long each run block took, and the cleanup that destroys their state, with the total; with `GITHUB_STEP_SUMMARY` set, it also appends the table to the job summary.
It reads the times from OpenTofu's debug log, which can hold deployment values: the test creates it owner-only in the run's `work` directory, never prints it, and deletes it once read, and reports run names and seconds only.
Run blocks call these modules:

| Module | What it does |
|---|---|
| `tests/e2e/hcl/cli` | Runs one bundled `nemoclaw` command, `plan`, `apply`, or `destroy`, on the case's document or a copy with changed agent fields, and reports its exit status, error, and JSON result, and the sandbox ID, agent runtime ID, and agent's sandbox ID that the state records for each sandbox afterward. |
| `tests/e2e/hcl/verifier` | Invokes agents through `hcl_live::probe` and reports targets without a reply, without an expected one-word answer, or from an unexpected runtime. Each report holds Fabric's status and error code for the run, never its message. |
| `tests/e2e/hcl/volume` | Before a Docker case's first apply, creates each named volume that its sandboxes mount, with the bundled Docker provider, as a platform provides one: with OpenShell's default approval labels for the deployment's workspace and its root owned by the given sandbox identity. NemoClaw's destroy leaves the volumes, and the test removes them when the case ends. |
| `tests/e2e/hcl/command` | Runs one fixed command per target in a named sandbox through `hcl_live::command`, with the pinned OpenShell CLI's `openshell sandbox exec`, or on a managed Kubernetes gateway with the gateway's exec through the SDK's port-forward, and reports targets whose command exits nonzero, or whose output lacks the expected text or contains the forbidden text. A target without a sandbox runs the OpenShell CLI itself on a Docker case's gateway, such as `openshell sandbox list --ids`. Reports hold only the exit status and whether the output matched; the output stays in the run's private `work` directory. |

| Case | Runner | Checks |
|---|---|---|
| `docker-openclaw-v0-parity` | CI / Bundle's `E2E HCL CASE`, and Live / Brev | The [hosted parity](#hosted-nvidia-parity) OpenClaw document; `FOUR`. |
| `docker-hermes-v0-parity` | CI / Bundle's `E2E HCL CASE` | The hosted parity Hermes document; `FOUR`. |
| `docker-openclaw-vllm-shared` | Live / HCL, NVIDIA GPU runner | Two OpenClaw agents sharing one [vLLM model](#generic-models) with bearer authentication; any reply from each. |
| `docker-openclaw-hermes-ollama` | Live / HCL, NVIDIA GPU runner | OpenClaw on NVIDIA hosted inference, `FOUR`; Hermes on a managed Ollama model, any reply. |
| `docker-openclaw-hermes-interfaces` | `cargo ci live-docker` | OpenClaw's Control UI and Hermes's API server and dashboard through the reported forward and token, and OpenClaw's and Hermes's terminal UIs through `openshell sandbox exec --tty`, on a stub model that requires the run's key, with replies that name the skills each harness offers from its mounted volumes, Hermes's dashboard opening a skill as its volume holds it, and Hermes's browser chat answering a prompt through `/api/pty`; no token from a token file in the deployment's state or apply's output; OpenClaw, and a second Hermes agent's API server, answering through an `anthropic` provider, which sends the key in `x-api-key`; in OpenClaw's sandbox and the first Hermes sandbox, a writable workspace, writable skill volumes, and no model key in the environment; in OpenClaw's sandbox, a granted endpoint reached. Then one change to the `claw` and `hermes` agents' instructions replaces both their sandboxes: each agent answers from its new runtime, `hermes-messages` keeps its binding, and each new sandbox keeps the caller's volumes and, for Hermes, its kept native home with the terminal UI's prompt ([Agent Interfaces](#agent-interfaces)). |
| `docker-dummy` | `cargo ci live-docker` | The [dummy agent](#dummy-agent-lifecycle); its configured reply before and after a redeploy that reuses the gateway's storage, a workspace file on a named volume that survives the destroy and redeploy, and sandbox requests that an external middleware allows, denies, fails on (blocked by the fail-closed binding), or, for an excluded destination, never sees. |
| `kind-kubernetes-development` | `cargo ci live-kind` | One agent with the `kubernetes` target and the development authentication profile [on kind](#kubernetes-gateway-without-the-helm-cli), applied with no `PATH`; it answers with the stub's reply before and after a redeploy that reuses the gateway's storage, and its sandbox's explicit policy lets `python3` reach the stub's `/health` and refuses an undeclared in-cluster address. |
| `kind-kubernetes-oidc` | `cargo ci live-kind` | Two agents [on kind](#kubernetes-gateway-without-the-helm-cli) in a namespace with OpenShift's UID range, from a private registry's image, behind a gateway that accepts an existing OIDC issuer's tokens and that the chart's NodePort Service publishes at the node's address; apply goes through the port-forward, and each agent answers the stub's reply through the published address. |
| `kind-kubernetes-external` | `cargo ci live-kind` | One agent [on kind](#kubernetes-gateway-without-the-helm-cli) on an external gateway that the pinned chart installs with its own PKI, an existing OIDC issuer's tokens, and a NodePort Service at the node's address; NemoClaw reaches it only through the endpoint, the chart's CA, and the token, the agent answers the stub's reply, and destroy keeps nothing. |
| `openshift-oidc` | By hand on OpenShift | The same two agents with the `openshift` target [on OpenShift](#openshift-gateway), whose `restricted-v2` constraint assigns the gateway its UID and `fsGroup`, behind the chart's pass-through Route; each answers with the stub's reply through the Route's host. |

Every scenario checks the same successful path:

1. The bundled CLI applies the case.
2. After the apply process exits, the agent replies from its recorded runtime, with the expected answer when the case names one.
3. A second plan reports no changes.
4. Destroy succeeds and retains only the case's persistent storage.

Failure, recovery, drift, export, and reapply behavior belong to the [HCL integration tests](integration-tests.md), which run against fixtures.
The hosted cases make real hosted inference requests, which may incur charges.

The workflows run state-based destroy in a separate step after success, failure, or cancellation only when `reports/processes.json` confirms graceful shutdown with `stopped == true`. They upload outcome reports with the destroy receipt.
Requests, replies, command output, and credentials stay in the run's private `work` directory.
CI / Bundle runs the selected hosted cases from Linux AMD64's test archive, bundle, and live images, except on a fork's pull request, and adds the GPU cases through Live / HCL, from the same artifacts, on `v1` pushes and manual runs; each case's document decides [where it runs](testing.md#live-suites), and the plan [selects the cases](testing.md#live-suites) a pull request affects. To run either set alone against a candidate, such as an OpenShell, Fabric, or agent image upgrade, run CI / Bundle by hand with `suite=hcl`, as [below](#dgx-station-and-spark-on-colossus), which builds the Linux bundle, test executables, and images and runs only the HCL cases, or run a case by hand as below.

To run a case by hand on Linux with Docker, load the candidate images, bind the case's image templates and `uid` as the `Live / HCL` workflow does, and run from `crates/nemoclaw-e2e`:

```sh
NEMOCLAW_TEST_BUNDLE=/absolute/path/to/immutable/bundle \
NEMOCLAW_HCL_CASE=docker-openclaw-v0-parity \
NEMOCLAW_HCL_RUN=/absolute/path/to/new-run \
NVIDIA_INFERENCE_API_KEY=... \
  cargo test -p nemoclaw-e2e --test e2e hcl_live::case -- --exact --ignored --nocapture
```

Afterward, run `nemoclaw destroy --state-dir /absolute/path/to/new-run/deployment` with the same bundle, whether or not the scenario passed.


### DGX Station and Spark on Colossus

CI / Bundle also runs on `copy-pr-bot`'s pushes to `pull-request/<number>`, as its `hardware` suite. Like main, it uses the bot's trusted-author admission rather than a maintainer/admin-only actor gate. Its plan verifies that the PR is open, non-draft, targets `v1`, and still has the copied head SHA, then uses `changes cases --base` to select affected GPU, Station, Spark, and qualified RTX Spark cases. It builds only the Linux platforms those cases need, Linux AMD64 for the GPU cases and Linux ARM64 for Station and Spark, without their unit, contract, integration, and live suites, and calls Live / HCL with their artifacts. The Station, Spark, and RTX Spark cases are the rows of [`examples/scenarios.md`](../../examples/scenarios.md) that are on and whose platform is `STATION`, `SPARK`, or `RTXSPARKWSL2`: the registry names each by its deployment ID in lowercase, such as `station-hermes`, deploys the row's example, and runs it on its platform's runner. A row's example selects only its case; the page and the scenario that the rows share select all of them, and shared changes select them through the existing dependency rules. Paused rows stay excluded, and selected ARM64 hardware jobs share one build. A PR based on v1 before this suite was introduced must pick up the workflow change before its copied branch can trigger it.

These runs report no `Test /` checks and are not merge requirements. When `copy-pr-bot` pushes a newer head to a `pull-request/<number>` branch, CI / Bundle cancels that branch's earlier run, including a hardware job that waits for a runner or runs on one. A draft conversion, a close, or a merge starts no run, so hardware jobs also recheck PR eligibility after queueing and before deployment. Runs for other pull requests, `v1` pushes, and manual runs are not cancelled. GitLab/Colorunner continues to own leases and replacement; CI does not provision hosts.

The hardware suite refreshes one PR selection comment for the analyzed commit, including when no hardware case is selected. It explains automatic, non-gating execution and groups case IDs under fixed selection reasons. For a case that a row of [`examples/scenarios.md`](../../examples/scenarios.md) registers, it also shows the row's Scenario text and links the row's example at the analyzed commit; it shows that text only when it is short plain text and the example a path under `examples/`, and otherwise the case keeps its bare ID, since the page is part of the pull request. Execution links, outcomes, timing, artifacts, runner identities and raw diagnostics stay out of that comment; Actions evidence retains its existing visibility. Comment-write permission belongs to a separate job that neither checks out candidate code nor runs its executables.

Operators can run the HCL cases by dispatching **CI / Bundle** with `suite=hcl` on `v1`, or on a current, non-draft v1 PR's bot-admitted `pull-request/<number>` branch. The run builds the target's Linux platform, Linux AMD64 for `rtx-pro-6000` and Linux ARM64 for Station and Spark, and Live / HCL runs its cases from those artifacts. The optional `hcl-jobs` input selects individual comma-separated case IDs on the target; unknown or misplaced IDs fail before hardware jobs queue. An empty input selects every case on that target:

```bash
gh workflow run rust.yml --ref v1 -f suite=hcl -f hcl-target=dgx-station -f hcl-hosted=false \
  -f hcl-jobs=station-openclaw
```

For Hermes alone, use `-f hcl-jobs=station-hermes`. For both harnesses,
use `-f hcl-jobs=station-openclaw,station-hermes`.
Choose the affected harness for harness-specific changes and both for shared
runtime or deployment changes. Each case has its own fresh deployment and state;
selecting Hermes does not run the OpenClaw case. Both run the pinned Nemotron
3.5 Super VL model that their examples select, from verified host model files. Basic text inference is the
qualification boundary; tools, vision, quality evaluation, and other models are
separate work.

Spark uses the same workflow and persistent-runner path, with the fixed `colossus-gb10` label. For a manual run, dispatch on `v1` or the current PR's bot-admitted `pull-request/<number>` branch; dispatch from any other branch is rejected. For a PR candidate:

```bash
gh workflow run rust.yml --repo NVIDIA/NemoClaw --ref "pull-request/<number>" \
  -f suite=hcl -f hcl-target=dgx-spark -f hcl-hosted=false -f hcl-jobs=spark-openclaw
```

For Spark Hermes alone, use `-f hcl-jobs=spark-hermes`. For both harnesses,
use `-f hcl-jobs=spark-openclaw,spark-hermes`. Both cases use the catalog's
Spark examples and the shared inference and cleanup scenario; manual dispatch remains available.

RTX Spark uses that same persistent-runner path in the ARM64 WSL2 guest, with
`hcl-target=rtx-spark` and the shared `colossus-rtx-spark` label. Select
`rtxsparkwsl2-openclaw`, `rtxsparkwsl2-hermes`, or both:

```bash
gh workflow run rust.yml --repo NVIDIA/NemoClaw --ref "pull-request/<number>" \
  -f suite=hcl -f hcl-target=rtx-spark -f hcl-hosted=false \
  -f hcl-jobs=rtxsparkwsl2-openclaw,rtxsparkwsl2-hermes
```

Use `--ref v1` after the change is merged. The PR branch must have the same
trusted admission and current-head checks described above. Both qualified RTX
cases join automatic changed-file selection alongside Station and Spark;
manual dispatch remains available. Paused catalog rows stay excluded. Enabling
a catalog row makes it selectable and does not establish live inference qualification. Both cases retain their pinned Qwen3.6
35B-A3B NVFP4 examples and use the existing model lifecycle scenario and owned
resource cleanup. They do not require the Nemotron model-cache helper.

For a reviewer-requested extra case, dispatch CI / Bundle with `suite=hcl` on the PR's current admitted `pull-request/<number>` branch with that case ID in `hcl-jobs`. This starts an additional selection and leaves automatic selections intact. To preview an additive selection locally, use `changes cases --base origin/v1 --add CASE`; reviewed additions do not require an Advisor service.

Build, inference, and cleanup failures fail the run visibly. An offline runner leaves its hardware job queued. A queued PR revision that becomes draft, closes, or is superseded cannot deploy when it reaches a runner; copying the newer head also cancels the superseded revision's automatic run.

Colorunner must prepare Ubuntu 24.04 ARM64, the intended GPU (GB300 for Station or GB10 for Spark), Docker/Buildx, NVIDIA Container Toolkit, container GPU access, and the containerd image store. CI does not provision the host or manage its lease.
Before Spark dispatch, complete the capacity checks in [#13934](https://github.com/NVIDIA/NemoClaw/issues/13934): record the SSA owner, admitted lease window, limits and recovery procedure; verify host identity and GPU access; and qualify the persistent runner with a manual smoke on its unique label. Keep the exact smoke commit, runner ID and run URL. The smoke confirms job delivery; capacity, inference, and cleanup need their own evidence.

On controller-managed GB300 (`gb300-`), DGX Spark (`gb10-`), and RTX Spark
(`rtx-spark-`) runners, the connectivity workflow also checks Linux ARM64
identity and invokes the C compiler, make, jq, Python, Docker, and Buildx from
the Actions job environment. GB300 and DGX Spark require native Linux; RTX Spark
requires a WSL2 kernel. The shared checks apply to unique-label and shared-label
dispatches, install nothing, and fail the job when identity or a required host
tool is unavailable. Rust/Cargo and protoc belong to the repository's existing
CI setup and are not required before that setup runs. GPU execution requires
separate evidence.

The shared HCL workflow downloads CI / Bundle's Linux ARM64 bundle, test executable, and images on the selected host, or pulls a v1 commit's pushed images when no image input changed since, and binds its existing GTC example to them, a fresh UID, state, and nonoverlapping subnet:

| Target | Runner label | Example and model |
|---|---|---|
| Station | `colossus-gb300` | `openclaw-dgx-station.yaml` or `hermes-dgx-station.yaml`, which select Nemotron 3.5 Super VL |
| Spark | `colossus-gb10` | `openclaw-dgx-spark.yaml` or `hermes-dgx-spark.yaml`, retaining their pinned Nemotron 3 Super NVFP4 model and Spark memory settings |
| RTX Spark | `colossus-rtx-spark` | `openclaw-windows-wsl2-rtx-spark.yaml` or `hermes-windows-wsl2-rtx-spark.yaml`, retaining their pinned Qwen3.6 35B-A3B NVFP4 model and WSL2 memory settings |

Each case runs the QA plan's 005-DEPLOY as `005-DEPLOY-E2E`: a plan that adds no Docker object, apply, `READY` and then `391` from the agent, and destroy; independent Docker observations verify owned runtime cleanup. The uploaded reports include `results.json`, the QA team's run record for each deployment: test ID, run ID such as `STATION-HERMES-005-E2E`, commit, result, and run link. Record the E2E commit, job URL, actual runner identity, and uploaded identity, inference and cleanup outcomes. A successful run establishes that case on that host; it does not establish renewal or replacement readiness. Leave #13934 open until its remaining capacity acceptance criteria have evidence.

Each attempt retains its bundle, executable, configuration and private state under `$HOME/.local/state/nemoclaw-ci/hcl/<run-id>-<attempt>-<case-id>/`. Published reports contain outcomes and candidate/UID/case identity only.
A failed case also keeps there, in `deployment/diagnostics`, the last 32 KiB of each service container's log and the container's state, because the job's cleanup removes the containers; these files stay on the runner.
After successful destroy and Docker verification, persistent hardware jobs remove
that attempt's UID-labeled initializer containers, volumes, and networks.
Both targets release any model-cache mount first; shared host model files remain.
Failed teardown leaves resources for recovery. Later attempts use fresh UIDs and
volumes; do not reapply an old attempt's state after cleanup.

The HCL job keeps its 60-minute limit. Its first step starts a 45-minute
execution window that includes artifact downloads and image preparation. A
supervisor refuses to start the scenario after that window expires; otherwise,
it interrupts the scenario's process group at the deadline and allows up to two
minutes for commands to finish saving state. The dedicated Linux supervisor
adopts and waits for orphaned workers, including those in separate process
groups. It waits without sending another interrupt: the worker may already
have received one through its original group or CLI parent, and a second can
force OpenTofu to abandon its state save. State-based destroy runs only after the supervisor confirms graceful shutdown
(`stopped == true`) in `reports/processes.json`. On persistent hardware runners
(Station, Spark, and RTX Spark), when graceful shutdown is unconfirmed, Destroy
removes that attempt's UID-labeled containers and its gateway's sandbox
containers, running ones included, in place of SDK destroy after either job
cancellation—where GitHub kills a cancelled step's shell within 10 seconds and
the step ends the supervisor's whole session—or a forced stop whose receipt
confirms every owned process exited (`started == true` and `terminated == true`).
A missing receipt or unconfirmed process termination preserves the run.

Destroy, model-cache recovery, and retained-resource removal have limits of
five, two, and one minute, respectively. Missing or invalid deployment state
produces a failed `reports/cleanup.json` with `state: unavailable`; it cannot
establish successful cleanup. These checks preserve the original scenario
failure and never remove another run's deployment to make a host available.

For prioritized local vLLM cases, host provisioning installs the root-owned
`/usr/local/libexec/colorunner-model-cache` helper. A successful cold run publishes
verified model files. Subsequent runs mount those files read-only into a fresh
model volume; status, credentials and deployment state stay per run. Eligibility
covers pinned `nvidia/NVIDIA-Nemotron-*` repositories in the `super` service and
`nvidia/Qwen3.6-35B-A3B-NVFP4` in the `qwen` service with hardware profile
`rtx-spark`. Both require one vLLM service and local Docker at
`unix:///var/run/docker.sock`. Other models, profiles, engines, remote Docker and
multiple vLLM services keep their original acquisition paths. The RTX PRO 6000
lane is unchanged. Hosts without the helper keep the original acquisition path.
The public E2E workflow does not install privileged host software.

The Nemotron cases also reuse the model server's engine caches: the kernels that vLLM
compiles and its autotune results, in `/data/vllm-cache`. Before apply, the case
copies what earlier successful cases kept in the `nemoclaw-ci-engine-cache` Docker
volume into the `super` model volume that the helper created. After a
successful scenario, it adds the files that this run compiled and never replaces
a kept file. `reports/engine-cache.json` records both steps. The volume has one
directory for each model revision and belongs to the runner's Docker engine.

On RTX Spark, Colorunner installs the trusted helper inside the owned Ubuntu
WSL2 guest after runtime verification. The model cache and recovery journal stay
on that guest's Linux filesystem. Each deployment retains its own `qwen` volume,
state and writable engine storage; only verified model files are mounted
read-only. RTX Qwen does not reuse compiled kernels or autotune results between
deployments. The cache survives replacement of containers and images on an intact
guest filesystem. It does not provide cross-host persistence; replacing or
reimaging the guest starts cold.

Track RTX cache qualification in
[#13936](https://github.com/NVIDIA/NemoClaw/issues/13936). Cache eligibility and
helper installation do not establish live cache readiness. Qualify miss/hit,
cancellation cleanup, WSL stop/start and Windows reboot with subsequent
inference and cleanup before claiming those outcomes. Earlier RTX runs whose
cache state was `unused` remain uncached application evidence.

The case records cache availability and publication or release outcomes in
`reports/model-cache.json`. Invalid entries fall back to acquisition before
mounting; uncertain mount state fails the case. Cache-enabled attempts require a
fresh reports directory so retries cannot overwrite pending recovery records.
A separate always-run cleanup attempts mount recovery only after SDK destroy
and independent Docker cleanup succeed, or after a cancelled or forcibly
terminated attempt's forced container removal. A failed, cancelled, or timed-out
Destroy step preserves the mount for recovery. Its
`reports/model-cache-cleanup.json` must confirm success. Recovery preserves live
holders, container references, and mounts whose identity cannot be established.
Retained mount claims remain recoverable even if their model is no longer
eligible for new cache reuse or publication.
If the helper disappears, cleanup needs this run's receipt confirming that no
mount remains. An outstanding or unknown attachment fails cleanup and preserves
the volumes; restore the trusted helper before retrying recovery.
Do not remove their journals or force-unmount to bypass a failed cleanup.
Qualify the coordinated controller and NemoClaw revisions on each owned target,
including cancellation recovery, before unattended use; see
[#13994](https://github.com/NVIDIA/NemoClaw/issues/13994).

The [Spark case's scenario](../../crates/nemoclaw-e2e/tests/e2e/hcl/scenarios/lifecycle-model.tftest.hcl), including model download and load, must fit the 45-minute execution window shared with artifact downloads and image preparation. The model startup timeout does not extend that window. Do not reuse an existing deployment as evidence of a fresh run.
To recover a failed DGX run, set `run` to its retained directory and `case_id` to
its selected case ID. Before any recovery attempt, confirm that the original
runner job and supervisor have stopped. Always inspect the owned host's process
tree and command working directories to establish that this run's scenario,
CLI, OpenTofu, provider, and cleanup command processes have exited, including
workers in other process groups and workers from earlier destroy, cache
recovery, or retained-resource removal attempts.
The scenario's `reports/processes.json` receipt covers only the scenario; even
`stopped == true` cannot confirm a subsequent destroy attempt has stopped. A
missing parent or an available deployment lock alone does not establish this.
If ownership or process completion is uncertain, preserve the run and ask the
host owner to recover it; do not start destroy or bypass locks. Once shutdown
is established, if this run has an existing deployment record, use the original
executables:

```bash
"$run/bundle/bin/nemoclaw" destroy --output json --progress off --state-dir "$run/deployment" && \
NEMOCLAW_HCL_PERSISTENT=true NEMOCLAW_HCL_CASE="$case_id" NEMOCLAW_HCL_RUN="$run" NEMOCLAW_HCL_DOCUMENT="$run/case.yaml" \
  "$run/e2e" hcl_live::docker_cleanup --exact --ignored --nocapture
```

Without a deployment record, a missing directory alone does not prove that
deployment never began. Automatic cleanup of a persistent run stops unless the
supervisor confirms the scenario was never started. For a cache claim created
before deployment, the host owner may use the cache-only recovery command below
after establishing from the original failure output and complete command
history that no deployment command has run, and completing the worker checks
above. For example, cache preparation or `tofu init` may have failed before
`tofu test` started. Skip SDK destroy and state-based Docker verification only
for that verified history; the cache helper recovers this run's UID claims
without a deployment record and still protects live references. If deployment
activity cannot be ruled out, preserve the state, resources, and cache journals
for the host owner to recover; do not treat missing state as a fresh run.

For a retained run with the host cache installed, release its mount after SDK
destroy and independent Docker cleanup succeed, or through the verified
pre-deployment recovery path above. Set `document` and `executable`
to its original bound configuration and E2E executable. DGX retains them at
`$run/case.yaml` and `$run/e2e`. RTX Spark recovery must run inside the same owned
WSL guest:

```bash
NEMOCLAW_HCL_PERSISTENT=true NEMOCLAW_HCL_CASE="$case_id" NEMOCLAW_HCL_RUN="$run" NEMOCLAW_HCL_DOCUMENT="$document" \
  "$executable" hcl_live::model_cache_cleanup --exact --ignored --nocapture
```

For attempts that created run-owned Docker resources, finish recovery by
verifying the UID-scoped purge. `reports/retained-cleanup.json` reports
`succeeded: true` only after the purge command completes. A missing, invalid, or
false receipt requires verification and recovery even when destroy and cache
recovery succeeded; the one-minute cutoff can leave a partial purge. Repeat the
worker checks above before retrying. With the original document and executable,
remove the remaining resources through the same UID-scoped cleanup and record
its outcome:

```bash
printf '%s\n' '{"succeeded":false}' > "$run/reports/retained-cleanup.json" && \
NEMOCLAW_HCL_PERSISTENT=true NEMOCLAW_HCL_CASE="$case_id" NEMOCLAW_HCL_RUN="$run" NEMOCLAW_HCL_DOCUMENT="$document" \
  "$executable" hcl_live::retained_cleanup --exact --ignored --nocapture && \
  printf '%s\n' '{"succeeded":true}' > "$run/reports/retained-cleanup.json"
```

Docker refuses removal of running containers or volumes still in use. A failed
purge preserves its incomplete result for the host owner to investigate.

## Spark and Fabric

The `docker-openclaw-vllm-shared` [HCL E2E scenario](#hcl-e2e-scenarios) covers several sandboxes served by one local model on the `Live / HCL` NVIDIA GPU runner.
Spark's Colossus case is described [above](#dgx-station-and-spark-on-colossus); host and runner qualification remain tracked in [#13934](https://github.com/NVIDIA/NemoClaw/issues/13934).

The SDK's `runtime_compile::an_image_pin_or_gateway_port_change_reaches_only_replaceable_processes` test owns what changing only a model's image pin reaches: its container and image, not its storage.
Storage retention and watchdog recovery have separate tests under [runtime boundaries](integration-tests.md#runtime-boundaries) and [generic models](#generic-models).

Use an immutable bundle copy for a long live run.
Rebuilding `dist` replaces development artifacts; keep the selected bundle unchanged until the operation ends.

## Bare Brev

CI / Bundle's `brev` suite runs `Live / Brev`, which provisions an ordinary Brev CPU VM rather than a NemoClaw Launchable.
Linux AMD64's jobs build the bundle and the `nemoclaw-e2e` `e2e` test executable while Live / Brev host builds the matching OpenClaw image and provisions the VM, in parallel.
Image transfer starts as soon as the image and VM are ready, overlapping any remaining bundle build.
The image-loading job verifies the archive checksum and source revision, and requires Docker to retain the built image digest after loading.
The lifecycle job waits for the bundle and loaded image, then transfers the bundle and runs the `docker-openclaw-v0-parity` [HCL E2E scenario](#hcl-e2e-scenarios) on the fresh VM.
Image compilation happens on the CI runner.
A separate cleanup job runs after success, failure, or cancellation and requires two confirmed observations that its owned VM is absent.
The check list shows bundle build, image build, preparation, image loading, lifecycle, and deletion times separately; VM deletion remains part of successful qualification.
The workflow supports two independently selectable Brev cases through the `brev-case` input:

- `openclaw-cpu` (default): provisions an AMD64 CPU VM, builds and loads `nc-fabric:openclaw`, and runs `docker-openclaw-v0-parity` against NVIDIA hosted inference (requires `BREV_API_KEY` and `NVIDIA_API_KEY`).
- `deepagents-l4`: confirms Brev catalog availability and provisions an AWS `g6.2xlarge` VM (`1× NVIDIA L4`, 8 vCPUs, 32 GiB RAM, `--min-disk 100`, `--jupyter=false`, no startup script), builds and loads `nc-fabric:deepagents` and `nc-prototype-ollama:rust-v1`, and runs `manual/docker-deepagents-ollama-l4` with managed local Ollama serving `qwen3:1.7b` (pinned digest `8f68893c685c3ddff2aa3fffce2aa60a30bb2da65ca488b61fff134a4d1730e7`) on hardware profile `l4` / `amd64`. It requires only `BREV_API_KEY` (no hosted inference API key) and records sanitized offering, region, GPU, local-model VRAM, chat-completions, and phase-timing evidence alongside the HCL reports.

Run `openclaw-cpu` on `v1` with `gh workflow run rust.yml --ref v1 -f suite=brev`, or `deepagents-l4` with `gh workflow run rust.yml --ref v1 -f suite=brev -f brev-case=deepagents-l4`.
Candidate branches in `NVIDIA/NemoClaw` can also trigger `openclaw-cpu` by pushing to `run-brev-v1-e2e/*`, or `deepagents-l4` by pushing to `run-brev-v1-e2e/l4-*`; a dispatch from any branch other than `v1` skips every job.

The reviewed Brev startup script installs the required host packages, enables Docker, and waits on a readiness sentinel before candidate transfer.
The VM must be AMD64, expose a working Docker daemon with Buildx and a Landlock kernel ABI, and have at least 80 GiB free during the initial fresh-host check.
The preparation refuses a host with a detected NemoClaw or OpenShell deployment.
The lifecycle binds the case to the candidate image digest and a fresh deployment UID, runs the scenario, and then runs `nemoclaw destroy` whether or not the scenario passed.
The workflow uploads the scenario's outcome reports, the destroy receipt, and the fresh-host checks, and verifies that the Brev VM is absent before completing.
Failures still request VM deletion; no keep-alive option is provided.
If cleanup fails, rerun the original `Delete VM` job until deletion is verified.
After successful cleanup, rerun all jobs for fresh qualification; rerunning only lifecycle qualification cannot reuse the deleted VM.
Artifact and VM identities come from their producing jobs, including the original attempt when dependent jobs are retried.
Intermediate artifacts contain the candidate bundle, test executable, and image archive with its revision and digest manifest; no credentials are included.
These artifacts expire after one day; images are not published to a registry.
Qualification transfers the inference credential through a private temporary file; the runner copy is removed after transfer, and the VM copy disappears with verified VM deletion.

## Generic Models

The `docker-openclaw-vllm-shared` [HCL E2E scenario](#hcl-e2e-scenarios) deploys a vLLM model service with bearer authentication on the `Live / HCL` NVIDIA GPU runner, and two OpenClaw agents that share it.
Each agent must reply from the local model, and destroy must retain only gateway storage, the model cache volume, and the service's credential storage.
The vLLM runtime's supervisor, memory guard, and storage reuse have their own tests; see [Run integration tests](integration-tests.md).

Retained gateway storage includes its network, so a different deployment on the same host needs a different subnet.
After intentional destroy, apply the retained configuration first.
A read-only plan cannot observe workspace resources until apply has restored the gateway.

## Hosted NVIDIA Parity

The hosted parity tests compare a reviewed, redacted v0 configuration export with separately authored v1 YAML, which the `docker-openclaw-v0-parity` and `docker-hermes-v0-parity` [HCL E2E scenarios](#hcl-e2e-scenarios) deploy with NVIDIA hosted inference.
They implement [NVIDIA/NemoClaw issue #11810](https://github.com/NVIDIA/NemoClaw/issues/11810) for OpenClaw and [issue #12019](https://github.com/NVIDIA/NemoClaw/issues/12019) for Hermes.
They do not run, patch, adopt, or migrate a v0 deployment, its workspace, conversations, credentials, or runtime state, and the SDK has no v0 translator.
The Hermes scenario does not qualify Relay, Switchyard, messaging, local inference, or custom images.

Each fixture under `crates/nemoclaw-e2e/fixtures/` holds the raw export (`v0-export.yaml`) and a `NOTICE.md` recording the producer revision and handling; the reauthored current document is the matching case in `crates/nemoclaw-e2e/cases`.
The historical exports use an `agents` list; current v1 accepts one `agent` per sandbox.
Only inside the test, the comparison replaces the single-entry list with `agent` and requires the result to equal the ordinarily parsed v1 document; any change to identity, inference, policy, or other portable intent fails.
The export records no agent image; the comparison supplies the case's image template, which CI binds to its candidate image.
Only the authored v1 document drives deployment.
To refresh a fixture, run the public v0 `nemoclaw config export` against a representative deployment, check the output for credential values, copy the redacted bytes without reshaping them, and update the case in the same change.

Run the comparisons without Docker or a credential:

```sh
cargo test -p nemoclaw-e2e --test e2e hosted_parity::
```

The scenarios install `NVIDIA_INFERENCE_API_KEY` in OpenShell and do not revoke the upstream key; never put its value in YAML, arguments, state, or repository files.
Retire the upstream NVIDIA key separately when it is no longer needed.

## SSH Engine Transport

The SDK's `ssh_live` tests are opt-in.
Set `NEMOCLAW_TEST_SSH_ENGINE` to an explicit SSH URL and `NEMOCLAW_TEST_ENGINE_ID` to an independently observed daemon ID, then run `cargo test -p nemoclaw-sdk --test integration ssh_live::ssh_observes -- --ignored`.
Run `ssh_failure` separately against rejected authentication, an untrusted host key, or an unavailable endpoint; it must report observation failure, not absence.

The `ssh_upload` test additionally requires `NEMOCLAW_TEST_SSH_CONTAINER`, the full ID of a stopped container labeled `nemoclaw.experiment=ssh-transport`.
It writes `/tmp/ssh-transfer-test` and checks the streamed archive and unchanged identity.
The caller owns fixture setup and cleanup; never target an unrelated container.

The SDK `ssh_capacity` live test exercises the fixed collector on an explicitly selected Linux ARM64 or AMD64 NVIDIA host without provisioning resources.
It checks that the collected architecture matches the selected Docker daemon's reported architecture.

## Docker Live Suite

`cargo ci live-docker` builds the images and writes the owned inputs for the dummy agent, agent interface, and Docker gateway tests below, then runs them; see [Run each layer](testing.md#running-each-layer).
To run one of them by hand, supply its inputs as its section describes.

## Dummy Agent Lifecycle

The `docker-dummy` [HCL E2E scenario](#hcl-e2e-scenarios) deploys an image derived from the [reference dummy image](agent-image-maintenance.md#qualifying-the-reference-contract-image) through a managed Docker gateway.
The dummy runs Fabric's real `fabric-agent-ctl` with NemoClaw's test adapter, so it needs no model or credentials.
Its gateway allows driver configuration, and its sandbox mounts a named volume on `/sandbox/workspace`, as [Keeping Agent Files on Mounted Volumes](../../docs/build-deploy/state.md#keeping-agent-files-on-mounted-volumes) describes; the `tests/e2e/hcl/volume` module creates the volume before the first apply and gives it to the agent image's user, UID 10001.
The agent must reply with the configured `reply` setting, and the `tests/e2e/hcl/command` module must write a marker file in the workspace as that user.
The gateway registers an external middleware that `hcl_live::case` serves on the host, beside an HTTP recorder that counts the requests it receives; the sandbox's explicit policy permits the recorder at the gateway network's host address, which the middleware binding selects, and at the default Docker bridge's gateway, which the binding excludes.
From the sandbox, a request the middleware allows must reach the recorder once, a request it denies must return 403 without reaching the recorder, a request on which the middleware returns a service error must also return 403 without reaching the recorder because the binding is `fail_closed`, and a request to the excluded address must reach the recorder without reaching the middleware.
A plan must then report no changes, and destroy must keep only the gateway's storage.
A second apply must then reuse that storage, refreshing rather than creating it again, and run the gateway in a new container; the new sandbox must read the marker from the kept volume, and the agent must reply again before a final destroy.
It requests no inference and does not qualify a production adapter.

`cargo ci live-docker` binds `cases/docker-dummy.yaml` to a fresh UID, free gateway port and subnet, a volume name with the UID, the derived image by digest, free ports for the middleware and recorder, and the default bridge's gateway address, then runs `hcl_live::case` with `NEMOCLAW_HCL_DOCUMENT` naming the bound copy.
After the suite, it removes every resource labeled with the document's UID, which includes the volume, and the gateway's sandbox objects; when the tests pass, it fails if OpenShell left a sandbox object.
To run the scenario by hand, bind the template the same way and follow [HCL E2E Scenarios](#hcl-e2e-scenarios) with `NEMOCLAW_HCL_CASE=docker-dummy` and `NEMOCLAW_HCL_DOCUMENT=/absolute/path/to/bound.yaml`.

## Agent Interfaces

The `docker-openclaw-hermes-interfaces` [HCL E2E scenario](#hcl-e2e-scenarios) deploys OpenClaw's Control UI and Hermes's API server, dashboard, and terminal interface through one managed Docker gateway, and reaches them as [Reaching an Agent Interface](../../docs/agents-inference/interfaces.md#reaching-an-agent-interface) describes.
`cargo ci live-docker` runs it: it installs the pinned OpenShell CLI by checksum, binds the case to a fresh UID, gateway port and subnet, stub address, and the run's OpenClaw and Hermes images, and passes a fresh model key as `NEMOCLAW_TEST_INTERFACES_MODEL_KEY` and `TF_VAR_model_key`.
Before apply, the `tests/e2e/hcl/model` module runs a stub model with the bundled Docker provider: the pinned `nginx-unprivileged` image that the development issuer runs, on the host network at the port the case's `model` provider names.
It lists one model and answers every OpenAI chat completion, and every Anthropic Messages request at `/anthropic/v1/messages`, as Anthropic-compatible gateways serve them, or at `/custom/v1/messages`, with the same reply, streamed when the request asks.
It refuses a Messages request without that key in `x-api-key`, where Anthropic's API takes it, and any other request without it as a bearer credential.
Each skill's description is a marker, and the reply ends with the name of each skill whose marker the request holds.
The `tests/e2e/hcl/volume` module also creates the workspace, artifacts, and two skills volumes for each of the `claw` and `hermes` sandboxes, named for the run's UID, and writes their skills, owned by the agent image's user.
Each of those agents' `skills.directories` lists a writable folder of skills on one volume and one skill on another, and refuses duplicate names, as [Skills on a Mounted Volume](../../docs/agents-inference/agents.md#skills-on-a-mounted-volume) describes; OpenClaw's skill volume is read-only and Hermes's writable, OpenClaw's folder holds two skills and a file that isn't one, and Hermes's folder is empty.
A third sandbox, `hermes-messages`, runs a second Hermes agent without skills, whose route reaches the same stub through an `anthropic` provider at `/custom/v1`: Hermes itself treats an `anthropic` endpoint as Anthropic's only for an Anthropic, Claude, or Azure host or a path ending in `/anthropic` or `/anthropic/v1`, so its answers show that Fabric configures Hermes to call the endpoint whatever its path.
Apply must start the three agents, and report each interface's port, sign-in, and token file.
A harness offers the model the skills it finds, so each reply below must name the skills on that agent's volumes: `notes` for Hermes, and `digest`, `review`, and `translate` for OpenClaw.
Whether the agent loads and follows a skill is not checked live; Fabric's tests check what each harness loads.
The `tests/e2e/hcl/interface` module then runs `hcl_live::interface` once per request: it reads the reported token with `openshell sandbox exec`, forwards the port with `openshell forward service`, and sends one request with the token as a Bearer credential.
Hermes's dashboard has no token file, so for a request that needs its session token, the probe first loads the page and reads the token from it, as a browser does.
OpenClaw's Control UI page must load and its configuration endpoint must accept the token; Hermes's API server must list its models and answer a chat completion with the stub's reply and its skill, which also shows that NemoClaw sent the configured key; the second Hermes agent's API server must answer a chat completion with the stub's reply alone, which shows that Hermes called the Messages API with the key in `x-api-key`, where the `anthropic` provider places it; Hermes's dashboard page must load with its session token, and with that token the dashboard's skill editor must open `notes` exactly as its volume holds it, at the volume's path.
Hermes's browser chat must answer as well: the probe connects to the dashboard's `/api/pty` WebSocket with the page's session token and origin, `http://127.0.0.1:PORT`, waits for the terminal UI behind it to draw and settle, types a prompt that holds a marker, then Enter on its own, and the screen must show the stub's reply naming the marker and `notes`.
The marker shows that this turn's prompt reached the model.
The chat runs its terminal UI in a pseudo-terminal, which needs the read-write `/dev/pts` that the Hermes image's default policy grants.
Hermes refuses a bad session token with close code 4401 and an untrusted host or origin with 4403, before it accepts the socket, so the probe sees HTTP 403 at the upgrade and reports both causes.
NemoClaw reports where a token is and never reads it, so each token that the probe reads from a token file must be in neither the deployment's state directory nor apply's JSON output.
Reports hold status codes, how a chat's connection ended early, and where a token appeared; tokens, response bodies, and the chat's screen stay in the run's private `work` directory.
The `tests/e2e/hcl/terminal` module then runs `hcl_live::terminal`, which opens OpenClaw's terminal UI as [OpenClaw's Terminal UI](../../docs/agents-inference/interfaces.md#openclaws-terminal-ui) describes: it reads the dashboard's token with `openshell sandbox exec`, runs `openshell sandbox exec --tty -- openclaw tui --url ws://127.0.0.1:18789 --token TOKEN` in a pseudo-terminal, waits for the `connected | idle` status, and types a prompt, then Enter on its own, because a terminal UI reads a prompt and Enter that arrive together as a paste.
The stub's reply, naming OpenClaw's skills, must appear, and the command must exit 0 after Ctrl-D.
The same module opens Hermes's terminal UI with the command apply reports for its `terminal` interface, which Fabric marks experimental and which shares the dashboard's port and backend process: Fabric's attach helper reads the backend's token itself, so the probe substitutes none.
It waits for the status line's `ready`, which Hermes shows once the agent has started, types a prompt that holds the stub's `tui` marker, and expects the stub's reply naming `notes` and `tui`, which shows that the reply answers this prompt; the command must exit 0 after Ctrl-D.
Fabric's CI covers the attach helper's refusals, its file modes, and turns over the backend's JSON-RPC (`tests/adapters/test_hermes_terminal.py` and `tests/adapters/test_hermes_interfaces.py` at the pinned revision); [NVIDIA/NeMo-Fabric#656](https://github.com/NVIDIA/NeMo-Fabric/issues/656) tracks the terminal interface's stability criteria.
The report holds those results and the exit status; the screen output and the token stay in `work`.
Then the `tests/e2e/hcl/command` module runs three commands in each of the `claw` and `hermes` sandboxes: one writes a marker file in `/sandbox/workspace`, the workspace that the SDK's Fabric configuration sets, and reads it back as the agent image's user, UID 10001; one lists the environment, which must include the variable that the sandbox reads the model registration's key from, `NEMOCLAW_INFERENCE_MODEL_..._KEY`, but not the run's model key; and one creates a file in each of the sandbox's writable skill volumes, which each must accept.
One more command in OpenClaw's sandbox checks its network policy with `python3`, which the images have instead of curl.
Each sandbox's managed inference grant already gives the image's executables, `python3` among them, the model's `/v1/**` paths, so only OpenClaw's document also grants `python3` the stub's `/health`.
A request there must get the stub's 401, which shows that it reached the stub; without the grant, OpenShell's proxy answers 403.
The stub's reply does not establish inference; `docker-openclaw-v0-parity` covers hosted inference.

Rejected interfaces, refused tokens, a killed interface process, refused connections, and refused writes are not checked live; these tests cover them:

- The SDK's `crates/nemoclaw-sdk/tests/fabric_compatibility.rs`, such as `planning_rejects_interfaces_and_fields_the_adapter_does_not_declare` and `a_rejected_interface_value_is_not_echoed`, covers interfaces and settings an adapter doesn't declare or its schema refuses.
- NeMo Fabric's `tests/adapters/test_hermes_interfaces.py`, at the pinned revision: `test_hermes_serves_api_and_dashboard_with_the_configured_model` checks that Hermes's API server refuses a request without its token with 401, `test_terminal_backend_authentication_and_cleanup` that the terminal backend refuses a wrong token, and `test_sdk_invocation_preserves_native_runtime_health` that the runtime stays healthy after Hermes's API server process is killed.
- The SDK's `multiple_providers::a_sandbox_attaches_the_union_of_selected_providers_with_bound_credentials` checks that a sandbox's policy holds one rule for each inference provider its agent uses and no other, and `compile::sandboxes_pass_driver_configuration_through` that a sandbox's driver configuration, with a read-only mount, reaches OpenShell unchanged. OpenShell refuses a connection that no rule allows, and Docker refuses a write to a read-only mount.

Hermes and OpenClaw own their token checks, such as `/api/pty`'s 4401, so NemoClaw doesn't test them again.
OpenClaw's Control UI chat is not checked live either: NemoClaw has no client for OpenClaw's Gateway protocol, and [NVIDIA/NeMo-Fabric#655](https://github.com/NVIDIA/NeMo-Fabric/issues/655) runs OpenClaw's native interface tests, Control UI chat among them, in Fabric's CI.
[NVIDIA/NeMo-Fabric#656](https://github.com/NVIDIA/NeMo-Fabric/issues/656) tracks Fabric's own test of Hermes's browser chat through the real `/api/pty`.

Next, one change to the `instructions` of the `claw` and `hermes` agents, which the `tests/e2e/hcl/cli` module applies as a copy of the case's document, replaces both their sandboxes; a changed agent replaces its sandbox.
Before the change, the `command` module also writes a marker in each sandbox's artifacts volume and reads the SHA-256 of each supplied skill; the `tests/e2e/hcl/verifier` module invokes each agent through Fabric, and the answer must come from the runtime that state records.
A plan must then report no changes.
After the change, the state must record a new sandbox and runtime for each changed agent, each such agent must name its new sandbox, and the sandbox and runtime of `hermes-messages`, whose agent didn't change, must be as they were.
The stub also names a marker in the changed instructions, so each changed agent's reply through Fabric must name the instructions with its skills, and `hermes-messages` must still answer through Fabric with the stub's reply alone; Hermes's API server must answer the same way through the port and token file that the change's apply reports, and its dashboard must open `notes` again; OpenClaw's Control UI must accept its newly reported token.
In each new sandbox, the workspace and artifacts markers and the skills' hashes must be as before, and for Hermes, its kept native home, `/sandbox/artifacts/.fabric/state/nvidia.fabric.hermes/hermes`, must still hold the request that its first runtime answered and the prompt typed in its terminal UI, which shows that the terminal UI's turn ran on the runtime's Hermes home.
`openshell sandbox list --ids` must list each new sandbox and not the old one, whose runtime ran in it.
`tofu test` removes the caller's volumes after the case; `docker-dummy` checks that destroy keeps a caller's volume.
Conversation continuity after a replacement is out of scope ([#14495](https://github.com/NVIDIA/NemoClaw/issues/14495)), and Fabric's [Hermes E2E test](https://github.com/NVIDIA/NeMo-Fabric/blob/d7416dba6d6e2c85b25a8b5da8144ab4e22396bc/tests/e2e/test_hermes_e2e.py#L450), not this case, checks that the next runtime loads a skill Hermes created with its own tools ([#14289](https://github.com/NVIDIA/NemoClaw/issues/14289)).
The SDK, contract, and integration suites own the rest: which changes replace a sandbox, plan and apply agreement, the order in which the old runtime stops and the new one starts, and an unchanged apply after a replacement ([#14290](https://github.com/NVIDIA/NemoClaw/issues/14290)).

## Docker Gateway Isolation

The provider's `pinned_docker_gateways_reach_ready_without_interfering_with_other_sandboxes` test runs two managed Docker gateways against the SDK's pinned OpenShell images on a native Linux host.
Prepare two owned deployment documents with distinct fresh UUIDs, unused loopback ports, and unused private `/24` subnets on the same local Docker engine.
Both documents must select managed gateways, Docker sandboxes, external inference, and no managed services.
The test refuses existing gateway containers, initializers, volumes, or networks at either identity.

The engine must already contain the gateway, supervisor, and sandbox runtime images from [versions.json](../../versions.json), plus the immutable sandbox image selected below.
That sandbox image must provide `/bin/sh`, `/bin/sleep`, and `/bin/cat`, and permit a file under `/tmp` through OpenShell's default policy.
The test uses the documents' gateway settings and creates its own `isolation-check` sandbox in each gateway's default workspace.
It attaches no inference providers and requests no model response.

Successful completion removes both owned sandboxes and gateway processes, but retains gateway storage, including signing and encryption keys, plus its initializer and bridge.
The test calls the provider and SDK directly and creates no OpenTofu state directory.
Keep the input documents to identify the retained resources.
Another run requires fresh deployment UUIDs, ports, and subnets; the test refuses the previous run's retained resources.
After a successful run, remove each document's `gateway storage` objects with [Removing Retained Resources](../../docs/build-deploy/usage.md#removing-retained-resources), using its UID; the test has no state directory, so skip the steps that use one.

From the repository root, with absolute document paths and the local sandbox image's actual digest:

```sh
NEMOCLAW_TEST_GATEWAY_DOCUMENT=/absolute/path/to/first-owned-deployment.yaml \
NEMOCLAW_TEST_SECOND_GATEWAY_DOCUMENT=/absolute/path/to/second-owned-deployment.yaml \
NEMOCLAW_TEST_GATEWAY_SANDBOX_IMAGE=repository@sha256:REPLACE_WITH_LOCAL_IMAGE_DIGEST \
  cargo test -p nemoclaw-provider --test integration \
    managed_gateway_live::pinned_docker_gateways_reach_ready_without_interfering_with_other_sandboxes -- --ignored --exact --nocapture
```

Both sandboxes must reach Ready and execute commands through the real supervisor callback.
Starting and restarting the second gateway must preserve the first sandbox's identity, readiness, and test file.
Failures also retain resources for diagnosis; the test prints the owned gateway names and endpoints.
Inspect those resources with the original documents before choosing cleanup or a separate fresh run; rerunning the same inputs is refused.
The [`docker-dummy` scenario](#dummy-agent-lifecycle) qualifies the bundled OpenTofu path, including a redeploy on retained storage.
This test does not qualify imported provider profiles, Fabric readiness, or agent replies.

## Provider Profile Revisions

The provider's `profile_revision::imported_profile_revisions_survive_repeated_reads_and_gateway_restart` test requires one fresh owned managed Docker deployment document and the pinned local images described under [gateway isolation](#docker-gateway-isolation).
Use a sandbox image that also provides `/usr/local/bin/python3` and `/usr/local/bin/node`, which the imported inference profiles authorize.
The test creates its own workspace, five provider profiles and registrations, and a `/bin/sleep` sandbox.
It covers authenticated OpenAI and Anthropic profiles, an unauthenticated OpenAI profile, and Brave and Tavily search profiles.

The test uses synthetic credentials held in memory and registered with its gateway; it makes no inference or search requests.
To read the sandbox-only provider environment RPC, it reads that sandbox's issued token from its own gateway container into memory without logging or writing a copy.
A successful run deletes the sandbox, provider registrations, profiles, and gateway process, retaining the workspace, gateway storage, initializer, and bridge.
Retained gateway storage contains signing and encryption keys.
The test creates no OpenTofu state; keep the input document to identify its resources, and use fresh inputs for another run.
Failures retain resources for diagnosis; inspect only the printed owned gateway and its sandbox before cleanup.
After a successful run, remove the document's `gateway storage` objects with [Removing Retained Resources](../../docs/build-deploy/usage.md#removing-retained-resources), using its UID; the test has no state directory, so skip the steps that use one.

From the repository root, with an absolute document path and the local sandbox image's actual digest:

```sh
NEMOCLAW_TEST_GATEWAY_DOCUMENT=/absolute/path/to/owned-deployment.yaml \
NEMOCLAW_TEST_GATEWAY_SANDBOX_IMAGE=repository@sha256:REPLACE_WITH_LOCAL_IMAGE_DIGEST \
  cargo test -p nemoclaw-provider --test integration \
    managed_gateway_live::profile_revision::imported_profile_revisions_survive_repeated_reads_and_gateway_restart -- --ignored --exact --nocapture
```

The sandbox must reach Ready with all five providers attached.
All 64 environment reads before restart and all 64 afterward must return the same revision.
Unchanged profile reconciliation must preserve identities, and the sandbox must retain its identity and Ready phase after the gateway restarts.
This test qualifies profile stability and observation against the pinned gateway; it does not run a Fabric adapter or request an agent reply.
