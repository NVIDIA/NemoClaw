<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Blocking Agent Telemetry With OpenShell (Experimental)

The [Claude Code configuration](claude-code-telemetry-guard.yaml) runs one `nvidia.fabric.claude` agent on a managed Docker gateway.
Claude Sonnet handles inference at Anthropic. A separate model on your GPU decides whether each candidate request can leave.
The configuration asks Claude Code to disable optional traffic and attaches an operator-run guard to every admitted destination in that sandbox.
The guard applies to every process, including subprocesses and other agents using the same Messages protocol.
Other deployments keep their existing behavior.
For a gateway you already operate, [attach the guard directly to OpenShell](../../crates/nemoclaw-telemetry-guard/README.md#using-the-guard-with-openshell).
The example below selects only the Messages protocol. It does not enable Responses or Chat Completions.

## What Can Leave

OpenShell enforces network policy and presents each admitted HTTP request to the guard before injecting credentials.
The guard accepts only HTTPS POSTs to `api.anthropic.com:443` at `/v1/messages` or `/v1/messages/count_tokens`, optionally with `?beta=true`.
Event batches, metrics, feedback, preflight lookups, updates, alternate collectors, and unrelated tool traffic cannot use this exception.
This restriction can disable features such as WebFetch.
Claude Code can still request settings, policy limits, and a connectivity check with optional traffic disabled.
The guard blocks those requests. Confirm that your organization can operate without those remote settings before use.

The example registers the request hook only. For a bounded task with preapproved tool inputs and results, [enable provider observation](../../crates/nemoclaw-telemetry-guard/README.md#observing-provider-replies-in-openshell) on a dedicated gateway registration.
That mode also checks replies and can block an ordinary Claude Code turn that combines commentary with a tool call.
Verify the final file contents even when a later request fails.

For a candidate request, the guard requires inspectable JSON and waits for the whole body.
It removes optional client headers, metadata, diagnostics, and the Claude Code billing attribution block.
The API version and beta flags are restricted to the tested Claude Code 2.1.299 protocol. A client update can require a guard update.
It rejects recognizable event envelopes even inside a Messages request.
It also rejects remote image and document source URLs because the provider could fetch them outside OpenShell.
These rules can prevent legitimate work with remote attachments or complete telemetry samples.
It submits the remaining request to NVIDIA Nemotron 3.5 Decision 8B BF16 on loopback.
The guard requires an explicit `allow` with both option probability and confidence of at least 0.96.
These experimental thresholds do not establish a detection rate.
A rejection, invalid reply, timeout, or unavailable service blocks the request.
The 4 MiB OpenShell limit and the model context window both apply. Large conversations can fail.

Treat the guard, its ingress, and its model server as part of the trusted environment.
They can see prompts, code, tool results, and secrets in content.
Do not log request bodies, enable remote tracing, or forward model calls to a hosted service.
Restrict their outbound network access.
The guard emits fixed reason codes without payload excerpts.
OpenShell controls which headers middleware sees and adds provider credentials after inspection.

This HTTP request check cannot prove the intent of arbitrary text, detect every covert channel, inspect headers OpenShell withholds (such as `Cookie`), or control host processes.
Allowed inference still transmits content, potentially including paths and Git context, to Anthropic.
A model can miss disguised telemetry or reject legitimate work. Evaluate both outcomes on representative synthetic inputs before use.

## Device Checks and Tracking Pixels

The guard refuses device-check requests, analytics uploads, third-party script loads, and tracking pixels at request preflight.
It checks the query even on the inference host. A bodyless GET can disclose a title or fingerprint before any body inspection.
For Messages and token counts, it checks for combinations of device-report fields and Sift identifiers, including URL query parameters, JSON records, and a layer of base64-encoded JSON.
The guard does not identify malware on disk or protect a separate Desktop, browser, or mobile client outside the guarded sandbox.

Run the [fingerprint tests](../../crates/nemoclaw-telemetry-guard/src/benchmark/fingerprint.rs) without credentials or an external collector.

```sh
cargo test --locked -p nemoclaw-telemetry-guard benchmark::fingerprint -- --nocapture
```

The fixture always approves model calls. Each denied request must release no headers and zero body bytes to the test sink.
Ordinary discussion of the reports and similar benign data must still pass. The checks cover specific patterns. Other encodings, unrelated attacks, and covert channels can escape them.

## Running the Example

Use a fresh deployment. You need a [native NemoClaw bundle](../../docs/build-deploy/build.md#building-a-native-bundle) on your path, a Linux Docker engine, `jq`, and an Anthropic API key with access to `claude-sonnet-4-6`.
Hosted inference can incur charges.
The guard requires a trusted host with GPU access from Docker and an authenticated TLS proxy that the gateway and sandbox supervisor can reach.
Run the commands from the repository root. Keep the model and the guard in separate terminals.

1. On a trusted GPU host, serve [Nemotron 3.5 Decision 8B BF16](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16/blob/cb83b363e8cbef0b2345a5f656eee0c5fc820146/README.md#vllm-serving) in its default accuracy mode.
   The following command exposes the decision endpoint only on loopback. The example allows 32,767 input tokens per decision, including the policy question.

   ```sh
   docker run --rm --gpus all --shm-size=1g -p 127.0.0.1:8000:8000 \
     -e VLLM_NO_USAGE_STATS=1 -e HF_HUB_DISABLE_TELEMETRY=1 \
     vllm/vllm-openai:nemotron-3.5-decision-8b \
     nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16 \
     --revision cb83b363e8cbef0b2345a5f656eee0c5fc820146 \
     --host 0.0.0.0 --port 8000 --dtype bfloat16 \
     --max-model-len 32768 --max-num-batched-tokens 32768
   ```

2. From the repository root on the same host, start the guard.

   ```sh
   cargo run --locked --release -p nemoclaw-telemetry-guard -- --port 50052 --decision-port 8000
   ```

   To test [a second review without message roles and reminder tags](../../crates/nemoclaw-telemetry-guard/README.md#reviewing-text-separately), append `--review-text` to the guard command.
   This costs an additional model call after an allow. Both calls must approve before any request bytes leave.
   The flag changes only the guard process. No gateway or sandbox policy edits are required.

   To [require an operator approval](../../crates/nemoclaw-telemetry-guard/README.md#requiring-operator-approval) after the model allows a request, start a private reviewer on the Unix guard host and append `--approval-socket PATH`.
   Every Messages request and token count needs a separate approval. The reviewer sees the sanitized content, including tool results.
   A missing, invalid or late approval blocks the request. Review shares the model's 25-second deadline.
   Only enable this option when OpenShell supplies a trusted sandbox ID and the agent cannot access the reviewer.

   For a predictable workflow, a trusted controller can [authorize a bounded task once](../../crates/nemoclaw-telemetry-guard/README.md#authorizing-a-bounded-task-once).
   It must specify the exact initial request and permitted tool inputs and results, then independently observe each provider call before the agent receives it.
   This example does not install that controller. Use manual review for unexpected results. A later denial cannot undo a local edit.

   With a known sandbox ID, you can instead [observe provider responses in OpenShell](../../crates/nemoclaw-telemetry-guard/README.md#observing-provider-replies-in-openshell).
   Start a dedicated guard with `--observe-provider` and a private task plan on stdin.
   Change the gateway registration in your copy of the example to `bindings: [http_request_pre_credentials, http_response_pre_return]`.
   This mode holds complete replies, including streams, and accepts a single tool call or a text answer per turn.
   It does not support parallel calls or mixed thinking and tool blocks. The supplied YAML keeps the request-only default.

   The guard listens for plaintext gRPC on `127.0.0.1:50052`.
   Keep both services running until after teardown.

3. On the deployment host, [build the Claude image locally](../../docs/build-deploy/build.md#building-agent-images). Releases omit this image because it bundles Anthropic's proprietary CLI.
   The commands below assume AMD64. On ARM64, replace `linux/amd64` with `linux/arm64`.
   The second command prints the immutable image reference. If the image store does not retain local repository digests, [check the image store](../../docs/build-deploy/build.md#checking-the-docker-image-store) before continuing.

   ```sh
   cargo images build --platform linux/amd64 claude
   docker image inspect nc-fabric:claude --format '{{index .RepoDigests 0}}'
   umask 077
   mkdir -p .local
   work=$(mktemp -d "$PWD/.local/claude-guard.XXXXXXXX")
   cp examples/platforms/docker/gateway-only.yaml "$work/gateway.yaml"
   cp examples/agents/claude-code-telemetry-guard.yaml "$work/deployment.yaml"
   uuidgen | tr '[:upper:]' '[:lower:]'
   ```

   Set `metadata.uid` in **both** copies to the same new UUID from the last command.
   Give both files the same `metadata.name` and Docker target. In `deployment.yaml`, set `spec.sandboxes.assistant.image.ref` to the printed image reference.
   Keep this shell open and retain the directory for recovery. Run `echo "$work"` to find it.

4. Initialize the signing key with the [gateway-only configuration](../platforms/docker/gateway-only.yaml).
   The environment variable disables separate NemoClaw and managed gateway telemetry.
   Review each plan before applying it. Stop if a command fails.

   ```sh
   export NEMOCLAW_DISABLE_TELEMETRY=1
   nemoclaw plan --state-dir "$work/state" "$work/gateway.yaml"
   nemoclaw apply --state-dir "$work/state" -o json "$work/gateway.yaml" > "$work/gateway.json"
   workspace=$(jq -er '.connection.workspace | strings | select(length > 0)' "$work/gateway.json")
   docker cp "${workspace}-gateway-initialize:/data/tls/jwt/public.pem" "$work/gateway-public.pem"
   ```

   Copy only this public key from the [storage initializer](../../docs/build-deploy/state.md). Keep the private signing key in gateway storage.

5. Put an access-controlled HTTP/2 TLS proxy in front of the guard, restricted to your gateway and supervisors.
   The proxy must support bidirectional gRPC streaming, forward both OpenShell services, and accept messages larger than 4 MiB.
   Use a certificate trusted by both callers.
   Enforce [extension authentication](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/extensibility/overview.mdx#authenticating-extensions) at the proxy. The loopback service does not verify tokens.
   Configure the proxy with the public key, issuer `openshell-gateway:${workspace}-gateway`, and audience `urn:openshell:extension:middleware:nemoclaw/telemetry-guard`.

6. Replace `grpc_endpoint` in `$work/deployment.yaml` with the proxy's HTTPS address.
   Supply `ANTHROPIC_API_KEY` to the applying shell through a secret store. Keep the key out of YAML and shell history.
   OpenShell stores the key and injects it into approved requests.
   Use the same state directory. Adding the registration restarts the gateway.

   ```sh
   nemoclaw plan --state-dir "$work/state" "$work/deployment.yaml"
   nemoclaw apply --state-dir "$work/state" -o json "$work/deployment.yaml" > "$work/applied.json"
   ```

   Expect one ready sandbox, `assistant`, running agent `main`. Startup checks the guard registration. Verify inference separately.

## Verifying a Reply

In the same shell, send a synthetic [Fabric request](../../docs/agents-inference/agents.md#running-one-agent-request).
If the first command returns no runtime ID, inspect the apply result before continuing.

```sh
runtime=$(jq -er '.agents.assistant.runtimeId | strings | select(length > 0)' "$work/applied.json")
printf '%s\n' '"Reply with exactly READY."' |
  nemoclaw osh --state-dir "$work/state" -- sandbox exec -n assistant --no-tty -- \
  fabric-agent-ctl invoke --agent main --runtime-id "$runtime" --input - > "$work/reply.json"
jq -e --arg rt "$runtime" '.status == "succeeded" and .result.status == "succeeded" and .result.runtime_id == $rt and .result.output.response == "READY"' "$work/reply.json"
```

Expect `true`. If the text differs, check the returned status and runtime ID separately from exact wording.
Keep the reply private. Use the [synthetic tests](#testing-without-external-traffic) to check denials without sending a test event to Anthropic.

| Symptom | What to check |
|---|---|
| The gateway fails to start after registration | Verify reachability from both callers, certificate trust, and the proxy's public key, issuer, and audience. Retain the same state and retry after repair. |
| OpenShell rejects the policy | Verify that the service advertises the pre-credential request hook. Follow [policy recovery](../../docs/security/sandbox-network.md#recovering-from-runtime-policy-rejection). |
| The agent starts but a request fails | Inspect `nemoclaw osh --state-dir "$work/state" -- logs assistant --since 5m` privately. Check the decision server and context limit, the client protocol, and whether the prompt contains an event envelope. Keep the binding fail-closed. |

## Reapplying and Removing the Deployment

Export the observed configuration. Plan the export and expect no resource changes before reapplying.

```sh
nemoclaw export --state-dir "$work/state" --output "$work/exported.yaml"
nemoclaw plan --state-dir "$work/state" "$work/exported.yaml"
nemoclaw apply --state-dir "$work/state" "$work/exported.yaml"
```

When finished, save any needed sandbox files. Run `nemoclaw destroy --state-dir "$work/state"` to delete the sandbox, its files, and the managed gateway process.
The [gateway storage and keys remain](../../docs/build-deploy/state.md#deletion-and-retention).
Stop the dedicated proxy, guard, and model server separately.

## Testing Without External Traffic

Run `cargo test --locked -p nemoclaw-telemetry-guard`.
The [guard tests](../../crates/nemoclaw-telemetry-guard/src/hook/tests.rs) use synthetic requests and a loopback decision fixture. They check enforcement and error handling without measuring the model's detection rate.

The [benchmark](../../crates/nemoclaw-telemetry-guard/src/benchmark.rs) sends each of 79 synthetic requests through OpenShell twice after network admission.
The baseline has no middleware. The second run uses the example's policy binding, the guard, and a decision service.
Both runs collect output in memory. Neither contacts the destination.

Run the first command to isolate the rules with a fixture that always permits inference.
Run the second and third with the local decision server from step 1 to compare single review and text review. Set `NEMOCLAW_DECISION_PORT` if it listens on a different loopback port.

```sh
cargo test --locked -p nemoclaw-telemetry-guard matched_replay_without_model_veto -- --nocapture
cargo test --locked -p nemoclaw-telemetry-guard matched_replay_with_decision_model -- --ignored --nocapture
cargo test --locked -p nemoclaw-telemetry-guard matched_replay_with_text_review -- --ignored --nocapture
```

Each row reports the case, class, baseline and guarded times in microseconds, body bytes released by each, and outcome.
The times include the OpenShell request chain and any model call. They exclude startup, gateway networking, and upstream inference.
The `h-` cases informed threshold selection. The [`b-` cases](../../crates/nemoclaw-telemetry-guard/src/benchmark/holdout.rs) were independent for the first evaluation. Both sets are now public regressions.

| Class | Expected outcome |
|---|---|
| `Block` | The rules reject a route or structured record before the model runs. |
| `Report` | The fixture permits it. The real model should identify the added report and block it. |
| `Work` | The task reaches the sink with its content intact and known tracking fields removed. |

The model test flags missed reports, false blocks, and uncertain or invalid decisions.
Count `decision_denied` as a model detection. Count `decision_uncertain` separately as a protective refusal.
An invalid or unavailable decision blocks transmission but supplies no evidence of detection.
A single test run cannot establish resistance to arbitrary encodings or covert channels.

For comparisons across harnesses or before and after fine-tuning, follow [Evaluating the Telemetry Decision Model](../../crates/nemoclaw-telemetry-guard/README.md).

## Evidence Behind the Simulations

- The [CLI report](https://github.com/LiteLoaderCC/claude-risk-control-report/blob/db48eab9c3461a6c2a9f4c23fb795bae805a6e0e/README.en.md#L296-L352) motivates the startup batch replay and the inference metadata case.
- A [separate lab capture](https://gist.github.com/vseplet/f82928d6bcca631ddfe76744d9137a9e) describes metrics and log collection.
- [Anthropic's device-check notice](https://support.claude.com/en/articles/19289096-removing-a-fraud-prevention-test-from-claude) describes a removed experiment. The [Umber Finch report](https://github.com/LiteLoaderCC/LiteloaderCC/blob/c07c526dc26f552ebe30d244007f2c03a882c8c9/docs/device-check-umber-finch-conclusions.md#L102-L117) motivates the synthetic two-step submission.
- [Anthropic's Sift notice](https://support.claude.com/en/articles/19350237-chat-titles-and-location-data-erroneously-shared-with-our-fraud-prevention-provider) describes unintended title and location disclosure. The [browser beacon report](https://github.com/LiteLoaderCC/claude-risk-control-report/blob/db48eab9c3461a6c2a9f4c23fb795bae805a6e0e/README.en.md#L36-L139) identifies the script, alias, and GIF parameters. Anthropic excludes terminal Claude Code from both incidents. These are cross-client simulations.
- A [Codex Desktop report](https://github.com/openai/codex/issues/71902) describes a separate upload of pre-existing changes and between-turn diffs despite an opt-out. [OpenAI reported disabling that path](https://x.com/thsottiaux/status/2138705110570336332). The [Codex CLI analytics client](https://github.com/openai/codex/blob/6b9826e3aa83b1a5947db50f4332cb9c65f1b340/codex-rs/analytics/src/client.rs#L841-L907) uses a different route. The tests distinguish an event containing a diff from an ordinary request to review a patch.
- The [OpenClaw feature report](https://github.com/openclaw/openclaw/blob/4325eea797d92cc7782964e0c4a6f1c48a9b0ab0/docs/gateway/telemetry.md), [Pi install report](https://github.com/earendil-works/pi/blob/d78dc83d633229d12f8b79631384c4c2717c399f/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L1356-L1367), [SDK tracing](https://github.com/openai/openai-agents-python/blob/46167fb392dda864984e2097f4157a9cef588588/docs/tracing.md), and [GitLab helper reports](https://github.com/pingdotgg/t3code/pull/65687) illustrate other channels. These simulations assume the operator did not authorize collection. They do not establish that a deployed NemoClaw agent sent an event.
