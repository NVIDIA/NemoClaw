#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Super 120B hit finish_reason=length at the 1024-token cap and Hermes
# discarded a repetition loop. Hermes GPU-util default max_tokens is 2048.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=agent-common.sh
source "${SCRIPT_DIR}/agent-common.sh"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

unset MAX_TOKENS || true
got="$(HPA_METRIC=gpu_utilization agent_common_resolve_max_tokens hermes)"
[[ "${got}" == "2048" ]] \
  || fail "Hermes GPU util default MAX_TOKENS must be 2048; got ${got}"

got="$(HPA_METRIC=gpu_utilization MAX_TOKENS=1024 agent_common_resolve_max_tokens hermes)"
[[ "${got}" == "1024" ]] \
  || fail "explicit MAX_TOKENS=1024 must win; got ${got}"

got="$(HPA_METRIC=gpu_utilization agent_common_resolve_max_tokens deepagents)"
[[ "${got}" == "1024" ]] \
  || fail "Deep Agents GPU util default stays 1024; got ${got}"

echo "OK: Hermes GPU util default MAX_TOKENS is 2048"
