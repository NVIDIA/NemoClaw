#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Create caller-owned PVCs and prepare private subpaths for OpenClaw
# sandboxes before apply. OpenClaw 2026.11.13 refuses OpenShell's default
# Kubernetes workspace volume when /sandbox is group- or world-writable
# without the sticky bit. Explicit sub_path mounts leave the image's
# /sandbox permissions in place. Does not apply the NemoClaw document.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
Usage: ./scripts/prepare-openclaw-volumes.sh [--print] YAML

YAML is a rendered NemoClawConfig. The command creates one PVC per OpenClaw
sandbox, labeled for that deployment's OpenShell workspace, and a Job that
creates artifacts/, workspace/, and cache/ as UID 10001.

--print writes the manifests to stdout and does not contact the cluster.
EOF
}

PRINT=0
if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi
if [[ "${1:-}" == "--print" ]]; then
  PRINT=1
  shift
fi
if [[ $# -ne 1 ]]; then
  usage >&2
  exit 2
fi

YAML="${1}"
if [[ ! -f "${YAML}" ]]; then
  echo "missing YAML: ${YAML}" >&2
  exit 1
fi

MANIFEST="$(
  python3 - "${YAML}" <<'PY'
import hashlib
import json
import os
import sys
from pathlib import Path

import yaml

path = Path(sys.argv[1])
doc = yaml.safe_load(path.read_text(encoding="utf-8"))
uid = str((doc.get("metadata") or {}).get("uid") or "")
if not uid:
    raise SystemExit(f"{path}: metadata.uid is required")
workspace = "nc-" + hashlib.sha256(uid.encode("utf-8")).hexdigest()[:16]
k8s = ((doc.get("spec") or {}).get("gateway") or {}).get("target", {}).get("kubernetes") or {}
namespace = str(k8s.get("namespace") or "")
if not namespace:
    raise SystemExit(f"{path}: spec.gateway.target.kubernetes.namespace is required")

claims = []
image = (os.environ.get("OPENCLAW_IMAGE_REF") or "").strip()
node = (os.environ.get("NEMOCLAW_TARGET_NODE") or "").strip()
for name, sandbox in ((doc.get("spec") or {}).get("sandboxes") or {}).items():
    if sandbox.get("harness", {}).get("kind") != "nvidia.fabric.openclaw":
        continue
    volumes = (
        sandbox.get("driverConfig", {})
        .get("kubernetes", {})
        .get("volumes")
        or []
    )
    claim = ""
    if volumes:
        claim = str(
            (volumes[0].get("persistent_volume_claim") or {}).get("claim_name") or ""
        )
    claim = claim or f"{name}-data"
    ref = str((sandbox.get("image") or {}).get("ref") or "").strip()
    if ref and "0" * 16 not in ref.split("sha256:")[-1]:
        image = image or ref
    selector = (
        sandbox.get("driverConfig", {})
        .get("kubernetes", {})
        .get("pod", {})
        .get("node_selector")
        or {}
    )
    if selector.get("kubernetes.io/hostname"):
        node = node or str(selector["kubernetes.io/hostname"])
    claims.append({"sandbox": name, "claim": claim})

if not claims:
    raise SystemExit(f"{path}: no OpenClaw sandboxes to prepare")
if not image:
    raise SystemExit("set OPENCLAW_IMAGE_REF or image.ref on an OpenClaw sandbox")

docs = [
    {
        "apiVersion": "v1",
        "kind": "Namespace",
        "metadata": {"name": namespace},
    }
]
for item in claims:
    docs.append(
        {
            "apiVersion": "v1",
            "kind": "PersistentVolumeClaim",
            "metadata": {
                "name": item["claim"],
                "namespace": namespace,
                "labels": {
                    "openshell.ai/sandbox-attachable": "true",
                    "openshell.ai/sandbox-attachable-workspace": workspace,
                },
            },
            "spec": {
                "accessModes": ["ReadWriteOnce"],
                "resources": {"requests": {"storage": "1Gi"}},
            },
        }
    )
    job_spec = {
        "backoffLimit": 0,
        "activeDeadlineSeconds": 180,
        "template": {
            "spec": {
                "restartPolicy": "Never",
                "automountServiceAccountToken": False,
                "securityContext": {
                    "runAsNonRoot": True,
                    "runAsUser": 10001,
                    "runAsGroup": 10001,
                    "fsGroup": 10001,
                    "fsGroupChangePolicy": "OnRootMismatch",
                    "seccompProfile": {"type": "RuntimeDefault"},
                },
                "containers": [
                    {
                        "name": "prepare",
                        "image": image,
                        "imagePullPolicy": "IfNotPresent",
                        "command": ["sh", "-ec", 'umask 077; mkdir -p -- "$@"', "prepare"],
                        "args": [
                            "/volume/artifacts",
                            "/volume/workspace",
                            "/volume/cache",
                        ],
                        "securityContext": {
                            "readOnlyRootFilesystem": True,
                            "allowPrivilegeEscalation": False,
                            "capabilities": {"drop": ["ALL"]},
                        },
                        "volumeMounts": [{"name": "data", "mountPath": "/volume"}],
                    }
                ],
                "volumes": [
                    {
                        "name": "data",
                        "persistentVolumeClaim": {"claimName": item["claim"]},
                    }
                ],
            }
        },
    }
    if node:
        job_spec["template"]["spec"]["nodeSelector"] = {
            "kubernetes.io/hostname": node
        }
    docs.append(
        {
            "apiVersion": "batch/v1",
            "kind": "Job",
            "metadata": {
                "name": f"{item['sandbox']}-prepare-data",
                "namespace": namespace,
            },
            "spec": job_spec,
        }
    )

print(yaml.safe_dump_all(docs, sort_keys=False))
print(
    json.dumps(
        {
            "namespace": namespace,
            "workspace": workspace,
            "jobs": [f"{item['sandbox']}-prepare-data" for item in claims],
        }
    ),
    file=sys.stderr,
)
PY
)"

if [[ "${PRINT}" -eq 1 ]]; then
  printf '%s' "${MANIFEST}"
  exit 0
fi

META="$(
  python3 - "${YAML}" <<'PY'
import hashlib
import json
import sys
from pathlib import Path
import yaml

doc = yaml.safe_load(Path(sys.argv[1]).read_text(encoding="utf-8"))
uid = str(doc["metadata"]["uid"])
namespace = doc["spec"]["gateway"]["target"]["kubernetes"]["namespace"]
jobs = []
for name, sandbox in doc["spec"]["sandboxes"].items():
    if sandbox.get("harness", {}).get("kind") == "nvidia.fabric.openclaw":
        jobs.append(f"{name}-prepare-data")
print(json.dumps({
    "namespace": namespace,
    "workspace": "nc-" + hashlib.sha256(uid.encode("utf-8")).hexdigest()[:16],
    "jobs": jobs,
}))
PY
)"

NAMESPACE="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["namespace"])' <<<"${META}")"
JOBS="$(python3 -c 'import json,sys; print(" ".join(json.load(sys.stdin)["jobs"]))' <<<"${META}")"

echo "preparing OpenClaw volumes in ${NAMESPACE}" >&2
# Jobs are immutable. Replace a leftover prepare Job from an earlier run.
if kubectl get namespace "${NAMESPACE}" >/dev/null 2>&1; then
  # shellcheck disable=SC2086
  kubectl delete job -n "${NAMESPACE}" ${JOBS} --ignore-not-found >/dev/null
fi
printf '%s' "${MANIFEST}" | kubectl apply -f -
for job in ${JOBS}; do
  kubectl wait --for=condition=complete "job/${job}" -n "${NAMESPACE}" --timeout=180s
done
echo "OpenClaw volume subpaths are ready in ${NAMESPACE}" >&2
