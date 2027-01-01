#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Rewriting openclaw.json while the OpenClaw gateway runs changes requester
# authority, so the next fabric-agent-ctl invoke fails and later turns return
# runtime_unavailable. The pin helper must leave a live config unchanged.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIN="${SCRIPT_DIR}/pin-openclaw-tools.py"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

[[ -f "${PIN}" ]] || fail "missing ${PIN}"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

unpinned="${tmp}/openclaw.json"
printf '%s\n' '{"agents":{"defaults":{}},"tools":{"web":{"search":{}}}}' >"${unpinned}"
before="$(cat "${unpinned}")"
set +e
out="$(PIN_OPENCLAW_CONFIG="${unpinned}" python3 "${PIN}" 2>&1)"
rc=$?
set -e
after="$(cat "${unpinned}")"
[[ "${after}" == "${before}" ]] || fail "unpinned live config was rewritten"
[[ "${rc}" -ne 0 ]] || fail "unpinned live config must fail instead of rewriting; got rc=0 output=${out}"
echo "${out}" | grep -q 'refusing to rewrite' \
  || fail "unpinned failure must say it refused to rewrite; got ${out}"

pinned_deny="${tmp}/deny.json"
printf '%s\n' '{"tools":{"deny":["*"]}}' >"${pinned_deny}"
deny_before="$(cat "${pinned_deny}")"
deny_out="$(PIN_OPENCLAW_CONFIG="${pinned_deny}" python3 "${PIN}")"
deny_rc=$?
[[ "${deny_rc}" -eq 0 ]] || fail "deny=[*] must succeed; got rc=${deny_rc} ${deny_out}"
[[ "$(cat "${pinned_deny}")" == "${deny_before}" ]] || fail "deny=[*] config was rewritten"
echo "${deny_out}" | grep -q 'already pinned' \
  || fail "deny=[*] must report already pinned; got ${deny_out}"

pinned_profile="${tmp}/profile.json"
printf '%s\n' '{"tools":{"profile":"minimal"}}' >"${pinned_profile}"
profile_before="$(cat "${pinned_profile}")"
profile_out="$(PIN_OPENCLAW_CONFIG="${pinned_profile}" python3 "${PIN}")"
profile_rc=$?
[[ "${profile_rc}" -eq 0 ]] || fail "profile=minimal must succeed; got rc=${profile_rc} ${profile_out}"
[[ "$(cat "${pinned_profile}")" == "${profile_before}" ]] \
  || fail "profile=minimal config was rewritten"
echo "${profile_out}" | grep -q 'already pinned' \
  || fail "profile=minimal must report already pinned; got ${profile_out}"

echo "OK: OpenClaw pin helper does not rewrite a live gateway config"
