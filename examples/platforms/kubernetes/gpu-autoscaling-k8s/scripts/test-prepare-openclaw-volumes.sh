#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# prepare-openclaw-volumes.sh --print names one PVC per OpenClaw sandbox,
# labels it for the deployment's OpenShell workspace, and prepares private
# artifacts, workspace, and cache subpaths as UID 10001.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

python3 - "${SCRIPT_DIR}" <<'PY'
import hashlib
import subprocess
import sys
import tempfile
from pathlib import Path

script_dir = Path(sys.argv[1])
uid = "c4b1ce21-b7a8-450e-9052-12bd88f5a00a"
workspace = "nc-" + hashlib.sha256(uid.encode("utf-8")).hexdigest()[:16]
doc = """# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
apiVersion: nemoclaw.nvidia.com/v1alpha1
kind: NemoClawConfig
metadata:
  name: gpu-autoscaling-openclaw-ollama
  uid: c4b1ce21-b7a8-450e-9052-12bd88f5a00a
spec:
  gateway:
    target:
      kubernetes:
        namespace: nemoclaw-v1-gpu-autoscaling-openclaw
  sandboxes:
    user-0000:
      harness:
        kind: nvidia.fabric.openclaw
      image:
        ref: docker.io/library/nc-fabric@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
      driverConfig:
        kubernetes:
          volumes:
            - name: agent-data
              persistent_volume_claim:
                claim_name: user-0000-data
                read_only: false
          containers:
            agent:
              volume_mounts:
                - name: agent-data
                  mount_path: /sandbox/artifacts
                  sub_path: artifacts
                  read_only: false
                - name: agent-data
                  mount_path: /sandbox/workspace
                  sub_path: workspace
                  read_only: false
                - name: agent-data
                  mount_path: /sandbox/.cache
                  sub_path: cache
                  read_only: false
    user-0001:
      harness:
        kind: nvidia.fabric.hermes
      image:
        ref: docker.io/library/nc-fabric@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
"""
with tempfile.TemporaryDirectory() as tmp:
    yaml_path = Path(tmp) / "openclaw.yaml"
    yaml_path.write_text(doc, encoding="utf-8")
    proc = subprocess.run(
        [str(script_dir / "prepare-openclaw-volumes.sh"), "--print", str(yaml_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise SystemExit(f"prepare --print failed: {proc.stderr or proc.stdout}")
    text = proc.stdout
    if f"openshell.ai/sandbox-attachable-workspace: {workspace}" not in text:
        raise SystemExit(f"workspace label {workspace} missing from:\n{text}")
    if "name: user-0000-data" not in text:
        raise SystemExit("OpenClaw PVC user-0000-data missing")
    if "name: user-0001-data" in text:
        raise SystemExit("Hermes sandbox must not get a prepared PVC")
    if "umask 077" not in text:
        raise SystemExit("prepare Job must create private subpaths")
    for path in ("/volume/artifacts", "/volume/workspace", "/volume/cache"):
        if path not in text:
            raise SystemExit(f"prepare Job missing {path}")
    if "runAsUser: 10001" not in text:
        raise SystemExit("prepare Job must run as UID 10001")
print("OK: prepare-openclaw-volumes.sh prints OpenClaw PVC subpaths for the OpenShell workspace")
PY
