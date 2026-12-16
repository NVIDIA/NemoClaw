#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

# OpenClaw's embedded ACPx runtime runs under the gateway user, while the
# container's default tool redirects are owned by the sandbox user. Keep Codex
# state in a per-UID /tmp tree so codex-acp can initialize without touching
# /sandbox or another user's XDG directories.
_uid="$(id -u)"
_base="${NEMOCLAW_CODEX_ACP_HOME:-/tmp/nemoclaw-codex-acp-${_uid}}"

# The helper verifies ownership and every ancestor before exporting state paths.
# It execs the adapter so stdin, signals, and exit status remain unchanged.
exec /usr/bin/python3 -I /usr/local/lib/nemoclaw/prepare-codex-acp-state.py "$_base" "$@"
