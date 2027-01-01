#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Renderer contract for steps 6a/6b/6c: expand one pairing, attach the GPU
# chart Service /v1 with NVIDIA v1 gateway.target.kubernetes and inferenceRef.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

unset NEMOCLAW_TARGET_NODE OPENCLAW_IMAGE_REF HERMES_IMAGE_REF DEEPAGENTS_IMAGE_REF \
  GATEWAY_CONTEXT GPU_NAMESPACE ENABLE_ENVOY_LB INGRESS_NS

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

check_pairing() {
  local pairing="${1:?pairing}"
  local users="${2:?users}"
  local service="${3:?service}"
  local cred="${4:?cred}"
  local kind="${5:?kind}"
  local rendered
  rendered="$("${SCRIPT_DIR}/render-sandboxes.sh" "${pairing}" "${users}")"
  PAIRING="${pairing}" USERS="${users}" SERVICE="${service}" CRED="${cred}" KIND="${kind}" \
    RENDERED="${rendered}" python3 - <<'PY'
import os
import yaml

pairing = os.environ["PAIRING"]
users = os.environ["USERS"]
service = os.environ["SERVICE"]
cred = os.environ["CRED"]
kind = os.environ["KIND"]
raw = os.environ["RENDERED"]
if "inference.local" in raw:
    raise SystemExit(f"{pairing} still uses inference.local")
if "compatible-endpoint" in raw:
    raise SystemExit(f"{pairing} still uses compatible-endpoint")
doc = yaml.safe_load(raw)
gateway = doc["spec"]["gateway"]
if "kubernetes" in gateway or "endpoint" in gateway or "runtime" in gateway:
    raise SystemExit(f"{pairing} gateway is not NVIDIA v1 target.kubernetes")
if "namespace" not in gateway["target"]["kubernetes"]:
    raise SystemExit(f"{pairing} missing gateway.target.kubernetes.namespace")
want_url = f"http://{service}.nemoclaw-gpu.svc.cluster.local:8081/v1"
providers = doc["spec"]["inferenceProviders"]
if len(providers) != 1:
    raise SystemExit(f"{pairing}: providers {list(providers)}")
provider_name, provider = next(iter(providers.items()))
got = provider["endpoint"]
if got != want_url:
    raise SystemExit(f"{pairing} endpoint {got}")
if not got.rstrip("/").endswith("/v1"):
    raise SystemExit(f"{pairing} endpoint is not /v1")
if provider.get("api") != "openai-completions":
    raise SystemExit(f"{pairing} api {provider.get('api')}")
got_cred = provider["credential"]["env"]
if got_cred != cred:
    raise SystemExit(f"{pairing} credential {got_cred}")
inferences = doc["spec"]["inferences"]
if "chat" not in inferences:
    raise SystemExit(f"{pairing} missing inferences.chat")
if inferences["chat"]["routes"][0]["providerRef"] != provider_name:
    raise SystemExit(f"{pairing} inferences.chat providerRef")
sandboxes = doc["spec"]["sandboxes"]
names = [f"user-{i:04d}" for i in range(int(users))]
if list(sandboxes) != names:
    raise SystemExit(f"{pairing} sandbox names {list(sandboxes)}")
for name in names:
    harness = sandboxes[name]["harness"]
    if harness["kind"] != kind:
        raise SystemExit(f"{pairing} {name} harness")
    if "execution" in harness:
        raise SystemExit(f"{pairing} {name} uses pre-v1 harness.execution")
    if harness.get("runtime", {}).get("timeout_seconds") != 300:
        raise SystemExit(f"{pairing} {name} harness.runtime")
    agent = sandboxes[name]["agent"]
    if "inference" in agent:
        raise SystemExit(f"{pairing} {name} still uses inline inference")
    if agent.get("inferenceRef") != "chat":
        raise SystemExit(f"{pairing} {name} inferenceRef")
    tools = agent.get("tools") or {}
    if kind == "nvidia.fabric.openclaw":
        if tools.get("enabled") != []:
            raise SystemExit(f"{pairing} {name} must set agent.tools.enabled: []")
    elif "enabled" in tools:
        raise SystemExit(f"{pairing} {name} unexpected tools.enabled")
    k8s_cfg = sandboxes[name].get("driverConfig", {}).get("kubernetes", {})
    volumes = k8s_cfg.get("volumes") or []
    if kind == "nvidia.fabric.openclaw":
        if len(volumes) != 1 or volumes[0].get("name") != "agent-data":
            raise SystemExit(f"{pairing} {name} missing agent-data volume")
        claim = volumes[0]["persistent_volume_claim"]["claim_name"]
        if claim != f"{name}-data":
            raise SystemExit(f"{pairing} {name} claim {claim}")
        if volumes[0]["persistent_volume_claim"].get("read_only") is not False:
            raise SystemExit(f"{pairing} {name} volume must set read_only: false")
        mounts = k8s_cfg["containers"]["agent"]["volume_mounts"]
        paths = {(m["mount_path"], m["sub_path"], m.get("read_only")) for m in mounts}
        want = {
            ("/sandbox/artifacts", "artifacts", False),
            ("/sandbox/workspace", "workspace", False),
            ("/sandbox/.cache", "cache", False),
        }
        if paths != want:
            raise SystemExit(f"{pairing} {name} mounts {paths}")
    elif volumes:
        raise SystemExit(f"{pairing} {name} unexpected volumes")
drivers = ((doc.get("spec") or {}).get("gateway") or {}).get("config", {}).get(
    "openshell.drivers.kubernetes"
) or {}
if kind == "nvidia.fabric.openclaw":
    if drivers.get("allow_driver_config") is not True:
        raise SystemExit(f"{pairing} missing allow_driver_config")
elif drivers.get("allow_driver_config"):
    raise SystemExit(f"{pairing} unexpected allow_driver_config")
PY
}

