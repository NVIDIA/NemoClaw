// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { observeManagedLlamaCppForExport } from "../../inference/llama-cpp/export-runtime";
import { observeManagedVllmForExport } from "../../inference/serving/vllm-export-runtime";
import type { SandboxEntry } from "../../state/registry/types";

/** The model server that NemoClaw manages for the sandbox's provider, or why v1 cannot run it. */
export function observeManagedServer(provider: SandboxEntry["provider"]) {
  if (provider === "vllm-local") return observeManagedVllmForExport();
  if (provider === "llama-cpp-local") return observeManagedLlamaCppForExport();
  return undefined;
}
