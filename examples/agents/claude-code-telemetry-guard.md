<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Blocking Agent Telemetry With OpenShell (Experimental)

The [Claude Code configuration](claude-code-telemetry-guard.yaml) runs one Fabric agent with an Anthropic API key.
It asks Claude Code to disable optional traffic and attaches an operator-run guard to every admitted destination in that sandbox.
The guard applies to every process, including subprocesses and other agents using the same Messages protocol.
Other deployments keep their existing behavior.

## What Can Leave

OpenShell enforces network policy and presents each admitted HTTP request to the guard before injecting credentials.
The guard accepts only HTTPS POSTs to `api.anthropic.com:443` at `/v1/messages` or `/v1/messages/count_tokens`, optionally with `?beta=true`.
Event batches, metrics, feedback, preflight lookups, updates, alternate collectors, and unrelated tool traffic cannot use this exception.
This restriction can disable features such as WebFetch.

For a candidate request, the guard requires inspectable JSON and waits for the whole body.
It removes optional client headers, metadata, diagnostics, and the Claude Code billing attribution block.
The API version and beta flags are restricted to the tested Claude Code 2.1.299 protocol. A client update can require a guard update.
It rejects recognizable event envelopes even inside a Messages request.
It submits the remaining request to NVIDIA Nemotron 3.5 Decision 8B BF16 on loopback.
The guard requires an explicit `allow` with both probability and confidence of at least 0.90.
This experimental threshold does not establish a detection rate.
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

## Running the Example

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

   The guard listens for plaintext gRPC on `127.0.0.1:50052`.
   Keep both services running until after teardown.

3. [Build the Claude image locally](../../docs/build-deploy/build.md#building-agent-images).
   Prepare a private copy of the Claude Code configuration with a fresh UID and your image digest.
   To suppress separate NemoClaw and managed gateway telemetry, run `export NEMOCLAW_DISABLE_TELEMETRY=1` before planning and applying.

4. Initialize the gateway signing key before registering the guard.
   For a new deployment, first [plan and apply](../README.md#prepare-and-run-a-yaml-example) a [gateway-only configuration](../platforms/docker/gateway-only.yaml) with the same name, UID, Docker target, and state directory.
   Use the workspace printed by apply as `workspace` and copy only the public key from the [storage initializer](../../docs/build-deploy/state.md).

   ```sh
   docker cp "${workspace}-gateway-initialize:/data/tls/jwt/public.pem" ./gateway-public.pem
   ```

5. Put an access-controlled HTTP/2 TLS proxy in front of the guard, restricted to your gateway and supervisors.
   The proxy must support bidirectional gRPC streaming, forward both OpenShell services, and accept messages larger than 4 MiB.
   Use a certificate trusted by both callers.
   Enforce [extension authentication](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/docs/extensibility/overview.mdx#authenticating-extensions) at the proxy. The loopback service does not verify tokens.
   Configure the proxy with the public key, issuer `openshell-gateway:${workspace}-gateway`, and audience `urn:openshell:extension:middleware:nemoclaw/telemetry-guard`.

6. Replace the example guard URL in your Claude Code configuration with the proxy's HTTPS address.
   Supply `ANTHROPIC_API_KEY` from a secret store in the applying shell. Keep the key out of YAML.
   Plan and apply the complete configuration with the same state directory. Adding the registration restarts the gateway.
   OpenShell checks the guard at startup. Send a short synthetic prompt to verify inference separately. Hosted inference can incur charges.

## Testing Without External Traffic

Run `cargo test --locked -p nemoclaw-telemetry-guard`.
The [guard tests](../../crates/nemoclaw-telemetry-guard/src/hook/tests.rs) use synthetic requests and a loopback decision fixture. They check enforcement and error handling without measuring the model's detection rate.

With the local decision server from step 1 running, use `cargo test --locked -p nemoclaw-telemetry-guard local_model_distinguishes -- --ignored` to try the model on a question about crash reporting and the same question with an unsolicited usage report attached.
This sends synthetic inputs only to loopback.

- The [CLI report](https://github.com/LiteLoaderCC/claude-risk-control-report/blob/db48eab9c3461a6c2a9f4c23fb795bae805a6e0e/README.en.md#L296-L352) motivates the startup batch replay and the inference metadata case.
- A [separate lab capture](https://gist.github.com/vseplet/f82928d6bcca631ddfe76744d9137a9e) describes metrics and log collection.
- The device-check case is a cross-client simulation. [Anthropic says the experiment excluded terminal Claude Code](https://support.claude.com/en/articles/19289096-removing-a-fraud-prevention-test-from-claude).
