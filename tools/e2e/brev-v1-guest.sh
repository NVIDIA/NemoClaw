#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

: "${NEMOCLAW_BREV_ROOT:?set NEMOCLAW_BREV_ROOT}"
BREV_CASE="${BREV_CASE:-openclaw-cpu}"
case "${BREV_CASE}" in
  openclaw-cpu|deepagents-l4) ;;
  *)
    echo "unsupported BREV_CASE: ${BREV_CASE}" >&2
    exit 2
    ;;
esac

root="${NEMOCLAW_BREV_ROOT}"
repo="${root}/source"
evidence="${root}/evidence"
mkdir -p "${evidence}"

diagnose_failure() {
  status=$?
  trap - ERR
  set +e
  echo "::group::Sanitized Brev guest diagnostics"
  docker ps --all --format 'container={{.Names}} status={{.Status}} image={{.Image}}'
  redactor='import re,sys
import pathlib
secret=pathlib.Path(sys.argv[1]).read_text() if pathlib.Path(sys.argv[1]).exists() else ""
text=sys.stdin.read().replace(secret,"[REDACTED]") if secret else sys.stdin.read()
text=re.sub(r"(?i)(authorization[=: ]+bearer[ ]+)[^ ]+",r"\1[REDACTED]",text)
text=re.sub(r"nvapi-[A-Za-z0-9_-]+","[REDACTED]",text)
text=re.sub(r"(?i)(api[_-]?key[=:\" ]+)[^, \"}]+",r"\1[REDACTED]",text)
sys.stdout.write(text)'
  while IFS= read -r container; do
    test -n "${container}" || continue
    echo "--- ${container} state ---"
    docker inspect --format 'status={{.State.Status}} exit={{.State.ExitCode}} error={{.State.Error}} health={{if .State.Health}}{{.State.Health.Status}}{{end}}' "${container}"
    docker inspect --format 'network_mode={{.HostConfig.NetworkMode}} ports={{json .HostConfig.PortBindings}} networks={{json .NetworkSettings.Networks}}' "${container}"
    echo "--- ${container} logs (last 200 lines, redacted) ---"
    docker logs --tail 200 "${container}" 2>&1 \
      | python3 -c "${redactor}" "${root}/nvidia-api-key"
  done < <(docker ps --all --format '{{.Names}}')
  gateway_container="$(docker ps --filter 'name=-gateway$' --format '{{.Names}}' | head -1)"
  if test -n "${gateway_container}"; then
    gateway_network="$(docker inspect "${gateway_container}" \
      | jq -r '.[0].NetworkSettings.Networks | keys[] | select(. != "bridge" and . != "none")' \
      | head -1)"
    gateway_port="$(docker inspect --format '{{range $port, $bindings := .HostConfig.PortBindings}}{{println $port}}{{end}}' "${gateway_container}" | sed -n 's#/tcp$##p' | head -1)"
    gateway_address="$(docker inspect "${gateway_container}" \
      | jq -r --arg network "${gateway_network}" '.[0].NetworkSettings.Networks[$network].IPAddress')"
    echo "gateway_probe network=${gateway_network} address=${gateway_address} port=${gateway_port}"
    curl --silent --show-error --max-time 3 "http://127.0.0.1:${gateway_port}" >/dev/null \
      && echo "gateway_loopback_probe=ok" || echo "gateway_loopback_probe=failed"
    curl --silent --show-error --max-time 3 "http://${gateway_address}:${gateway_port}" >/dev/null \
      && echo "gateway_managed_probe=ok" || echo "gateway_managed_probe=failed"
    if docker image inspect nc-fabric:openclaw >/dev/null 2>&1; then
      docker run --rm --network "${gateway_network}" \
        --entrypoint node nc-fabric:openclaw \
        -e "fetch('http://${gateway_address}:${gateway_port}').then(() => console.log('gateway_container_probe=ok')).catch(error => { console.error('gateway_container_probe=failed', error.cause?.code || error.message); process.exit(1) })" \
        || true
    fi
  fi
  if command -v nvidia-smi >/dev/null 2>&1; then
    nvidia-smi --query-gpu=index,name,memory.total,memory.used,utilization.gpu --format=csv,noheader || true
  fi
  echo "::endgroup::"
  return "${status}"
}
trap diagnose_failure ERR

phase="${1:?set prepare, load-image, or qualify}"
case "${phase}" in prepare|load-image|qualify) ;; *) exit 2 ;; esac

if test "${phase}" = prepare; then
  test "$(uname -m)" = x86_64
  command -v docker >/dev/null
  docker info >/dev/null
  python3 - <<'PY'
import ctypes

libc = ctypes.CDLL(None, use_errno=True)
# landlock_create_ruleset(2) with VERSION asks the kernel for its ABI.
abi = libc.syscall(444, 0, 0, 1)
if abi < 1:
    raise SystemExit(f"Landlock unavailable: result={abi} errno={ctypes.get_errno()}")
