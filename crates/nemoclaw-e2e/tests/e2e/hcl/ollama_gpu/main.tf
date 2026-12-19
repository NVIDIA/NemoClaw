# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Observes a running managed Ollama service and host GPU after agent inference,
# confirming that the pinned model is 100% resident in GPU VRAM, that the local
# Ollama container served a chat-completions request, and that the expected GPU
# model is present with non-zero memory usage. Writes sanitized JSON evidence
# to evidence_dir without recording prompt or reply text.

terraform {
  required_version = "= 1.13.11"
}

variable "context" {
  type = object({
    config       = string
    evidence_dir = string
  })
}

variable "service" {
  description = "Name of the managed Ollama service in spec.services."
  type        = string
}

variable "expected_gpu" {
  description = "Exact GPU product name expected from nvidia-smi (for example, NVIDIA L4)."
  type        = string
}

locals {
  document = yamldecode(file(var.context.config))
  engine   = local.document.spec.gateway.target.docker.engine
  uid      = local.document.metadata.uid
  svc      = local.document.spec.services[var.service]
  model    = local.svc.model.name
  digest   = local.svc.model.digest
  port     = try(local.svc.serving.port, 18888)
}

resource "terraform_data" "observe" {
  triggers_replace = uuid()
  provisioner "local-exec" {
    command = <<-EOT
      python3 - <<'PY'
import json
import os
import re
import subprocess
import urllib.request
from pathlib import Path

engine = os.environ["ENGINE"]
uid = os.environ["DEPLOYMENT_UID"]
service = os.environ["SERVICE_NAME"]
expected_model = os.environ["EXPECTED_MODEL"]
expected_digest = os.environ["EXPECTED_DIGEST"]
expected_gpu = os.environ["EXPECTED_GPU"]
service_port = int(os.environ["SERVICE_PORT"])
report_path = Path(os.environ["REPORT_PATH"])

def run(cmd):
    res = subprocess.run(cmd, check=True, text=True, capture_output=True)
    return res.stdout

containers = [
    line.strip()
    for line in run([
        "docker", "--host", engine, "ps",
        "--filter", f"label=nemoclaw.nvidia.com/uid={uid}",
        "--format", "{{.Names}}",
    ]).splitlines()
    if line.strip() and line.strip().endswith(f"-ollama-{service}")
]
if len(containers) != 1:
    raise SystemExit(f"expected 1 owned Ollama container for {service}, found {containers}")
container = containers[0]

inspect = json.loads(run(["docker", "--host", engine, "inspect", container]))[0]
ports = inspect.get("NetworkSettings", {}).get("Ports", {}) or {}
bindings = ports.get(f"{service_port}/tcp") or []
if bindings and bindings[0].get("HostPort"):
    host_ip = bindings[0].get("HostIp") or "127.0.0.1"
    if host_ip in ("0.0.0.0", ""):
        host_ip = "127.0.0.1"
    endpoint = f"http://{host_ip}:{bindings[0]['HostPort']}"
else:
    networks = inspect.get("NetworkSettings", {}).get("Networks", {}) or {}
    ip = next((n.get("IPAddress") for n in networks.values() if n.get("IPAddress")), None)
    if not ip:
        raise SystemExit(f"could not determine endpoint for Ollama container {container}")
    endpoint = f"http://{ip}:{service_port}"

with urllib.request.urlopen(f"{endpoint}/api/ps", timeout=10) as resp:
    ps = json.loads(resp.read().decode("utf-8"))
models = ps.get("models") or []
loaded = models[0] if len(models) == 1 else {}
observed_model = loaded.get("name", "")
observed_digest = loaded.get("digest", "")
size_bytes = int(loaded.get("size") or 0)
size_vram_bytes = int(loaded.get("size_vram") or 0)
context_length = int(loaded.get("context_length") or 0)

# Inspect container logs for completed inference requests (200 on chat/completions or api/chat).
logs_proc = subprocess.run(
    ["docker", "--host", engine, "logs", container],
    check=True,
    text=True,
    capture_output=True,
)
combined_logs = logs_proc.stdout + "\n" + logs_proc.stderr
chat_200 = len(re.findall(r'\|\s*200\s*\|[^\n]*POST\s+"(?:/v1/chat/completions|/api/chat)"', combined_logs))

gpu_rows = [
    [part.strip() for part in line.split(",")]
    for line in run([
        "nvidia-smi",
        "--query-gpu=index,name,uuid,memory.total,memory.used,compute_cap,driver_version",
        "--format=csv,noheader,nounits",
    ]).splitlines()
    if line.strip()
]
compute_rows = [
    [part.strip() for part in line.split(",")]
    for line in run([
        "nvidia-smi",
        "--query-compute-apps=pid,process_name,used_gpu_memory",
        "--format=csv,noheader,nounits",
    ]).splitlines()
    if line.strip()
]
gpus = [
    {
        "index": int(r[0]),
        "name": r[1],
        "uuid": r[2],
        "memoryTotalMiB": int(r[3]),
        "memoryUsedMiB": int(r[4]),
        "computeCapability": r[5],
        "driverVersion": r[6],
    }
    for r in gpu_rows
]
compute_apps = [
    {
        "pid": int(r[0]),
        "processName": r[1],
        "usedGpuMemoryMiB": int(r[2]) if r[2].isdigit() else 0,
    }
    for r in compute_rows
    if len(r) >= 3 and r[0].isdigit()
]

gpu_matched = len(gpus) == 1 and gpus[0]["name"] == expected_gpu
gpu_memory_used_mib = gpus[0]["memoryUsedMiB"] if len(gpus) == 1 else 0

report = {
    "service": service,
    "container": container,
    "loadedModelCount": len(models),
    "model": {"expected": expected_model, "observed": observed_model, "matched": observed_model == expected_model},
    "digest": {"expected": expected_digest, "observed": observed_digest, "matched": observed_digest == expected_digest},
    "sizeBytes": size_bytes,
    "sizeVramBytes": size_vram_bytes,
    "contextLength": context_length,
    "gpuResident": len(models) == 1 and size_bytes > 0 and size_vram_bytes == size_bytes,
    "chatCompletions200Count": chat_200,
    "chatCompletionsObserved": chat_200 >= 1,
    "gpu": {
        "expected": expected_gpu,
        "matched": gpu_matched,
        "memoryUsedMiB": gpu_memory_used_mib,
        "devices": gpus,
        "computeApps": compute_apps,
    },
}
report_path.parent.mkdir(parents=True, exist_ok=True)
report_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
PY
    EOT
    environment = {
      ENGINE          = local.engine
      DEPLOYMENT_UID  = local.uid
      SERVICE_NAME    = var.service
      EXPECTED_MODEL  = local.model
      EXPECTED_DIGEST = local.digest
      EXPECTED_GPU    = var.expected_gpu
      SERVICE_PORT    = tostring(local.port)
      REPORT_PATH     = "${var.context.evidence_dir}/local-model-gpu-${self.id}.json"
    }
  }
}

# The resource ID is unknown until apply, so the report is read after observe runs.
locals {
  report = jsondecode(file("${var.context.evidence_dir}/local-model-gpu-${terraform_data.observe.id}.json"))
}

output "report" {
  description = "Sanitized local Ollama and L4 GPU evidence observed after inference."
  value       = local.report
}
