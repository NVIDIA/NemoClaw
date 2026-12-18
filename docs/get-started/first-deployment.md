<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Deploying Your First Agent

Deploy one OpenClaw or Hermes agent with the v0.1.0 CLI, the release's agent image, a local Docker engine, and a hosted or local model endpoint.
Onboarding writes the deployment YAML, so you build nothing from source and edit the YAML only in the cases this page names.
You finish when the agent returns a greeting, then remove the resources the tutorial created.
The procedure starts containers and sends a request that can incur inference charges.

If you already run a gateway and model endpoint, [use those services](#using-an-existing-gateway-and-inference-endpoint).
To build the CLI and agent image yourself, [deploy Hermes from a checkout](from-source.md) on Apple silicon or WSL2.
For context before deploying, read the [Agent Configs overview](../about/overview.md) or [repository README](../../README.md).

## Checking What You Need

Confirm each item before you start. A missing one stops the tutorial partway through.

| Requirement | Details |
|---|---|
| A shell | Linux or Apple silicon macOS with `curl` and `jq`. On Windows, [prepare Ubuntu under WSL2](prerequisites.md#preparing-windows-with-wsl2) and run every command there. |
| A running Docker engine | Docker Engine on Linux or inside WSL2, or [Docker Desktop](https://docs.docker.com/desktop/) on Apple silicon. The tutorial's gateway and sandbox run on it. |
| Access to GitHub | Onboarding reads the release's image pins from GitHub. The release images are public, and apply pulls the one onboarding selects. |
| A model endpoint | A hosted provider, such as NVIDIA Endpoints or OpenRouter, or a server with an OpenAI-compatible API that the sandbox can reach. |
| An API key, if the endpoint requires one | For example, an [NVIDIA Endpoints key](https://build.nvidia.com/settings/api-keys) or an [OpenRouter key](https://openrouter.ai/workspaces/default/keys). |
| For Hermes, enough model context | Hermes requires a context window of at least 64,000 tokens. Refer to [sizing the context for Hermes](../agents-inference/inference.md#sizing-the-context-for-hermes). |

## Preparing the Tools and Services

1. [Install the v0.1.0 CLI bundle](install.md).
   Complete the shared download-verification preparation and only the installation procedure for your platform, then return here to verify the CLI version.
   In WSL2, use the [Linux archive](install.md?language=linux#installing-on-linux-or-macos) in Ubuntu, not the native Windows installer.
   The Linux and macOS bundles include OpenShell. A local Docker deployment needs no standalone client.
2. Verify the version.

   ```sh
   nemoclaw --version
   ```

3. Check access to the Docker engine with the command for your platform. Expect both a Docker client and server.

   On Apple silicon macOS with Docker Desktop:

   ```sh
   docker --host "$(docker context inspect desktop-linux --format '{{.Endpoints.docker.Host}}')" version
   ```

   On Linux or inside Ubuntu on Windows using WSL2:

   ```sh
   docker --host unix:///var/run/docker.sock version
   ```

4. Create a new private working directory and change to it in the same shell.

   ```sh
   deployment_dir=$(mktemp -d "$HOME/nemoclaw-first.XXXXXXXX") &&
     cd "$deployment_dir"
   ```

   Run the rest of the tutorial from this directory. Stop if either command fails.

## Writing and Launching the Deployment With Onboarding

Onboarding asks questions, saves YAML, previews the plan, and asks before applying.
To save the YAML first and run `plan` and `apply` separately as shown below, pass `--write-only` (or decline the launch prompt after previewing).

1. Start onboarding.

   ```sh
   nemoclaw onboard --output deployment.yaml
   ```

2. Select **OpenClaw** or **Hermes** as the harness.
   Onboarding selects the image that the CLI's release publishes for that harness and names it on the next screen.
3. Enter a name for the deployment.
4. Select **Docker** as the gateway target. Onboarding creates a managed gateway on it.
5. Choose the inference provider for your endpoint.

   | Endpoint | Choice | Credential variable |
   |---|---|---|
   | NVIDIA Endpoints | **NVIDIA Endpoints** | `NVIDIA_API_KEY` |
   | OpenRouter | **OpenRouter** | `OPENROUTER_API_KEY` |
   | A local server or another hosted OpenAI-compatible API | **Other OpenAI-compatible endpoint**, then enter its base URL. | `COMPATIBLE_API_KEY` |

   A local server's URL must be reachable from the sandbox, so a loopback address such as `localhost` does not work.
   Prefer HTTPS when the endpoint takes a key. Refer to [preparing an external endpoint](../agents-inference/inference.md#preparing-an-external-endpoint).
6. Choose a model that the endpoint serves. For Hermes, choose one with a context window of at least 64,000 tokens.
7. If onboarding asks for the Docker engine, select the one you checked. When only one Docker engine answers on this machine, onboarding selects it without asking.
8. On the review screen, confirm the harness, image, engine, provider, and model.
   The image must match the full **Reference** for your harness, `openclaw` or `hermes`, in the **Images** table of the [v0.1.0 release notes](https://github.com/NVIDIA/NemoClaw/releases/tag/v0.1.0), including its `@sha256:` digest.
   Press **Tab** to inspect the YAML, then **Enter** to save.

If onboarding asks for a sandbox image instead of selecting one, it could not use the release's image pins, for example because GitHub was unreachable.
Choose the image that matches the release **Reference**, or enter it if onboarding lists no images.
If onboarding lists only other images, choose any one, and after saving replace the value of `spec.sandboxes.assistant.image.ref` in `deployment.yaml` with the release reference, keeping the full `@sha256:` digest.

The YAML names the credential variable, not its value.
Supply the key through a protected environment facility, or enter it at the hidden prompt during interactive apply.
Onboarding always names `COMPATIBLE_API_KEY` for an OpenAI-compatible endpoint; if your server does not check keys, supply any non-empty value.
For more about each question and review check, refer to [Authoring Deployment YAML With Onboarding](onboard.md).

## Planning and Applying

Plan previews resource changes without invoking inference or pulling images.
Apply computes its own checked plan, starts the runtime, and installs any inference credential in OpenShell for routing.
Keep credential values out of YAML and shell history.

### Previewing the Deployment

Use a new state directory for this deployment.

1. Generate a preview.

   ```sh
   nemoclaw plan -o json --progress off --state-dir .nemoclaw-first deployment.yaml
   ```

2. Check the exit status immediately after the plan command, before running another command.

   ```sh
   echo $?
   ```

   Expect `0`.
   If the result is nonzero, the preview failed; stop before reviewing or applying it.
   If the first plan failed because the Docker gateway port is occupied or the subnet overlaps, set the target's `port` to a free port or its `networkCIDR` to a non-overlapping private `/24` under `spec.gateway.target.docker`, depending on the error, then rerun the preview.
   If a port conflict occurs after a successful plan, [free the bound port instead of changing it](../build-deploy/usage.md#recovering-an-interrupted-operation).
   For other errors, see [deployment troubleshooting](../observability/troubleshooting.md#identifying-the-failure).

### Reviewing the Plan

A zero exit status does not mean the preview is complete.

1. Review the planned changes. Stop if any change is unexpected.
2. Check the `complete` field.
3. Review `deferred` checks separately from `unverified` advisories. Advisories alone do not make the plan incomplete.
   Proceed only if every remaining deferral is expected to resolve during apply.
   For example, an initial plan can be incomplete if apply must start a fresh gateway, prompt for a missing inference key, or pull an image absent from the engine.
   Stop for unexplained deferrals or prerequisites that apply cannot resolve.
   Generate a new preview after any YAML edit.

### Applying the Reviewed Configuration

Apply only the YAML you reviewed.

1. Apply the reviewed YAML with the same state directory. The command saves the result to `apply.json`.

   ```sh
   nemoclaw apply -o json --progress off --state-dir .nemoclaw-first deployment.yaml > apply.json
   ```

2. Check the exit status immediately after apply.

   ```sh
   echo $?
   ```

   Expect `0`.
   On failure, stop and keep the YAML, bundle, and entire state directory for [recovery](../build-deploy/usage.md#recovering-an-interrupted-operation).
3. Verify that `apply.json` reports `"outcome": "succeeded"`. Stop if it does not. This result confirms deployment, not inference.

## Sending a Verification Request

This request can incur inference charges and add to the agent's conversation history.

For local Docker and plaintext or mutual TLS gateways, the bundled client uses the saved deployment selection.
If you configured an [existing gateway](#using-an-existing-gateway-and-inference-endpoint) with OIDC or bearer-token authentication, complete the corresponding agent-access handoff first.

1. Read the agent name and runtime ID for the sandbox `assistant` from the successful apply result.
   If you named the sandbox differently in onboarding, substitute that name here and in the next command.
   If either lookup fails, stop and inspect [runtime diagnostics](../observability/troubleshooting.md#inference-and-agent-readiness).

   ```sh
   AGENT=$(jq -er '.agents.assistant.agent | strings | select(length > 0)' apply.json) &&
     RUNTIME_ID=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' apply.json)
   ```

2. Send one JSON prompt through Fabric inside the sandbox.
   If you prepared a standalone client, replace `nemoclaw osh --state-dir .nemoclaw-first --` with `openshell` or its absolute path.
   The command saves the Fabric result to a private file without overwriting any earlier result.

   ```sh
   (umask 077; set -C
   nemoclaw osh --state-dir .nemoclaw-first -- sandbox exec -n assistant --no-tty -- fabric-agent-ctl invoke --agent "$AGENT" --runtime-id "$RUNTIME_ID" --input - > reply.json <<'JSON'
   "Reply with a short greeting."
   JSON
   )
   ```

3. Check the command's exit status immediately after it returns.

   ```sh
   echo $?
   ```

   Expect `0`.
   Stop on failure and consult [native diagnostics](../observability/troubleshooting.md#reading-native-service-logs).
   A nonzero result can also mean `reply.json` already exists from an earlier run; the command never overwrites it.
4. Check both Fabric statuses. Expect `true`: the outer `status` and the agent's `result.status` must both be `succeeded`.

   ```sh
   jq -e '.status == "succeeded" and .result.status == "succeeded"' reply.json
   ```

   If the check fails, stop and consult [native diagnostics](../observability/troubleshooting.md#reading-native-service-logs).
   Do not replay an invocation with unknown effects.
   For a rejected key, refer to [diagnosing an authentication failure](../agents-inference/agents.md#diagnosing-an-authentication-failure).
5. Read the agent's reply without printing the rest of the Fabric result.

   ```sh
   jq -er '.result.output.response | strings | select(length > 0)' reply.json
   ```

   Expect a short greeting. If it is missing or unexpected, stop and consult [inference and agent readiness](../observability/troubleshooting.md#inference-and-agent-readiness).
   If Hermes reports that the model's context window is too small, choose a model or server setting with at least 64,000 tokens.
   This verifies the request for the selected endpoint and model, not general compatibility.

To keep chatting with Hermes, enable its [terminal UI](../agents-inference/interfaces.md#hermess-terminal-ui) or [browser chat](../agents-inference/interfaces.md#hermess-browser-chat) before removing the deployment.
Use sandbox `assistant` and state directory `.nemoclaw-first` in place of that guide's example names.

## Previewing and Removing the Deployment

Destroy does not prompt.
It removes the deployment's sandbox, workspace, and owned provider registrations and profiles.
It also removes a gateway created by the deployment.
The sandbox's writable files and conversation history are lost.
Externally managed services, images, and local deployment state remain.

### Previewing Cleanup

If the external gateway configuration references a credential or TLS files, set the corresponding environment variables before previewing cleanup. Use an unexpired credential. Neither preview nor destroy prompts for these values.

1. Preserve any agent files or conversations you need.
2. Preview removal with the original bundle and state directory.

   ```sh
   nemoclaw plan --destroy -o json --state-dir .nemoclaw-first
   ```

3. Check the preview's exit status immediately after it returns.

   ```sh
   echo $?
   ```

   Expect `0`.
   On failure, stop, keep the state directory, and consult [deployment troubleshooting](../observability/troubleshooting.md#identifying-the-failure).
4. Verify that the preview reports `"complete": true`.
   If it is incomplete, stop and resolve the reported blockers before continuing.
5. Review the planned removals and any retained resources.

### Removing the Reviewed Deployment

Start a new destroy only after a successful, complete preview.

1. Destroy the deployment only if you accept the listed removals.

   ```sh
   nemoclaw destroy --state-dir .nemoclaw-first
   ```

2. Check the destroy result.
   If it fails, keep the entire state directory and follow the [teardown recovery guidance](../observability/troubleshooting.md#identifying-the-failure).

### Handling Retained Resources and Credentials

After destroy succeeds, decide whether to keep the remaining resources and local state.

1. Review [retention and explicit cleanup](../build-deploy/usage.md#removing-retained-resources) before deleting local state.
2. Clear any caller-owned credential variables that you no longer need.
   This does not revoke the upstream credentials.


## Using an Existing Gateway and Inference Endpoint

Use this configuration in place of onboarding with local Docker. It deploys OpenClaw. You need permission to create a workspace and sandbox on the existing gateway.
If you don't have a gateway, [start one with Docker Compose](#starting-a-gateway-with-docker-compose) first.

### Starting a Gateway With Docker Compose

Without an existing gateway, you can run one on the Linux host that runs the sandbox with OpenShell's [Docker Compose setup](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/how-it-works/gateways/container-deployment.mdx#docker-compose) at the pinned revision.
Don't use that page's Quick Start, which doesn't work with the pinned supervisor image.

1. Use the Compose files from the [pinned revision](https://github.com/ai-openshell/openshell/tree/2b9b535669d7348d109ca3193a8114eb30d53435/deploy/docker), not from `main`.
2. Replace the files' `latest` images with the `gateway`, `supervisor`, and `sandboxRuntime` digests from the release's [`version-pins.json`](../reference/compatibility.md#using-one-release-together).
3. After `docker compose up -d`, check the gateway with the bundle's OpenShell client.

   ```sh
   OPENSHELL_GATEWAY_ENDPOINT=http://127.0.0.1:8080 "$(dirname "$(command -v nemoclaw)")/../libexec/openshell" status
   ```

   Expect `Status: Connected` and the `components.gateway.version` from the same file.
   The gateway can take several seconds to accept connections.
   Don't check the published health port: the Compose configuration binds the health server inside the container, so the host can't reach it.
4. Use `http://127.0.0.1:8080` as the gateway endpoint in the following sections.

You own this gateway: NemoClaw's destroy leaves it running.
To remove it, destroy every deployment that uses it, then run `docker compose down` and delete the data directory that the Compose file mounts.

### Checking Service Compatibility

Check the gateway and inference endpoint before editing the deployment example.

1. Complete [Preparing the Tools and Services](#preparing-the-tools-and-services).
2. Obtain the gateway endpoint and credentials from its operator.
3. Verify that the gateway reports the OpenShell version pinned as `components.gateway.version` in the release's [`version-pins.json`](../reference/compatibility.md#using-one-release-together).
4. Confirm the gateway's compute driver. This example supports Docker or Podman; your YAML target must match the reported driver.
5. Verify that the inference endpoint is reachable from OpenShell and supports the chosen [request API](../agents-inference/inference.md#choosing-the-request-api).

### Configuring the External Deployment

Use the service settings you verified to prepare the external example.

1. Download the [tagged external gateway example](https://github.com/NVIDIA/NemoClaw/blob/v0.1.0/examples/agents/openclaw.yaml).

   ```sh
   curl -fL https://raw.githubusercontent.com/NVIDIA/NemoClaw/v0.1.0/examples/agents/openclaw.yaml -o deployment.yaml
   ```

2. Generate a fresh deployment UUID with `uuidgen`.
3. Edit `deployment.yaml` for your services. Keep the `external` gateway mode, `local` provider key, and `assistant` sandbox key.

   | YAML Path | Value |
   |---|---|
   | `metadata.uid` | The new UUID. Keep it for the lifetime of the deployment. |
   | `metadata.name` | A label for this deployment. |
   | `spec.gateway.endpoint` | The existing gateway's client-reachable endpoint. |
   | `spec.gateway.target.docker.engine` | The engine that runs the gateway's sandboxes. For Podman, replace `target.docker` with `target.podman` and name that engine. |
   | `spec.inferenceProviders.local.endpoint` | The inference base URL reachable from OpenShell, not just from your client. |
   | `spec.inferenceProviders.local.provider` and `.api` | The endpoint's provider and request API. The example uses `openai` with `openai-responses`. |
   | `spec.sandboxes.assistant.image.ref` | Copy the full `NAME@sha256:DIGEST` from the `openclaw` row in the **Images** table of the [v0.1.0 release notes](https://github.com/NVIDIA/NemoClaw/releases/tag/v0.1.0). |
   | `spec.sandboxes.assistant.agent.inference.routes[0].overrides.model` | The exact model ID the endpoint serves. |
   | `spec.sandboxes.assistant.agent.inference.routes[0].overrides.maxTokens` | A limit the model supports. You can omit this override. |

4. Confirm that the sandbox engine can pull the release-pinned image digest.
5. If the gateway requires authentication, [configure gateway credential or TLS references](../build-deploy/usage.md#supplying-credential-references). For OIDC, include the [operator-provided login settings](../reference/cli.md#logging-in-to-an-oidc-gateway).
6. For a credentialed HTTPS inference endpoint, add this reference under `spec.inferenceProviders.local`.

    ```yaml
    credential:
      env: INFERENCE_API_KEY
    ```

7. Supply the referenced values through a protected environment facility.
8. Follow [Planning and Applying](#planning-and-applying) with the external example.

### Preparing Agent Access on an Existing Gateway

For plaintext or mutual TLS (mTLS), the bundled client needs no separate setup. For other gateways, complete the matching procedure before sending a request.

For external OpenID Connect (OIDC), the JSON apply result contains the registration arguments. The text equivalent is the `Register once:` command.

1. Display the registration command.

   ```sh
   jq -er '.connection.openshellRegistration | select(type == "array" and length > 0) | ["nemoclaw", "osh", "--state-dir", ".nemoclaw-first", "--"] + . | @sh' apply.json
   ```

   If the command is absent, stop and check the [OIDC configuration](../reference/cli.md#logging-in-to-an-oidc-gateway).
2. Run the displayed command to [register and sign in](../reference/cli.md#logging-in-to-an-oidc-gateway). OpenShell stores and renews the sign-in tokens.

For bearer tokens without OIDC settings, the bundle does not handle interactive agent access:

1. [Prepare a standalone OpenShell CLI](prerequisites.md#preparing-the-standalone-openshell-cli).
2. [Select the gateway and workspace](../agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways) using `connection.gatewayEndpoint` and `connection.workspace` in `apply.json`.

After any required setup, return to the shared walkthrough:

1. Follow [Sending a Verification Request](#sending-a-verification-request).
2. Follow [Previewing and Removing the Deployment](#previewing-and-removing-the-deployment) when you are done. Teardown leaves the external gateway and inference endpoint intact.

## Next Steps

Choose a [shipped example](../../examples/README.md) to try another deployment feature, or explore [community recipes](https://github.com/NVIDIA/nemoclaw-community) for use cases that combine agents, skills, and supporting services.
The [NV Tech Assistant recipe](https://github.com/NVIDIA/nemoclaw-community/tree/main/examples/recipes/nvidia/nv-tech-assistant-agent-configs) is one Agent Configs example; check its version, credential, and setup requirements before running it.

For your own deployment, [author deployment YAML](onboard.md) or choose another [inference setup](../agents-inference/inference.md). For an existing deployment, use the [operation and recovery guide](../build-deploy/usage.md#updates-and-recovery).