PY
  min_disk_gib=80
  if test "${BREV_CASE}" = "deepagents-l4"; then
    # Stock Brev AWS g6.2xlarge with --min-disk 100 mounts 117 GiB with ~54 GiB used (~63 GiB free).
    min_disk_gib=50
  fi
  available_kib="$(df --output=avail -k "${root}" | tail -1 | tr -d ' ')"
  test "${available_kib}" -ge $((min_disk_gib * 1024 * 1024))
  test -z "$(docker ps -aq --filter 'name=nemoclaw' --filter 'name=openshell')"
  for inventory in container network volume; do
    case "${inventory}" in
      container) owned="$(docker ps -aq --filter 'label=nemoclaw.nvidia.com/uid')" ;;
      network) owned="$(docker network ls -q --filter 'label=nemoclaw.nvidia.com/uid')" ;;
      volume) owned="$(docker volume ls -q --filter 'label=nemoclaw.nvidia.com/uid')" ;;
    esac
    if test -n "${owned}"; then
      echo "fresh host contains NemoClaw-owned ${inventory} resources: ${owned//$'\n'/,}" >&2
      exit 1
    fi
  done
  test ! -e "${HOME}/.nemoclaw"
  test ! -e "${HOME}/.config/openshell"

  printf '%s\n' "${available_kib}" > "${root}/available-kib"

  if test "${BREV_CASE}" = "deepagents-l4"; then
    command -v nvidia-smi >/dev/null
    python3 - "${root}/host-metadata.json" <<'PY'
import json
import pathlib
import subprocess
import sys
import urllib.request

out_path = pathlib.Path(sys.argv[1])

rows = [
    [part.strip() for part in line.split(",")]
    for line in subprocess.check_output(
        [
            "nvidia-smi",
            "--query-gpu=index,name,uuid,memory.total,compute_cap,driver_version",
            "--format=csv,noheader,nounits",
        ],
        text=True,
    ).splitlines()
    if line.strip()
]
if len(rows) != 1:
    raise SystemExit(f"expected exactly 1 GPU, observed {len(rows)}: {rows}")
gpu = {
    "index": int(rows[0][0]),
    "name": rows[0][1],
    "uuid": rows[0][2],
    "memoryTotalMiB": int(rows[0][3]),
    "computeCapability": rows[0][4],
    "driverVersion": rows[0][5],
}
if gpu["name"] != "NVIDIA L4":
    raise SystemExit(f"expected NVIDIA L4 GPU, observed {gpu['name']!r}")

def imds(path: str, token: str) -> str:
    req = urllib.request.Request(
        f"http://169.254.169.254/latest/meta-data/{path}",
        headers={"X-aws-ec2-metadata-token": token},
    )
    with urllib.request.urlopen(req, timeout=3) as resp:
        return resp.read().decode("utf-8").strip()

offering = "g6.2xlarge"
region = "unavailable"
az = "unavailable"
try:
    tok_req = urllib.request.Request(
        "http://169.254.169.254/latest/api/token",
        method="PUT",
        headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"},
    )
    with urllib.request.urlopen(tok_req, timeout=3) as resp:
        token = resp.read().decode("utf-8").strip()
    observed_type = imds("instance-type", token)
    if observed_type != "g6.2xlarge":
        raise SystemExit(f"expected AWS g6.2xlarge, observed {observed_type!r}")
    offering = observed_type
    region = imds("placement/region", token)
    az = imds("placement/availability-zone", token)
except SystemExit:
    raise
except Exception:
    pass

out_path.write_text(json.dumps({
    "provider": "aws",
    "offering": offering,
    "region": region,
    "availabilityZone": az,
    "gpu": gpu,
}, indent=2, sort_keys=True) + "\n")
PY
  fi
  exit 0
fi

if test "${phase}" = load-image; then
  revision="$(cat "${root}/source-revision")"
  if test "${BREV_CASE}" = "deepagents-l4"; then
    bash "${repo}/tools/ci/brev-image.sh" load "${root}/image-candidate/deepagents" "${revision}" deepagents
    bash "${repo}/tools/ci/brev-image.sh" load "${root}/image-candidate/ollama" "${revision}" ollama
    # Smoke-test Docker GPU passthrough with the already-loaded Ollama image (no external pull).
    gpu_in_container="$(docker run --rm --gpus all --entrypoint nvidia-smi nc-prototype-ollama:rust-v1 --query-gpu=name --format=csv,noheader | tr -d '\r')"
    if test "${gpu_in_container}" != "NVIDIA L4"; then
      echo "Docker --gpus all did not expose NVIDIA L4 (observed: ${gpu_in_container})" >&2
      exit 1
    fi
    jq -nc \
      --arg revision "${revision}" \
      --arg deepagents "$(cat "${root}/image-candidate/deepagents/image-ref")" \
      --arg ollama "$(cat "${root}/image-candidate/ollama/image-ref")" \
      '{revision: $revision, deepagents: $deepagents, ollama: $ollama, dockerGpuSmoke: "NVIDIA L4"}' \
      > "${root}/images.json"
  else
    bash "${repo}/tools/ci/brev-image.sh" load "${root}/image-candidate" "${revision}" openclaw
  fi
  exit 0
fi