ENABLE_ENVOY_LB=0 check_pairing openclaw-ollama 5 nemoclaw-gpu-ollama-metrics-proxy GPU_OLLAMA_API_KEY nvidia.fabric.openclaw
ENABLE_ENVOY_LB=0 check_pairing hermes-vllm 10 nemoclaw-gpu-vllm-metrics-proxy GPU_VLLM_API_KEY nvidia.fabric.hermes
ENABLE_ENVOY_LB=0 check_pairing deepagents-nim 10 nemoclaw-gpu-nim-metrics-proxy GPU_NIM_API_KEY nvidia.fabric.langchain.deepagents

# ENABLE_ENVOY_LB=1 must send Fabric chats through Envoy LeastRequest Service
# DNS, not the metrics-proxy ClusterIP that pins OpenClaw keep-alive onto the
# first GPUs, and not a dataplane pod IP (OpenShell isolated grants match
# hostnames; a raw pod IP produced openclaw_invalid_response and 0% UTIL).
# The stub is the Envoy dataplane Service lookup render-sandboxes.sh uses.
fake_bin="$(mktemp -d)"
trap 'rm -rf "${fake_bin}"' EXIT
cat >"${fake_bin}/kubectl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "config" && "${2:-}" == "current-context" ]]; then
  echo "test-context"
  exit 0
fi
if [[ "${1:-}" == "get" && "${2:-}" == "services" ]]; then
  cat <<'JSON'
{"items":[{"metadata":{"name":"envoy-openclaw-ollama"},"spec":{"ports":[{"name":"http","port":80,"targetPort":8080}]}}]}
JSON
  exit 0
fi
if [[ "${1:-}" == "get" && "${2:-}" == "pods" ]]; then
  cat <<'JSON'
{"items":[{"status":{"podIP":"10.42.0.99"}}]}
JSON
  exit 0
fi
echo "unexpected kubectl $*" >&2
exit 1
EOF
chmod +x "${fake_bin}/kubectl"
envoy_rendered="$(
  ENABLE_ENVOY_LB=1 GATEWAY_CONTEXT=test-context PATH="${fake_bin}:${PATH}" \
    "${SCRIPT_DIR}/render-sandboxes.sh" openclaw-ollama 2
)"
RENDERED="${envoy_rendered}" python3 - <<'PY'
import os
import yaml

doc = yaml.safe_load(os.environ["RENDERED"])
got = next(iter(doc["spec"]["inferenceProviders"].values()))["endpoint"]
if "inference.local" in got:
    raise SystemExit(f"Envoy path still uses inference.local: {got}")
if "metrics-proxy" in got and ":8081" in got:
    raise SystemExit(f"ENABLE_ENVOY_LB=1 still pins metrics-proxy ClusterIP: {got}")
if got != "http://envoy-openclaw-ollama.envoy-gateway-system.svc.cluster.local:80/v1":
    raise SystemExit(f"ENABLE_ENVOY_LB=1 endpoint {got}")
PY

digest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
ref="docker.io/library/nc-fabric@${digest}"
pinned="$(
  OPENCLAW_IMAGE_REF="${ref}" NEMOCLAW_TARGET_NODE=dgx-19 \
    "${SCRIPT_DIR}/render-sandboxes.sh" openclaw-ollama 2
)"
RENDERED="${pinned}" python3 - <<'PY'
import os
import yaml

doc = yaml.safe_load(os.environ["RENDERED"])
want = "docker.io/library/nc-fabric@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
for name, sandbox in doc["spec"]["sandboxes"].items():
    got = sandbox["image"]["ref"]
    if got != want:
        raise SystemExit(f"{name} image.ref {got}")
    host = sandbox["driverConfig"]["kubernetes"]["pod"]["node_selector"]["kubernetes.io/hostname"]
    if host != "dgx-19":
        raise SystemExit(f"{name} node_selector {host}")
drivers = doc["spec"]["gateway"]["config"]["openshell.drivers.kubernetes"]
if drivers.get("allow_driver_config") is not True:
    raise SystemExit("missing allow_driver_config")
policy = drivers.get("image_pull_policy")
if policy != "if_not_present":
    raise SystemExit(f"image_pull_policy {policy}")
PY
echo "OK: 6a/6b/6c attach metrics-proxy /v1, or Envoy Service DNS /v1 when ENABLE_ENVOY_LB=1"
