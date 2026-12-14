<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Trace a Hermes Turn on Docker

Run Hermes against a local model fixture and inspect the model and tool calls in Phoenix.
The fixture requests a read of Hermes's in-memory task list, checks the result, then replies `RELAY_OK`.
You need no inference key or GPU.

In [deployment.yaml](deployment.yaml), NemoClaw passes `harness.telemetry.providers.relay` and `harness.relay` to NeMo Fabric.
Fabric's Hermes adapter activates NeMo Relay and exports OpenInference spans to OpenShell's reserved receiver at `192.0.0.8:4318`.
The dedicated Docker supervisor forwards them to the host through `openshell.gateway.otlp.agent`.
The sandbox gets no collector grant or credentials. OCSF export stays off.

This proof of concept uses a **separately started** OpenTelemetry Collector and Phoenix.
Use a private Linux AMD64 Docker host and synthetic inputs only.
The loopback receiver accepts unauthenticated local writes. The [collector](collector.conf) filters this fixture's spans before storage, discarding events, payloads and status text.
Disabling full payloads in Relay alone doesn't remove all message attributes.

## Prepare the Deployment

Use Bash from the repository root with the [native bundle](../../../../docs/build-deploy/build.md) on `PATH`, Docker Buildx, `uuidgen`, `openssl`, `curl` and `jq`.
Keep this shell open. Stop on any failure.
Use free ports `14318`, `16006`, `17683` and `18080` and an unused `172.30.215.0/24` network.
If you change the subnet, also change the model's `bindAddress` to its first host address.

```bash
set -o pipefail
umask 077
example="$PWD/examples/platforms/docker/relay-hermes"
uid=$(uuidgen)
name="nc-relay-$uid"
dir="$PWD/.local/$name"
mkdir -p "$dir"
cp "$example/deployment.yaml" "$dir/deployment.yaml"
docker build --network=none --provenance=false -t "nc-relay-hermes:$uid" "$example"
docker image inspect "nc-relay-hermes:$uid" --format '{{index .RepoDigests 0}}'
echo "$uid"
```

