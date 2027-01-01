#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# OpenClaw 6a died after ~25 chats with openclaw_invalid_response, then
# runtime_unavailable. Live gateway logs showed an Activity recap and a 20s
# model-fetch abort overlapping the user turn. The load helper must disable
# utility recaps and raise the provider timeout on an already-pinned config
# without rewriting tools.deny.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIN="${SCRIPT_DIR}/pin-openclaw-load.py"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

[[ -f "${PIN}" ]] || fail "missing ${PIN}"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

unpinned="${tmp}/unpinned.json"
printf '%s\n' '{"agents":{"defaults":{}},"tools":{"web":{}},"models":{"providers":{"openai":{"baseUrl":"http://ollama"}}}}' >"${unpinned}"
before="$(cat "${unpinned}")"
set +e
out="$(PIN_OPENCLAW_CONFIG="${unpinned}" python3 "${PIN}" 2>&1)"
rc=$?
set -e
[[ "$(cat "${unpinned}")" == "${before}" ]] || fail "unpinned live config was rewritten"
[[ "${rc}" -ne 0 ]] || fail "unpinned config must fail; got rc=0 output=${out}"
echo "${out}" | grep -q 'refusing to rewrite' \
  || fail "unpinned failure must refuse to rewrite tools; got ${out}"

pinned="${tmp}/pinned.json"
printf '%s\n' '{"agents":{"defaults":{"model":{"primary":"openai/llama3.2:3b"}}},"tools":{"deny":["*"]},"models":{"providers":{"openai":{"baseUrl":"http://ollama","api":"openai-completions"}}}}' >"${pinned}"
out="$(PIN_OPENCLAW_CONFIG="${pinned}" python3 "${PIN}")"
[[ "${out}" == *"load settings applied"* ]] \
  || fail "pinned config missing timeout must apply load settings; got ${out}"
python3 - "${pinned}" <<'PY'
import json, sys
cfg = json.loads(open(sys.argv[1], encoding="utf-8").read())
if cfg.get("tools", {}).get("deny") != ["*"]:
    raise SystemExit(f"tools.deny must stay [\"*\"], got {cfg.get('tools')!r}")
if cfg.get("agents", {}).get("defaults", {}).get("utilityModel") != "":
    raise SystemExit(f"utilityModel must be empty to disable recaps, got {cfg.get('agents')!r}")
timeout = cfg.get("models", {}).get("providers", {}).get("openai", {}).get("timeoutSeconds")
if timeout != 300:
    raise SystemExit(f"openai timeoutSeconds must be 300, got {timeout!r}")
if cfg.get("agents", {}).get("defaults", {}).get("model", {}).get("primary") != "openai/llama3.2:3b":
    raise SystemExit("generated agents.defaults.model must stay")
PY

applied="$(cat "${pinned}")"
again="$(PIN_OPENCLAW_CONFIG="${pinned}" python3 "${PIN}")"
[[ "${again}" == *"already set"* ]] || fail "second run must report already set; got ${again}"
[[ "$(cat "${pinned}")" == "${applied}" ]] || fail "already-set config was rewritten"

echo "OK: OpenClaw load helper sets recap and timeout without rewriting tools"
