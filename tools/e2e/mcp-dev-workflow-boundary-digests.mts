// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

export const MCP_DEV_WORKFLOW_EXECUTION_CONTEXT_SHA256 =
  "3b35d46a2a0ee62af39d1d489909b25c95701628e4383a3b79af4a5a1b92b3bb";
export const MCP_DEV_JOB_EXECUTION_CONTEXT_SHA256 =
  "2b714e0e98d2e04d8d4036d65c90779c33f0a593811231cd0cbe23ca5c607e60";
export const MCP_DEV_TRUSTED_NODE_SETUP_CONTENT_SHA256 =
  "69ce3f37667cc6b5301fbb76074d3575da1cd45eb90b164dc407a17137a2d273";
export const MCP_DEV_TRUSTED_PREFIX_CONTENT_SHA256 =
  "4d78f2a0475bd6ac487c2c768e8d4d937830d191c38e6b9228dbd210e5b68485";
export const MCP_DEV_POST_INSTALL_TRANSITION_CONTENT_SHA256 =
  "993eb8e0f2991bdda6085824631950ed76d59d835005f6e2bebc9d8416c17182";

export function contentSha256(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value) ?? "")
    .digest("hex");
}

export const MCP_DEV_JOB_LOCAL_DOCKERFILE_EXECUTION_CONTEXT_SHA256 =
  "f1a3da59c7c0f7958b953cd18d283f07969bde74a810318e1f1972537567a082";
