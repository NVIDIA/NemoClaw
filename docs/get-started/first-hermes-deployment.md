<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Deploying Your First Hermes Agent

Deploy one Hermes agent with the v0.1.0 CLI, the release's Hermes image, a local Docker engine, and a hosted or local model endpoint.
Onboarding writes the deployment YAML, so you do not edit it by hand or build anything from source.
You finish when Hermes returns `READY`, then remove the resources the tutorial created.
The procedure starts containers and sends a request that can incur inference charges.

To deploy OpenClaw instead, follow [Deploying Your First OpenClaw Agent](first-deployment.md).
To build the CLI and Hermes image yourself, follow [Onboarding From Source](from-source.md).

## Checking What You Need

Confirm each item before you start. A missing one stops the tutorial partway through.

| Requirement | Details |
|---|---|
| A shell | Linux or Apple silicon macOS with `curl` and `jq`. On Windows, [prepare Ubuntu under WSL2](prerequisites.md#preparing-windows-with-wsl2) and run every command there. |
| The v0.1.0 CLI | [Install the release bundle](install.md). Its download verification needs the GitHub CLI. In WSL2, use the [Linux archive](install.md?language=linux#installing-on-linux-or-macos). |
| Access to GitHub and the image registry | Onboarding reads the release's image pins from GitHub, and apply pulls the Hermes image. If the registry requires authentication, [sign in with Docker](https://docs.docker.com/reference/cli/docker/login/) first. |
| A running Docker engine | Docker Engine on Linux or inside WSL2, or [Docker Desktop](https://docs.docker.com/desktop/) on Apple silicon. The tutorial's gateway and sandbox run on it. |
| A model endpoint | A hosted provider, such as NVIDIA Endpoints or OpenRouter, or a server with an OpenAI-compatible API that the sandbox can reach. |
| Enough model context | Hermes requires a context window of at least 64,000 tokens. Refer to [sizing the context for Hermes](../agents-inference/inference.md#sizing-the-context-for-hermes). |
| An API key, if the endpoint requires one | For example, an [NVIDIA Endpoints key](https://build.nvidia.com/settings/api-keys) or an [OpenRouter key](https://openrouter.ai/workspaces/default/keys). |

## Preparing the Working Directory

1. Verify the CLI version.

   ```sh
   nemoclaw --version
   ```

2. Check access to the Docker engine with the command for your platform. Expect both a Docker client and server.

   On Apple silicon macOS with Docker Desktop:

   ```sh
   docker --host "$(docker context inspect desktop-linux --format '{{.Endpoints.docker.Host}}')" version
   ```

   On Linux or inside Ubuntu on Windows using WSL2:

   ```sh
   docker --host unix:///var/run/docker.sock version
   ```

3. Create a new private working directory and change to it in the same shell.

   ```sh
   deployment_dir=$(mktemp -d "$HOME/nemoclaw-hermes.XXXXXXXX") &&
     cd "$deployment_dir"
   ```

   Run the rest of the tutorial from this directory. Stop if either command fails.

## Writing the Deployment With Onboarding

Onboarding asks questions and saves YAML. It does not plan, apply, or pull images.

1. Start onboarding.

   ```sh
   nemoclaw onboard --output deployment.yaml
   ```

2. Select **Hermes** as the harness.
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
6. Accept the suggested Hermes image if it matches the full `hermes` **Reference** in the **Images** table of the [v0.1.0 release notes](https://github.com/NVIDIA/NemoClaw/releases/tag/v0.1.0), including its `@sha256:` digest.
   When the engine has no usable Hermes image, onboarding suggests the release image, which apply pulls.
   If the suggestion differs, or onboarding reports that release image suggestions are unavailable, enter that reference instead.
7. Choose a model that the endpoint serves with a context window of at least 64,000 tokens.
8. Select the Docker engine you checked.
9. On the review screen, confirm the harness, image, engine, provider, and model. Press **Tab** to inspect the YAML, then **Enter** to save.

The YAML names the credential variable, not its value.
Supply the key through a protected environment facility, or enter it at the hidden prompt during interactive apply.
Onboarding always names `COMPATIBLE_API_KEY` for an OpenAI-compatible endpoint; if your server does not check keys, supply any non-empty value.
For more about each question and review check, refer to [Authoring Deployment YAML With Onboarding](onboard.md).

## Planning and Applying

Plan previews changes without invoking inference or pulling images.
Apply starts the gateway and sandbox and installs the credential in OpenShell.

1. Preview the deployment with a new state directory.

   ```sh
   nemoclaw plan -o json --progress off --state-dir .nemoclaw-hermes deployment.yaml
   ```

2. Check the exit status immediately after the plan command.

   ```sh
   echo $?
   ```

   Expect `0`. Stop on a nonzero result.
   If the gateway port is occupied or the subnet overlaps, set a free `port` or a non-overlapping private `/24` `networkCIDR` under `spec.gateway.target.docker`, then preview again.
3. Review the planned changes, the `complete` field, and any `deferred` checks.
   An initial plan can be incomplete when apply must start the gateway, prompt for the key, or pull the image.
   Stop for unexpected changes or unexplained deferrals, and consult [deployment troubleshooting](../observability/troubleshooting.md#identifying-the-failure).
4. Apply the reviewed YAML with the same state directory. The command saves the result to `apply.json`.

   ```sh
   nemoclaw apply -o json --progress off --state-dir .nemoclaw-hermes deployment.yaml > apply.json
   ```

5. Check the exit status immediately after apply.

   ```sh
   echo $?
   ```

   Expect `0`. On failure, keep the YAML, bundle, and entire state directory for [recovery](../build-deploy/usage.md#recovering-an-interrupted-operation).
6. Verify that `apply.json` reports `"outcome": "succeeded"`. Apply success does not verify inference.

## Verifying a Reply

This request can incur inference charges and adds to the agent's conversation history.

1. Read the agent name and runtime ID for the sandbox `assistant` from `apply.json`.
   If you named the sandbox differently in onboarding, substitute that name here and in the next command.

   ```sh
   AGENT=$(jq -er '.agents.assistant.agent | strings | select(length > 0)' apply.json) &&
     RUNTIME_ID=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' apply.json)
   ```

   If either lookup fails, stop and inspect [runtime diagnostics](../observability/troubleshooting.md#inference-and-agent-readiness).
2. Send one prompt to Hermes. The command saves a private result without overwriting an earlier one.

   ```sh
   (umask 077; set -C
   nemoclaw osh --state-dir .nemoclaw-hermes -- sandbox exec -n assistant --no-tty -- fabric-agent-ctl invoke --agent "$AGENT" --runtime-id "$RUNTIME_ID" --input - > reply.json <<'JSON'
   "Reply with exactly READY."
   JSON
   )
   ```

3. Check the exit status immediately after the request returns.

   ```sh
   echo $?
   ```

   Expect `0`. On failure, stop and consult [native diagnostics](../observability/troubleshooting.md#reading-native-service-logs).
   A nonzero result can also mean `reply.json` already exists from an earlier run; the command never overwrites it.
4. Check both statuses. Expect `true`.

   ```sh
   jq -e '.status == "succeeded" and .result.status == "succeeded"' reply.json
   ```

   If the check fails, stop and consult [native diagnostics](../observability/troubleshooting.md#reading-native-service-logs). Do not replay a request with unknown effects.
   For a rejected key, refer to [diagnosing an authentication failure](../agents-inference/agents.md#diagnosing-an-authentication-failure).
5. Read the reply.

   ```sh
   jq -er '.result.output.response | strings | select(length > 0)' reply.json
   ```

   Expect `READY`. If Hermes reports that the model's context window is too small, choose a model or server setting with at least 64,000 tokens.
   A matching reply verifies this request, not general compatibility.

To keep chatting, enable [Hermes's terminal UI](../agents-inference/interfaces.md#hermess-terminal-ui) or [browser chat](../agents-inference/interfaces.md#hermess-browser-chat) before removing the deployment.
Use sandbox `assistant` and state directory `.nemoclaw-hermes` in place of that guide's example names.

## Removing the Deployment

Destroy does not prompt. It removes the sandbox, workspace, owned provider registrations and profiles, and the managed gateway.
The sandbox's writable files and conversations are lost. Local state, images, and your model endpoint remain.

1. Preview removal with the same bundle and state directory.

   ```sh
   nemoclaw plan --destroy -o json --state-dir .nemoclaw-hermes
   ```

2. Check the exit status immediately after the preview.

   ```sh
   echo $?
   ```

   Expect `0`, and verify that the preview reports `"complete": true`. Otherwise, stop and follow [destroy troubleshooting](../build-deploy/usage.md#destroying).
3. Destroy the deployment if you accept the listed removals.

   ```sh
   nemoclaw destroy --state-dir .nemoclaw-hermes
   ```

   If destroy fails, keep the entire state directory and follow the [teardown recovery guidance](../observability/troubleshooting.md#identifying-the-failure).
4. Review [retention and explicit cleanup](../build-deploy/usage.md#removing-retained-resources) before deleting local state, and clear credential variables you no longer need.

## Next Steps

Browse [shipped examples](../../examples/README.md), such as [managed Hermes on DGX Spark](../../examples/platforms/docker/ollama/dgx-spark/managed-hermes.yaml), or [author your own deployment](onboard.md).