available_kib="$(cat "${root}/available-kib")"
e2e="${repo}/crates/nemoclaw-e2e"
run="${root}/hcl"
status=0
t_qualify_start="$(date +%s)"

if test "${BREV_CASE}" = "deepagents-l4"; then
  case_name=docker-deepagents-ollama-l4
  deepagents_ref="$(cat "${root}/image-candidate/deepagents/image-ref")"
  ollama_ref="$(cat "${root}/image-candidate/ollama/image-ref")"
  python3 - "${e2e}/cases/${case_name}.yaml" "${deepagents_ref}" "${ollama_ref}" <<'PY'
import pathlib
import re
import sys
import uuid

case = pathlib.Path(sys.argv[1])
text = case.read_text()
text = text.replace("nc-fabric@sha256:" + "0" * 64, sys.argv[2])
text = text.replace("nc-prototype-ollama@sha256:" + "a" * 64, sys.argv[3])
text = re.sub(r"(?m)^  uid: .*$", f"  uid: {uuid.uuid4()}", text)
case.write_text(text)
PY
  (
    cd "${e2e}"
    NEMOCLAW_HCL_CASE="${case_name}" \
    NEMOCLAW_HCL_TEST_DIRECTORY=manual \
    NEMOCLAW_HCL_RUN="${run}" \
    NEMOCLAW_TEST_BUNDLE="${root}/bundle" \
      "${root}/e2e" hcl_live::case --exact --ignored --nocapture
  ) || status=$?
else
  case_name=docker-openclaw-v0-parity
  image_ref="$(cat "${root}/image-candidate/image-ref")"
  python3 - "${e2e}/cases/${case_name}.yaml" "${image_ref}" <<'PY'
import pathlib
import re
import sys
import uuid

case = pathlib.Path(sys.argv[1])
text = case.read_text()
text = text.replace("nc-fabric@sha256:" + "0" * 64, sys.argv[2])
text = re.sub(r"(?m)^  uid: .*$", f"  uid: {uuid.uuid4()}", text)
case.write_text(text)
PY
  (
    cd "${e2e}"
    NVIDIA_INFERENCE_API_KEY="$(cat "${root}/nvidia-api-key")" \
    NEMOCLAW_HCL_CASE="${case_name}" \
    NEMOCLAW_HCL_RUN="${run}" \
    NEMOCLAW_TEST_BUNDLE="${root}/bundle" \
      "${root}/e2e" hcl_live::case --exact --ignored --nocapture
  ) || status=$?
fi

if test "${status}" -ne 0; then
  (exit "${status}") || diagnose_failure || true
fi

# Like Live / HCL's destroy step, this runs whether or not the scenario's own
# destroy ran; deleting the VM remains the required cleanup.
cleanup=0
if test -d "${run}/deployment"; then
  mkdir -p "${run}/reports"
  "${root}/bundle/bin/nemoclaw" destroy --output json --progress off \
    --state-dir "${run}/deployment" > "${run}/reports/destroy.json" || cleanup=$?
fi
t_qualify_end="$(date +%s)"

# Reports hold outcomes only; requests, replies, state, and credentials stay on the VM.
cp "${run}"/reports/*.json "${evidence}/" 2>/dev/null || true
cp "${root}/images.json" "${evidence}/images.json" 2>/dev/null || true

min_disk_gib=80
if test "${BREV_CASE}" = "deepagents-l4"; then
  min_disk_gib=50
fi
python3 - "${evidence}/fresh-host.json" "${available_kib}" "${root}/host-metadata.json" "${BREV_CASE}" "${min_disk_gib}" <<'PY'
import json
import pathlib
import sys

out_path = pathlib.Path(sys.argv[1])
available_kib = int(sys.argv[2])
meta_path = pathlib.Path(sys.argv[3])
brev_case = sys.argv[4]
min_disk_gib = int(sys.argv[5])

payload = {
    "case": brev_case,
    "architecture": "x86_64",
    "dockerReady": True,
    "landlockAvailable": True,
    "minimumAvailableDiskGiB": min_disk_gib,
    "availableKiB": available_kib,
    "noPreinstalledDeployment": True,
}
if meta_path.exists():
    payload.update(json.loads(meta_path.read_text()))
out_path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
PY

python3 - "${evidence}/timings.json" "${root}/timings-prepare.json" "${root}/timings-load-image.json" "$((t_qualify_end - t_qualify_start))" "${BREV_CASE}" <<'PY'
import json
import pathlib
import sys

out_path = pathlib.Path(sys.argv[1])
prepare_path = pathlib.Path(sys.argv[2])
load_path = pathlib.Path(sys.argv[3])
qualify_seconds = int(sys.argv[4])
brev_case = sys.argv[5]

payload = {"case": brev_case, "qualifySeconds": qualify_seconds}
for src in (prepare_path, load_path):
    if src.exists():
        payload.update(json.loads(src.read_text()))
out_path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
PY

test "${status}" -eq 0 || { echo "HCL scenario ${case_name} failed" >&2; exit "${status}"; }
test "${cleanup}" -eq 0 || { echo "destroy failed" >&2; exit "${cleanup}"; }