In the copy, set `spec.sandboxes.assistant.image.ref` to the printed digest reference and `metadata.uid` to the printed UUID.
Use this [derived image](Dockerfile) for this sandbox only.
OpenShell 0.1.12 [sets both compression variables to `none`](https://github.com/ai-openshell/openshell/blob/2b9b535669d7348d109ca3193a8114eb30d53435/crates/openshell-sandbox/src/child_env.rs#L66-L73) unless the workload already names an endpoint at launch.
Relay 0.11.0's Rust exporter rejects that value. Setting an empty endpoint **in the image** prevents those defaults and automatic export, leaving only the explicit uncompressed exporter. Setting it later in `harness.environment` is too late.

## Start the Local Viewer and Collector

Generate a signing secret and choose a new initial password for this empty Phoenix database.
Keep both in a password manager if you retain the volume.
Only the backend containers receive these settings; Docker administrators can inspect container environments.

```bash
docker network create "$name"
docker volume create "$name"
signing=$(openssl rand -hex 32)
read -rsp 'New Phoenix password: ' password; echo
start_viewer() {
  PHOENIX_SECRET="${signing:?}" PHOENIX_DEFAULT_ADMIN_INITIAL_PASSWORD="${password:?}" \
    docker run -d --name "$name-viewer" --network "$name" --network-alias phoenix \
    --cap-drop ALL --security-opt no-new-privileges -p 127.0.0.1:16006:6006 \
    -e PHOENIX_SECRET -e PHOENIX_DEFAULT_ADMIN_INITIAL_PASSWORD \
    -e PHOENIX_ENABLE_AUTH=true -e PHOENIX_HOST=0.0.0.0 -e PHOENIX_WORKING_DIR=/data \
    -e PHOENIX_TELEMETRY_ENABLED=false -e PHOENIX_DISABLE_MODEL_COST_AUTO_UPDATE=true \
    -e PHOENIX_ALLOW_EXTERNAL_RESOURCES=false -e PHOENIX_DISABLE_AGENT_ASSISTANT=true \
    -v "$name:/data" \
    docker.io/arizephoenix/phoenix@sha256:e45e02e58beb664c52af2f251cd808c5ee5326caa5ee2868fc9bf01e72ae41ed
}
start_viewer
```

Sign in to [Phoenix](http://127.0.0.1:16006) as `admin@localhost` with your initial password.
Under **Settings → API Keys**, create a short-lived system key for this test.
Enter it at the prompt, not in the deployment YAML or command history.

```bash
read -rsp 'Phoenix API key: ' key; echo
start_collector() {
  PHOENIX_API_KEY="${key:?}" docker run -d --name "$name-collector" --network "$name" \
    --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    -p 127.0.0.1:14318:4318 -e PHOENIX_API_KEY \
    --mount "type=bind,src=$example/collector.conf,dst=/etc/otelcol/collector.yaml,readonly" \
    docker.io/otel/opentelemetry-collector-contrib@sha256:f563e1c93442c64c14b6922c9ec92ef611b74af509987e17014e685d64f2b8d0 \
    --config=/etc/otelcol/collector.yaml
}
start_collector
docker logs "$name-collector"
```

Wait for `Everything is ready`. The collector has only a traces pipeline.

## Verify a Turn

Preview the new deployment and review the plan before applying.
`NEMOCLAW_DISABLE_TELEMETRY` turns off usage reporting independently of agent tracing.

```bash
export NEMOCLAW_DISABLE_TELEMETRY=1
nemoclaw plan --state-dir "$dir/state" "$dir/deployment.yaml"
```

```bash
apply_and_invoke() {
  local runtime
  runtime=$(nemoclaw apply --state-dir "$dir/state" -o json --progress off "$dir/deployment.yaml" |
    jq -er 'select(.outcome == "succeeded") | .agents.assistant.runtimeId | strings | select(length > 0)') || return 1
  nemoclaw osh --state-dir "$dir/state" -- sandbox exec -n assistant --no-tty -- \
    fabric-agent-ctl invoke --agent main --runtime-id "$runtime" --input - \
    <<< '"Read the task list. RELAY_INPUT_CANARY"' |
    jq -e 'select(.status == "succeeded" and .result.status == "succeeded") | .result |
      {reply: .output.response, modelCalls: .output.api_calls,
       relay: any(.telemetry[]?; .provider == "relay" and .metadata.relay_enabled)} |
      select(.reply == "RELAY_OK" and .modelCalls == 2)'
}
apply_and_invoke
```

Expect `relay: true`. Allow up to 30 seconds for batching, then open the `relay-hermes` project in Phoenix or query its stored spans:

```bash
traces() {
  printf 'Authorization: Bearer %s\n' "${key:?}" |
    curl --noproxy '*' -fsS -H @- http://127.0.0.1:16006/v1/projects/relay-hermes/spans |
    jq -e '.data | group_by(.context.trace_id) | map({
      trace: .[0].context.trace_id, sandbox: .[0].attributes["openshell.sandbox.id"],
      spans: map([.name, .span_kind, .status_code])})'
}
traces
```

Expect one trace with seven spans: `hermes.session`, `hermes.turn`, two `hermes.logical_llm_call` spans, two successful `openai.chat_completions` calls and one successful `todo_list` tool call.
Check the sandbox ID and `openshell.telemetry.source=agent` in Phoenix.
The prompt marker, `RELAY_OK` and the task list should be absent from the stored spans.

## Verify Persistence and Opt Out

1. Note the trace ID. Run `docker stop "$name-collector" "$name-viewer"` and `docker rm "$name-collector" "$name-viewer"`.
   Run `start_viewer` with the same volume and signing secret. Once Phoenix is ready, run `start_collector` and `traces`.
   Check that the original ID is present. Run `apply_and_invoke` and check for a second trace.
2. In the copy, remove `telemetry` and `relay` from `spec.sandboxes.assistant.harness` and remove `openshell.gateway.otlp.agent` from `spec.gateway.config`.
   Leave the model, image, tools and harness settings unchanged.
3. Repeat the plan command. Changing the gateway configuration replaces this gateway and sandbox, deleting unmounted sandbox data and conversation history.
   For this disposable deployment, run `apply_and_invoke` again. Expect the same reply with `relay: false`.
   Keep both backend containers running and check that `traces` shows no new trace after 30 seconds.

## Clean Up

Revoke the test key in Phoenix. Preview the destroy plan before removing the deployment.

```bash
nemoclaw plan --destroy --state-dir "$dir/state"
nemoclaw destroy --state-dir "$dir/state"
docker stop "$name-collector" "$name-viewer"
docker rm "$name-collector" "$name-viewer"
docker network rm "$name"
unset key signing password
```

NemoClaw [retains gateway storage and local state](../../../../docs/build-deploy/state.md#deletion-and-retention).
Phoenix data survives in the separate named volume. To permanently delete only this example's Phoenix database, run `docker volume rm "$name"`.

## Verification Scope

Tested on Linux AMD64 Docker with Fabric 0.7.1, Hermes 0.22.7, Relay 0.11.0, OpenShell 0.1.12, Collector 0.167.0 and Phoenix 23.0.0.
This covers buffered `fabric-agent-ctl invoke` calls with the local fixture, not native chat interfaces, hosted models, production filtering or policy-decision correlation.